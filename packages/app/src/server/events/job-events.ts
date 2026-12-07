import { z } from 'zod';
import { ProtocolError, ProtocolErrorCode, type McpServer, type ServerResult } from '@modelcontextprotocol/server';
import {
	collectSensitiveValues,
	fetchJobLogs,
	HfApiError,
	JobsApiClient,
	redactSensitiveText,
	type JobSecretsInfo,
} from '@llmindset/hf-mcp';
import { logger } from '../utils/logger.js';

// Experimental MCP Events extension (SEP-3415), poll delivery only.
export const EVENTS_EXTENSION = 'io.modelcontextprotocol/events';
export const EVENTS_LIST_METHOD = 'events/list';
export const EVENTS_POLL_METHOD = 'events/poll';
export const JOB_STATUS_CHANGED = 'job.status_changed';
export const JOB_LOG_LINES = 'job.log_lines';
export const JOB_METRICS = 'job.metrics';
export const JOB_EVENT_NAMES: readonly string[] = [JOB_STATUS_CHANGED, JOB_LOG_LINES, JOB_METRICS];
const LINE_CURSOR_EVENTS: readonly string[] = [JOB_LOG_LINES, JOB_METRICS];
// Lines that report an evaluation metric, such as eval_loss.
const METRIC_LINE = /\beval_\w+\b/;

// SEP-3415 error codes.
const NOT_FOUND = -32023;
const FORBIDDEN = -32024;

// Core transport code for a routing header that disagrees with the body.
export const HEADER_MISMATCH = -32020;

export const TERMINAL_STAGES = new Set(['COMPLETED', 'CANCELED', 'ERROR', 'DELETED']);
const ACTIVE_POLL_MS = 15_000;
// A finished job cannot change stage again, so slow the client right down.
const TERMINAL_POLL_MS = 600_000;
const LOG_LINES_POLL_MS = 10_000;
// Upper bounds for one read of a job's log stream, which replays from the first line.
// A read also ends once the stream has gone quiet for LOG_IDLE_MS, which is when it has caught up.
const RUNNING_LOG_WINDOW_MS = 10_000;
export const FINISHED_LOG_WINDOW_MS = 30_000;
const LOG_IDLE_MS = 1_000;
// What one read keeps, as upstream's PTC jobs tools do. Older lines of a longer log are dropped.
const LOG_WINDOW_LINES = 2_000;
const LOG_WINDOW_CHARS = 80_000;
const LOG_LINE_CHARS = 4_000;
const LINE_CURSOR_PATTERN = /^\d{1,15}$/;

const ISO_DATE_PROTOCOL_VERSION = /^\d{4}-\d{2}-\d{2}$/;
const JOB_ID_PATTERN = /^[a-zA-Z0-9_-]{1,128}$/;
const NAMESPACE_PATTERN = /^[a-zA-Z0-9._-]{1,128}$/;
const STAGE_CURSOR_PATTERN = /^[A-Z][A-Z0-9_]{0,63}$/;

const BASE64_SENTINEL_PREFIX = '=?base64?';
const BASE64_SENTINEL_SUFFIX = '?=';
const BASE64_CANONICAL = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const UTF8_FATAL_DECODER = new TextDecoder('utf-8', { fatal: true });

const EventsListParamsSchema = z.looseObject({
	cursor: z.string().nullish(),
});

const EventsPollParamsSchema = z.looseObject({
	name: z.string(),
	arguments: z.record(z.string(), z.unknown()).optional(),
	cursor: z.string().nullish(),
	maxAgeMs: z.number().int().nonnegative().optional(),
	maxEvents: z.number().int().min(1).optional(),
});

const JOB_EVENT_INPUT_SCHEMA = {
	type: 'object',
	properties: {
		job_id: {
			type: 'string',
			minLength: 1,
			description: 'Job run ID returned when starting or listing a job (not a scheduled job ID)',
		},
		namespace: {
			type: 'string',
			minLength: 1,
			description: 'User or organization that owns the job. Defaults to the authenticated user.',
		},
	},
	required: ['job_id'],
};

const JOB_STATUS_CHANGED_DESCRIPTOR = {
	name: JOB_STATUS_CHANGED,
	description:
		'Fires on every stage change of a Hugging Face Job run (for example SCHEDULING to RUNNING, then RUNNING to COMPLETED, ERROR, CANCELED, or DELETED). ' +
		'Start the job detached (waitSeconds=0 or detach=true), subscribe with its job_id (keep multi-event delivery / once=false so an intermediate RUNNING transition does not end the subscription), ' +
		'and end your turn instead of polling status or logs; fetch logs and unsubscribe once stage is COMPLETED, ERROR, CANCELED, or DELETED.',
	delivery: ['poll'],
	inputSchema: JOB_EVENT_INPUT_SCHEMA,
	payloadSchema: {
		type: 'object',
		properties: {
			job_id: { type: 'string' },
			namespace: { type: 'string' },
			// No enum: the Hub also reports stages such as SCHEDULING that its OpenAPI spec omits.
			stage: {
				type: 'string',
				description:
					'Current job stage (for example CREATED, SCHEDULING, RUNNING, or terminal COMPLETED, ERROR, CANCELED, DELETED).',
			},
			message: { type: 'string' },
			url: { type: 'string' },
		},
		required: ['job_id', 'stage'],
	},
};

const LOG_LINES_PAYLOAD_SCHEMA = {
	type: 'object',
	properties: {
		lines: { type: 'array', items: { type: 'string' } },
		stage: { type: 'string' },
	},
	required: ['lines', 'stage'],
};

const JOB_LOG_LINES_DESCRIPTOR = {
	name: JOB_LOG_LINES,
	description:
		'Every new log line from a Hugging Face Job, in batches, including setup output and progress lines. ' +
		'The cursor is the number of lines already read, so "0" replays the log from its first line.',
	delivery: ['poll'],
	inputSchema: JOB_EVENT_INPUT_SCHEMA,
	payloadSchema: LOG_LINES_PAYLOAD_SCHEMA,
};

const JOB_METRICS_DESCRIPTOR = {
	name: JOB_METRICS,
	description:
		'Only the log lines from a Hugging Face Job that report an evaluation metric (for example eval_loss), ' +
		'usually one per epoch. Other lines are skipped. The cursor is the number of log lines already read, ' +
		'so "0" replays from the first line.',
	delivery: ['poll'],
	inputSchema: JOB_EVENT_INPUT_SCHEMA,
	payloadSchema: LOG_LINES_PAYLOAD_SCHEMA,
};

/** The job fields events and tasks read. Environment values and secrets are only used for redaction. */
export interface JobSnapshot {
	id: string;
	status: { stage: string; message?: string | null };
	owner?: { name?: string };
	url?: string;
	startedAt?: string;
	finishedAt?: string;
	environment?: Record<string, string>;
	secrets?: JobSecretsInfo;
}

/** The slice of the Jobs API client the poll handler needs. */
export interface JobStatusReader {
	getJob(jobId: string, namespace?: string): Promise<JobSnapshot>;
}

/** The last lines read from a job's log, and the 0-based line number of the first of them. */
export interface LogWindow {
	lines: string[];
	firstLine: number;
	/** False when the read hit its time limit before the stream ended or went quiet. */
	complete: boolean;
}

/** Adds log access for job.log_lines, job.metrics and task results. */
export interface JobLogReader extends JobStatusReader {
	/** Reads the job's log from the first line, for at most `maxDurationMs` or until the stream ends. */
	readLogs(jobId: string, namespace: string | undefined, maxDurationMs: number): Promise<LogWindow>;
}

/** Hub-backed log reader. The SSE log stream replays from the first line on every request. */
export function createJobLogReader(hfToken: string, username?: string): JobLogReader & { client: JobsApiClient } {
	const client = new JobsApiClient(hfToken, username);
	return {
		client,
		getJob: (jobId, namespace) => client.getJob(jobId, namespace),
		async readLogs(jobId, namespace, maxDurationMs) {
			const ns = await client.getNamespace(namespace);
			const result = await fetchJobLogs(client.getLogsUrl(jobId, ns), {
				token: hfToken,
				maxDuration: maxDurationMs,
				maxLines: LOG_WINDOW_LINES,
				maxChars: LOG_WINDOW_CHARS,
				maxLineChars: LOG_LINE_CHARS,
				idleTimeoutMs: LOG_IDLE_MS,
				initialIdleTimeoutMs: LOG_IDLE_MS,
			});
			return {
				lines: result.logs,
				firstLine: result.totalLines - result.logs.length,
				complete: !result.truncated,
			};
		},
	};
}

/** Reads a job's log with secrets and the caller's token redacted, following the stream briefly while it runs. */
export async function readRedactedLogs(
	jobs: JobLogReader,
	job: JobSnapshot,
	namespace: string | undefined,
	hfToken: string
): Promise<LogWindow> {
	const finished = TERMINAL_STAGES.has(job.status.stage);
	const log = await jobs.readLogs(
		job.id,
		namespace ?? job.owner?.name,
		finished ? FINISHED_LOG_WINDOW_MS : RUNNING_LOG_WINDOW_MS
	);
	const sensitive = collectSensitiveValues(job, [hfToken]);
	return { ...log, lines: log.lines.map((line) => redactSensitiveText(line, sensitive)) };
}

/** Maps a failed job lookup onto the protocol errors events and tasks share. */
export function jobLookupError(error: unknown, jobId: string): ProtocolError {
	if (error instanceof HfApiError && (error.status === 401 || error.status === 403)) {
		return new ProtocolError(FORBIDDEN as ProtocolErrorCode, 'Forbidden', { reason: 'No access to this job' });
	}
	if (error instanceof HfApiError && error.status === 404) {
		return new ProtocolError(ProtocolErrorCode.InvalidParams, `Unknown job: ${jobId}`);
	}
	if (error instanceof HfApiError) {
		return new ProtocolError(ProtocolErrorCode.InternalError, `Hub Jobs API error (${error.status ?? 'unknown'})`);
	}
	logger.warn({ err: error, jobId }, 'Unexpected failure polling job status');
	return new ProtocolError(ProtocolErrorCode.InternalError, 'Failed to fetch job status');
}

interface RegisterJobEventsOptions {
	hfToken: string;
	username?: string;
	/** Test seam; defaults to the Hub Jobs API. */
	jobs?: JobLogReader;
	now?: () => Date;
}

export interface ModernStandardHeaders {
	protocolVersion?: string | string[];
	mcpMethod?: string | string[];
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Strip RFC 9110 optional whitespace (SP / HTAB) around a header field value. */
function stripHttpOws(value: string): string {
	let start = 0;
	while (start < value.length && (value.charCodeAt(start) === 9 || value.charCodeAt(start) === 32)) {
		start += 1;
	}
	let end = value.length;
	while (end > start && (value.charCodeAt(end - 1) === 9 || value.charCodeAt(end - 1) === 32)) {
		end -= 1;
	}
	return start === 0 && end === value.length ? value : value.slice(start, end);
}

function decodeMcpNameHeader(value: string): string | undefined {
	if (!(value.startsWith(BASE64_SENTINEL_PREFIX) && value.endsWith(BASE64_SENTINEL_SUFFIX))) {
		return value;
	}
	const b64 = value.slice(BASE64_SENTINEL_PREFIX.length, value.length - BASE64_SENTINEL_SUFFIX.length);
	if (!BASE64_CANONICAL.test(b64)) return undefined;
	try {
		const binary = atob(b64);
		const bytes = new Uint8Array(binary.length);
		for (let i = 0; i < binary.length; i += 1) {
			bytes[i] = binary.charCodeAt(i);
		}
		return UTF8_FATAL_DECODER.decode(bytes);
	} catch {
		return undefined;
	}
}

/**
 * True only when the modern JSON-RPC envelope and preceding standard headers will pass
 * the SDK's inbound validation rungs, so we do not mask earlier ladder errors.
 */
function passesPrecedingModernLadderRungs(body: unknown, standardHeaders: ModernStandardHeaders): boolean {
	if (!isPlainObject(body) || body.jsonrpc !== '2.0') return false;
	if (typeof body.id !== 'string' && typeof body.id !== 'number') return false;
	if (!isPlainObject(body.params) || !isPlainObject(body.params._meta)) return false;

	const meta = body.params._meta;
	const claimedVersion = meta['io.modelcontextprotocol/protocolVersion'];
	if (typeof claimedVersion !== 'string' || !supportsEventsProtocol(claimedVersion, 'modern')) return false;

	const clientInfo = meta['io.modelcontextprotocol/clientInfo'];
	if (
		clientInfo !== undefined &&
		(!isPlainObject(clientInfo) || typeof clientInfo.name !== 'string' || typeof clientInfo.version !== 'string')
	) {
		return false;
	}
	const capabilities = meta['io.modelcontextprotocol/clientCapabilities'];
	if (capabilities !== undefined && !isPlainObject(capabilities)) return false;
	const progressToken = meta.progressToken;
	if (progressToken !== undefined && typeof progressToken !== 'string' && typeof progressToken !== 'number') {
		return false;
	}

	if (
		typeof standardHeaders.protocolVersion !== 'string' ||
		stripHttpOws(standardHeaders.protocolVersion) !== claimedVersion
	) {
		return false;
	}
	if (typeof standardHeaders.mcpMethod !== 'string' || stripHttpOws(standardHeaders.mcpMethod) !== EVENTS_POLL_METHOD) {
		return false;
	}
	return true;
}

/**
 * SEP-3415 requires `Mcp-Name` to equal `params.name` on events/poll. The SDK checks
 * this header only for its own name-bearing methods, so the transport calls this.
 * Returns a reason when the request must be rejected with 400 HeaderMismatch.
 */
export function eventsNameHeaderMismatch(
	body: unknown,
	header: string | string[] | undefined,
	standardHeaders?: ModernStandardHeaders
): string | null {
	const request = body as { method?: unknown; params?: { name?: unknown } } | undefined;
	const name = request?.params?.name;
	// A missing or non-string name is the handler's InvalidParams, not a header problem.
	if (request?.method !== EVENTS_POLL_METHOD || typeof name !== 'string') return null;
	if (standardHeaders !== undefined && !passesPrecedingModernLadderRungs(body, standardHeaders)) return null;
	if (typeof header !== 'string') return 'Mcp-Name header is required for events/poll';
	const normalized = stripHttpOws(header);
	if (!normalized && name !== '') return 'Mcp-Name header is required for events/poll';
	const decoded = decodeMcpNameHeader(normalized);
	if (decoded === undefined) return 'Mcp-Name header carries an invalid Base64 sentinel value';
	return decoded === name ? null : 'Mcp-Name header does not match params.name';
}

/** Events are opt-in while the extension is experimental. */
export function jobEventsEnabled(): boolean {
	return process.env.MCP_EVENTS_ENABLED === 'true';
}

/** SEP-3415 is defined for modern-era protocol revision 2026-07-28 and later. */
export function supportsEventsProtocol(
	protocolVersion: string | undefined,
	protocolEra: 'modern' | 'legacy' = 'modern'
): boolean {
	return (
		protocolEra === 'modern' &&
		protocolVersion !== undefined &&
		ISO_DATE_PROTOCOL_VERSION.test(protocolVersion) &&
		protocolVersion >= '2026-07-28'
	);
}

export function registerJobEvents(server: McpServer, options: RegisterJobEventsOptions): void {
	const jobs = options.jobs ?? createJobLogReader(options.hfToken, options.username);
	const now = options.now ?? (() => new Date());

	server.server.setRequestHandler(
		EVENTS_LIST_METHOD,
		{ params: EventsListParamsSchema },
		({ cursor }): ServerResult => {
			if (cursor != null) {
				throw new ProtocolError(ProtocolErrorCode.InvalidParams, 'Invalid cursor');
			}
			return {
				resultType: 'complete',
				events: [JOB_STATUS_CHANGED_DESCRIPTOR, JOB_LOG_LINES_DESCRIPTOR, JOB_METRICS_DESCRIPTOR],
			} as ServerResult;
		}
	);

	server.server.setRequestHandler(
		EVENTS_POLL_METHOD,
		{ params: EventsPollParamsSchema },
		async ({ name, arguments: args, cursor, maxAgeMs }): Promise<ServerResult> => {
			if (!JOB_EVENT_NAMES.includes(name)) {
				throw new ProtocolError(NOT_FOUND as ProtocolErrorCode, 'NotFound', { kind: 'event' });
			}
			const jobId = args?.job_id;
			const namespace = args?.namespace;
			if (typeof jobId !== 'string' || !JOB_ID_PATTERN.test(jobId)) {
				throw new ProtocolError(ProtocolErrorCode.InvalidParams, 'job_id must be a valid job ID');
			}
			if (
				namespace !== undefined &&
				(typeof namespace !== 'string' || !NAMESPACE_PATTERN.test(namespace) || namespace === '.' || namespace === '..')
			) {
				throw new ProtocolError(ProtocolErrorCode.InvalidParams, 'namespace must be a valid user or organization name');
			}
			if (!options.jobs && !options.username && namespace === undefined) {
				throw new ProtocolError(
					ProtocolErrorCode.InternalError,
					'Unable to resolve job namespace (Hub whoami unavailable); pass namespace or retry later'
				);
			}

			let job: JobSnapshot;
			try {
				job = await jobs.getJob(jobId, namespace);
			} catch (error) {
				throw jobLookupError(error, jobId);
			}

			if (LINE_CURSOR_EVENTS.includes(name)) {
				const log = await readRedactedLogs(jobs, job, namespace, options.hfToken);
				return pollLogLines(name, job, log, cursor, now);
			}

			const stage = job.status.stage;
			const nextPollMs = TERMINAL_STAGES.has(stage) ? TERMINAL_POLL_MS : ACTIVE_POLL_MS;

			// An unrecognised non-null cursor resets to the current stage with truncated: true per SEP-3415.
			if (typeof cursor === 'string' && !STAGE_CURSOR_PATTERN.test(cursor)) {
				return {
					resultType: 'complete',
					events: [],
					cursor: stage,
					truncated: true,
					hasMore: false,
					nextPollMs,
				} as ServerResult;
			}

			// The cursor is the last stage the client saw. No cursor means "start from now".
			// A job that passes through several stages between polls reports only the latest.
			const changed = typeof cursor === 'string' && cursor !== stage;
			if (!changed) {
				return {
					resultType: 'complete',
					events: [],
					cursor: stage,
					truncated: false,
					hasMore: false,
					nextPollMs,
				} as ServerResult;
			}

			const pollTime = now();
			const timestamp =
				(TERMINAL_STAGES.has(stage) && job.finishedAt) ||
				(stage === 'RUNNING' && job.startedAt) ||
				pollTime.toISOString();

			if (maxAgeMs !== undefined) {
				const eventTime = Date.parse(timestamp);
				if (Number.isFinite(eventTime) && eventTime < pollTime.getTime() - maxAgeMs) {
					return {
						resultType: 'complete',
						events: [],
						cursor: stage,
						truncated: true,
						hasMore: false,
						nextPollMs,
					} as ServerResult;
				}
			}

			const sensitive = collectSensitiveValues(job, [options.hfToken]);
			const message = job.status.message ? redactSensitiveText(job.status.message, sensitive) : undefined;
			const url = job.url ? redactSensitiveText(job.url, sensitive) : undefined;
			const owner = namespace ?? job.owner?.name ?? options.username;
			return {
				resultType: 'complete',
				events: [
					{
						eventId: `${job.id}:${stage}`,
						name: JOB_STATUS_CHANGED,
						timestamp,
						data: {
							job_id: job.id,
							...(owner ? { namespace: owner } : {}),
							stage,
							...(message ? { message } : {}),
							...(url ? { url } : {}),
						},
					},
				],
				cursor: stage,
				truncated: false,
				hasMore: false,
				nextPollMs,
			} as ServerResult;
		}
	);

	logger.debug('registered job events');
}

/**
 * job.log_lines and job.metrics share a cursor: the number of log lines already read.
 * No cursor means "start from now". An unrecognised cursor also starts from now, with truncated: true.
 */
function pollLogLines(
	name: string,
	job: JobSnapshot,
	log: LogWindow,
	cursor: string | null | undefined,
	now: () => Date
): ServerResult {
	const stage = job.status.stage;
	// A finished job's log is known in full only if the read reached its end.
	const finished = TERMINAL_STAGES.has(stage) && log.complete;
	const end = log.firstLine + log.lines.length;
	const recognised = typeof cursor === 'string' && LINE_CURSOR_PATTERN.test(cursor);
	const from = recognised ? Number(cursor) : end;
	// Lines before the window were dropped, so an older cursor is a gap.
	// A read that stopped early can end short of the cursor, which is not a gap.
	// Once the whole log of a finished job was read, a cursor past its end is a gap.
	const truncated = (typeof cursor === 'string' && !recognised) || from < log.firstLine || (finished && from > end);
	const start = Math.min(Math.max(from, log.firstLine), end);
	const fresh = log.lines.slice(start - log.firstLine);
	// Keep a running job's cursor when this short read stopped before it.
	const next = !finished && from > end ? from : end;
	// job.metrics skips the other lines, but its cursor still moves past them.
	const delivering = name === JOB_METRICS ? fresh.filter((line) => METRIC_LINE.test(line)) : fresh;
	return {
		resultType: 'complete',
		events:
			delivering.length > 0
				? [
						{
							eventId: `${job.id}:${name === JOB_METRICS ? 'metrics' : 'log'}:${start}-${end}`,
							name,
							timestamp: now().toISOString(),
							data: { lines: delivering, stage },
						},
					]
				: [],
		cursor: String(next),
		truncated,
		hasMore: false,
		nextPollMs: finished ? TERMINAL_POLL_MS : LOG_LINES_POLL_MS,
		// Experimental normal end (ext-events#26): a finished job's log was read to the end, so nothing follows.
		...(finished ? { terminated: true } : {}),
	} as ServerResult;
}
