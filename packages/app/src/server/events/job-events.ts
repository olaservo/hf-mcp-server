import { z } from 'zod';
import { ProtocolError, ProtocolErrorCode, type McpServer, type ServerResult } from '@modelcontextprotocol/server';
import {
	HfApiError,
	JobsApiClient,
	collectSensitiveValues,
	fetchJobLogs,
	redactSensitiveText,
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
// How long one poll follows the log stream of a running job.
const RUNNING_LOG_WINDOW_MS = 2_000;
// Upper bound for reading a finished job's log to the end.
export const FINISHED_LOG_WINDOW_MS = 30_000;

const EventsListParamsSchema = z.looseObject({
	cursor: z.string().optional(),
});

const EventsPollParamsSchema = z.looseObject({
	name: z.string(),
	arguments: z.record(z.string(), z.unknown()).optional(),
	cursor: z.string().nullish(),
});

const JOB_EVENT_INPUT_SCHEMA = {
	type: 'object',
	properties: {
		job_id: { type: 'string', description: 'Job ID returned by hf_jobs run' },
		namespace: {
			type: 'string',
			description: 'User or organization that owns the job. Defaults to the authenticated user.',
		},
	},
	required: ['job_id'],
};

const JOB_STATUS_CHANGED_DESCRIPTOR = {
	name: JOB_STATUS_CHANGED,
	description:
		'Fires when a Hugging Face Job changes stage, for example from RUNNING to COMPLETED or ERROR. ' +
		'Subscribe after starting a job to learn when it finishes without calling hf_jobs inspect.',
	delivery: ['poll'],
	inputSchema: JOB_EVENT_INPUT_SCHEMA,
	payloadSchema: {
		type: 'object',
		properties: {
			job_id: { type: 'string' },
			namespace: { type: 'string' },
			// No enum: the Hub also reports stages such as SCHEDULING that its OpenAPI spec omits.
			stage: { type: 'string' },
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
	createdAt?: string;
	finishedAt?: string;
	labels?: Record<string, string>;
	environment?: Record<string, string>;
	secrets?: Record<string, string | null>;
}

/** The slice of the Jobs API client the poll handler needs. */
export interface JobStatusReader {
	getJob(jobId: string, namespace?: string): Promise<JobSnapshot>;
}

/** Adds log access for job.log_lines and task results. */
export interface JobLogReader extends JobStatusReader {
	/** Reads the job's log from the first line, for at most `maxDurationMs` or until the stream ends. */
	readLogs(jobId: string, namespace: string | undefined, maxDurationMs: number): Promise<string[]>;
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
				maxLines: Number.MAX_SAFE_INTEGER,
			});
			return result.logs;
		},
	};
}

/** Reads a job's log with secrets and the caller's token redacted, following the stream briefly while it runs. */
export async function readRedactedLogs(
	jobs: JobLogReader,
	job: JobSnapshot,
	namespace: string | undefined,
	hfToken: string
): Promise<string[]> {
	const finished = TERMINAL_STAGES.has(job.status.stage);
	const lines = await jobs.readLogs(
		job.id,
		namespace ?? job.owner?.name,
		finished ? FINISHED_LOG_WINDOW_MS : RUNNING_LOG_WINDOW_MS
	);
	const sensitive = collectSensitiveValues({ environment: job.environment ?? {}, secrets: job.secrets }, [hfToken]);
	return lines.map((line) => redactSensitiveText(line, sensitive));
}

interface RegisterJobEventsOptions {
	hfToken: string;
	username?: string;
	/** Test seam; defaults to the Hub Jobs API. */
	jobs?: JobLogReader;
	now?: () => Date;
}

/**
 * SEP-3415 requires `Mcp-Name` to equal `params.name` on events/poll. The SDK checks
 * this header only for its own name-bearing methods, so the transport calls this.
 * Returns a reason when the request must be rejected with 400 HeaderMismatch.
 */
export function eventsNameHeaderMismatch(body: unknown, header: string | string[] | undefined): string | null {
	const request = body as { method?: unknown; params?: { name?: unknown } } | undefined;
	const name = request?.params?.name;
	// A missing or non-string name is the handler's InvalidParams, not a header problem.
	if (request?.method !== EVENTS_POLL_METHOD || typeof name !== 'string') return null;
	if (typeof header !== 'string' || !header) return 'Mcp-Name header is required for events/poll';
	const encoded = /^=\?base64\?(.*)\?=$/.exec(header);
	const value = encoded ? Buffer.from(encoded[1] ?? '', 'base64').toString('utf8') : header;
	return value === name ? null : 'Mcp-Name header does not match params.name';
}

/** Events are opt-in while the extension is experimental. */
export function jobEventsEnabled(): boolean {
	return process.env.MCP_EVENTS_ENABLED === 'true';
}

/** SEP-3415 is defined for protocol revision 2026-07-28 and later. */
export function supportsEventsProtocol(protocolVersion: string | undefined): boolean {
	return protocolVersion !== undefined && protocolVersion >= '2026-07-28';
}

/** Maps Hub failures on a job lookup onto protocol errors shared by events and tasks. */
export function jobLookupError(error: unknown, jobId: string): unknown {
	if (error instanceof HfApiError && (error.status === 401 || error.status === 403)) {
		return new ProtocolError(FORBIDDEN as ProtocolErrorCode, 'Forbidden', { reason: 'No access to this job' });
	}
	if (error instanceof HfApiError && error.status === 404) {
		return new ProtocolError(ProtocolErrorCode.InvalidParams, `Unknown job: ${jobId}`);
	}
	return error;
}

export function registerJobEvents(server: McpServer, options: RegisterJobEventsOptions): void {
	const jobs = options.jobs ?? createJobLogReader(options.hfToken, options.username);
	const now = options.now ?? (() => new Date());

	server.server.setRequestHandler(
		EVENTS_LIST_METHOD,
		{ params: EventsListParamsSchema },
		(): ServerResult =>
			({
				resultType: 'complete',
				events: [JOB_STATUS_CHANGED_DESCRIPTOR, JOB_LOG_LINES_DESCRIPTOR, JOB_METRICS_DESCRIPTOR],
			}) as ServerResult
	);

	server.server.setRequestHandler(
		EVENTS_POLL_METHOD,
		{ params: EventsPollParamsSchema },
		async ({ name, arguments: args, cursor }): Promise<ServerResult> => {
			if (!JOB_EVENT_NAMES.includes(name)) {
				throw new ProtocolError(NOT_FOUND as ProtocolErrorCode, 'NotFound', { kind: 'event' });
			}
			const jobId = args?.job_id;
			const namespace = args?.namespace;
			if (typeof jobId !== 'string' || !jobId) {
				throw new ProtocolError(ProtocolErrorCode.InvalidParams, 'job_id is required');
			}
			if (namespace !== undefined && typeof namespace !== 'string') {
				throw new ProtocolError(ProtocolErrorCode.InvalidParams, 'namespace must be a string');
			}
			const lineCursor = LINE_CURSOR_EVENTS.includes(name);
			const delivered = lineCursor ? parseLineCursor(name, cursor) : undefined;

			let job: JobSnapshot;
			try {
				job = await jobs.getJob(jobId, namespace);
			} catch (error) {
				throw jobLookupError(error, jobId);
			}

			if (lineCursor) {
				const lines = await readRedactedLogs(jobs, job, namespace, options.hfToken);
				return pollLogLines(name, job, lines, delivered, now);
			}

			const stage = job.status.stage;
			// The cursor is the last stage the client saw. No cursor means "start from now".
			// A job that passes through several stages between polls reports only the latest.
			const changed = typeof cursor === 'string' && cursor !== stage;
			const owner = namespace ?? job.owner?.name ?? options.username;
			return {
				resultType: 'complete',
				events: changed
					? [
							{
								eventId: `${job.id}:${stage}`,
								name: JOB_STATUS_CHANGED,
								// The Jobs API reports when a job finished but not when it entered other
								// stages, so those events carry the time of the poll that saw them.
								timestamp: (TERMINAL_STAGES.has(stage) && job.finishedAt) || now().toISOString(),
								data: {
									job_id: job.id,
									...(owner ? { namespace: owner } : {}),
									stage,
									...(job.status.message ? { message: job.status.message } : {}),
									...(job.url ? { url: job.url } : {}),
								},
							},
						]
					: [],
				cursor: stage,
				truncated: false,
				hasMore: false,
				nextPollMs: TERMINAL_STAGES.has(stage) ? TERMINAL_POLL_MS : ACTIVE_POLL_MS,
			} as ServerResult;
		}
	);

	logger.debug('registered job events');
}

/** The job.log_lines and job.metrics cursor is a count of log lines read. No cursor means "start from now". */
function parseLineCursor(name: string, cursor: string | null | undefined): number | undefined {
	if (cursor === undefined || cursor === null) return undefined;
	if (!/^\d+$/.test(cursor)) {
		throw new ProtocolError(ProtocolErrorCode.InvalidParams, `${name} cursor must be a line count`);
	}
	return Number(cursor);
}

function pollLogLines(
	name: string,
	job: JobSnapshot,
	lines: string[],
	delivered: number | undefined,
	now: () => Date
): ServerResult {
	const stage = job.status.stage;
	const finished = TERMINAL_STAGES.has(stage);
	const from = delivered ?? lines.length;
	// A running job's stream is read for a short window, so it can stop short of the cursor.
	// For a finished job the whole log was read, and a cursor past its end is a gap.
	const truncated = finished && from > lines.length;
	const start = truncated ? lines.length : from;
	const fresh = lines.slice(start);
	const end = start + fresh.length;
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
		cursor: String(end),
		truncated,
		hasMore: false,
		nextPollMs: finished ? TERMINAL_POLL_MS : LOG_LINES_POLL_MS,
		// Experimental normal end (ext-events#26): a finished job's log was read to the end, so nothing follows.
		...(finished ? { terminated: true } : {}),
	} as ServerResult;
}
