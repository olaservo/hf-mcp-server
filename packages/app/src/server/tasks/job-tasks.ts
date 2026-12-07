import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import {
	CLIENT_CAPABILITIES_META_KEY,
	ProtocolError,
	ProtocolErrorCode,
	type McpServer,
	type ServerResult,
} from '@modelcontextprotocol/server';
import {
	HF_JOBS_TOOL_CONFIG,
	HfApiError,
	collectSensitiveValues,
	createHfJobsToolResult,
	redactSensitiveText,
	toHfJobOutput,
	type JobInfo,
} from '@llmindset/hf-mcp';
import {
	EVENTS_EXTENSION,
	JOB_LOG_LINES,
	JOB_METRICS,
	TERMINAL_STAGES,
	createJobLogReader,
	jobLookupError,
	readRedactedLogs,
	type JobLogReader,
} from '../events/job-events.js';
import { logger } from '../utils/logger.js';

// Experimental MCP Tasks extension (SEP-2663, revision 2026-07-28) for hf_jobs run and uv.
export const TASKS_EXTENSION = 'io.modelcontextprotocol/tasks';
export const TASKS_GET_METHOD = 'tasks/get';
export const TASKS_UPDATE_METHOD = 'tasks/update';
export const TASKS_CANCEL_METHOD = 'tasks/cancel';
export const TASK_METHODS: readonly string[] = [TASKS_GET_METHOD, TASKS_UPDATE_METHOD, TASKS_CANCEL_METHOD];

const MISSING_REQUIRED_CLIENT_CAPABILITY = -32021;
const TASK_RETENTION_MS = 3_600_000;
const TASK_POLL_INTERVAL_MS = 10_000;
const RESULT_LOG_LINES = 40;
const TASK_OPERATIONS = new Set(['run', 'uv']);
const CANCELLED_STAGES = new Set(['CANCELED', 'DELETED']);

const TaskIdParamsSchema = z.looseObject({ taskId: z.string() });

/** Tasks are opt-in while the extension is experimental. */
export function jobTasksEnabled(): boolean {
	return process.env.MCP_TASKS_ENABLED === 'true';
}

export type TaskEventStreamMode = 'log_lines' | 'metrics' | 'choice';
const TASK_EVENT_STREAM_MODES: readonly string[] = ['log_lines', 'metrics', 'choice'];

/** Which job event stream non-terminal tasks link to, following the draft in ext-events PR #2. */
export function taskEventStreamMode(): TaskEventStreamMode | undefined {
	const mode = process.env.MCP_TASK_EVENT_STREAM;
	return mode && TASK_EVENT_STREAM_MODES.includes(mode) ? (mode as TaskEventStreamMode) : undefined;
}

let processSecret: Buffer | undefined;

/** The HMAC key for task ids. Without MCP_TASK_SECRET a random key is made once per process. */
export function taskIdSecret(): Buffer {
	if (!processSecret) {
		const configured = process.env.MCP_TASK_SECRET;
		if (configured) {
			processSecret = Buffer.from(configured, 'utf8');
		} else {
			processSecret = randomBytes(32);
			logger.warn('MCP_TASK_SECRET is not set. Using a random key, so a restart invalidates every task id.');
		}
	}
	return processSecret;
}

function signature(body: string, secret: Buffer | string): string {
	return createHmac('sha256', secret).update(body).digest('base64url');
}

/** Task ids are stateless: `<namespace>/<jobId>.<base64url HMAC-SHA256 of "namespace/jobId">`. */
export function signTaskId(namespace: string, jobId: string, secret: Buffer | string = taskIdSecret()): string {
	const body = `${namespace}/${jobId}`;
	return `${body}.${signature(body, secret)}`;
}

/** Returns the job a task id names, or undefined when the id is malformed or its signature is wrong. */
export function verifyTaskId(
	taskId: string,
	secret: Buffer | string = taskIdSecret()
): { namespace: string; jobId: string } | undefined {
	const dot = taskId.lastIndexOf('.');
	const body = taskId.slice(0, dot);
	const slash = body.indexOf('/');
	const namespace = body.slice(0, slash);
	const jobId = body.slice(slash + 1);
	if (dot < 0 || slash <= 0 || !jobId || jobId.includes('/')) return undefined;
	// Compare the encoded text, so no other spelling of the same bytes verifies.
	const given = Buffer.from(taskId.slice(dot + 1));
	const expected = Buffer.from(signature(body, secret));
	if (given.length !== expected.length || !timingSafeEqual(given, expected)) return undefined;
	return { namespace, jobId };
}

/** Whether the request's own `_meta` capabilities declare an extension. The SDK lifts them into the envelope. */
export function requestDeclaresExtension(ctx: unknown, extension: string): boolean {
	const envelope = (ctx as { mcpReq?: { envelope?: Record<string, unknown> } } | undefined)?.mcpReq?.envelope;
	const capabilities = envelope?.[CLIENT_CAPABILITIES_META_KEY] as { extensions?: Record<string, unknown> } | undefined;
	const settings = capabilities?.extensions?.[extension];
	return typeof settings === 'object' && settings !== null;
}

function requireTasksDeclared(ctx: unknown): void {
	if (!requestDeclaresExtension(ctx, TASKS_EXTENSION)) {
		throw new ProtocolError(
			MISSING_REQUIRED_CLIENT_CAPABILITY as ProtocolErrorCode,
			'Missing required client capability',
			{ requiredCapabilities: { extensions: { [TASKS_EXTENSION]: {} } } }
		);
	}
}

function taskNotFound(): ProtocolError {
	return new ProtocolError(ProtocolErrorCode.InvalidParams, 'Failed to retrieve task: Task not found');
}

/** The Jobs API calls behind tasks. Every call uses the caller's own token. */
export interface JobTaskBackend extends JobLogReader {
	getJob(jobId: string, namespace?: string): Promise<JobInfo>;
	cancelJob(jobId: string, namespace?: string): Promise<void>;
}

interface RegisterJobTasksOptions {
	hfToken: string;
	username?: string;
	/** Link non-terminal tasks to this stream when the request also declared the events extension. */
	eventStream?: TaskEventStreamMode;
	/** Test seams; default to the Hub Jobs API, the process clock and the process secret. */
	jobs?: JobTaskBackend;
	now?: () => Date;
	secret?: Buffer | string;
}

type RequestHandler = (request: { method: string; params?: Record<string, unknown> }, ctx: unknown) => Promise<unknown>;

interface SubmittedJob {
	id: string;
	namespace: string;
	stage: string;
	createdAt?: string;
	timeoutSeconds?: number;
	schedulingTimeoutSeconds?: number;
}

/** Reads the job a detached hf_jobs run or uv call submitted, from its structured output. */
function submittedJob(result: unknown): SubmittedJob | undefined {
	const callResult = result as {
		isError?: boolean;
		structuredContent?: {
			outcome?: {
				kind?: string;
				job?: {
					id?: string;
					owner?: { name?: string };
					status?: { stage?: string };
					created_at?: string;
					timeout_seconds?: number;
					scheduling_timeout_seconds?: number;
				};
			};
		};
	};
	const outcome = callResult?.structuredContent?.outcome;
	const job = outcome?.job;
	if (callResult?.isError || outcome?.kind !== 'job' || !job?.id || !job.owner?.name || !job.status?.stage) {
		return undefined;
	}
	return {
		id: job.id,
		namespace: job.owner.name,
		stage: job.status.stage,
		createdAt: job.created_at,
		timeoutSeconds: job.timeout_seconds,
		schedulingTimeoutSeconds: job.scheduling_timeout_seconds,
	};
}

/** A task lives for its job's scheduling and run timeouts plus an hour, so a long job still ends as a task. */
export function taskTtlMs(timeoutSeconds?: number, schedulingTimeoutSeconds?: number): number {
	return ((timeoutSeconds ?? 0) + (schedulingTimeoutSeconds ?? 0)) * 1000 + TASK_RETENTION_MS;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Registers tasks/get, tasks/update and tasks/cancel, and turns hf_jobs run and uv calls
 * from clients that declare the extension into tasks. Call after the tools are registered.
 */
export function registerJobTasks(server: McpServer, options: RegisterJobTasksOptions): void {
	const reader = createJobLogReader(options.hfToken, options.username);
	const jobs: JobTaskBackend = options.jobs ?? {
		...reader,
		getJob: (jobId, namespace) => reader.client.getJob(jobId, namespace),
		cancelJob: (jobId, namespace) => reader.client.cancelJob(jobId, namespace),
	};
	const now = options.now ?? (() => new Date());
	const secret = options.secret ?? taskIdSecret();

	const resolveTask = (taskId: string): { namespace: string; jobId: string } => {
		const ref = verifyTaskId(taskId, secret);
		if (!ref) throw taskNotFound();
		return ref;
	};
	const fetchJob = async (ref: { namespace: string; jobId: string }): Promise<JobInfo> => {
		try {
			return await jobs.getJob(ref.jobId, ref.namespace);
		} catch (error) {
			throw taskLookupError(error, ref.jobId);
		}
	};

	server.server.setRequestHandler(
		TASKS_GET_METHOD,
		{ params: TaskIdParamsSchema },
		async ({ taskId }, ctx): Promise<ServerResult> => {
			requireTasksDeclared(ctx);
			const ref = resolveTask(taskId);
			const job = await fetchJob(ref);
			const stage = job.status.stage;
			const finished = TERMINAL_STAGES.has(stage);
			const base = {
				resultType: 'complete',
				taskId,
				statusMessage: stage,
				createdAt: job.createdAt,
				// The Jobs API reports when a job finished but not when it entered other stages,
				// so a running task carries the time of the poll that saw it.
				lastUpdatedAt: (finished && job.finishedAt) || now().toISOString(),
				ttlMs: taskTtlMs(job.timeout, job.schedulingTimeoutSeconds),
				pollIntervalMs: TASK_POLL_INTERVAL_MS,
			};
			if (CANCELLED_STAGES.has(stage)) return { ...base, status: 'cancelled' } as ServerResult;
			if (!finished) {
				return { ...base, status: 'working', ...eventStreamFields(options.eventStream, ref, ctx) } as ServerResult;
			}
			// A job that ran and failed is still a completed tool call, with isError set.
			// The result must stay retrievable when the log cannot be read.
			let log: { lines: string[]; complete: boolean } = { lines: [], complete: false };
			try {
				log = await readRedactedLogs(jobs, job, ref.namespace, options.hfToken);
			} catch (error) {
				logger.warn({ err: error, jobId: job.id }, 'Could not read the log of a finished job task');
			}
			return { ...base, status: 'completed', result: finishedJobResult(job, log, options.hfToken) } as ServerResult;
		}
	);

	server.server.setRequestHandler(
		TASKS_UPDATE_METHOD,
		{ params: TaskIdParamsSchema },
		async ({ taskId }, ctx): Promise<ServerResult> => {
			requireTasksDeclared(ctx);
			await fetchJob(resolveTask(taskId));
			// Job tasks never enter input_required, so no inputResponses key is outstanding and all are ignored.
			return { resultType: 'complete' } as ServerResult;
		}
	);

	server.server.setRequestHandler(
		TASKS_CANCEL_METHOD,
		{ params: TaskIdParamsSchema },
		async ({ taskId }, ctx): Promise<ServerResult> => {
			requireTasksDeclared(ctx);
			const ref = resolveTask(taskId);
			// A finished job's task is acknowledged without asking the Hub to cancel it.
			const job = await fetchJob(ref);
			if (!TERMINAL_STAGES.has(job.status.stage)) {
				try {
					await jobs.cancelJob(ref.jobId, ref.namespace);
				} catch (error) {
					throw taskLookupError(error, ref.jobId);
				}
			}
			return { resultType: 'complete' } as ServerResult;
		}
	);

	interceptJobSubmissions(server, (job, ctx) => ({
		resultType: 'task',
		taskId: signTaskId(job.namespace, job.id, secret),
		status: 'working',
		statusMessage: job.stage,
		createdAt: job.createdAt ?? now().toISOString(),
		lastUpdatedAt: now().toISOString(),
		ttlMs: taskTtlMs(job.timeoutSeconds, job.schedulingTimeoutSeconds),
		pollIntervalMs: TASK_POLL_INTERVAL_MS,
		...eventStreamFields(options.eventStream, { namespace: job.namespace, jobId: job.id }, ctx),
	}));

	logger.debug('registered job tasks');
}

/**
 * The draft's `eventStream` field, or in `choice` mode an experimental `eventStreams` list that
 * offers both streams. Either is sent only when the request declared both tasks and events.
 */
function eventStreamFields(
	mode: TaskEventStreamMode | undefined,
	ref: { namespace: string; jobId: string },
	ctx: unknown
): Record<string, unknown> {
	if (!mode || !requestDeclaresExtension(ctx, EVENTS_EXTENSION)) return {};
	const stream = (name: string) => ({
		name,
		arguments: { job_id: ref.jobId, namespace: ref.namespace },
		initialCursor: '0',
	});
	if (mode === 'choice') return { eventStreams: [stream(JOB_LOG_LINES), stream(JOB_METRICS)] };
	return { eventStream: stream(mode === 'metrics' ? JOB_METRICS : JOB_LOG_LINES) };
}

/**
 * McpServer validates every hf_jobs result against the tool's output schema, and Server
 * validates it again as a CallToolResult, so a CreateTaskResult cannot come back from the
 * tool callback. This replaces the registered tools/call handler in the SDK's private
 * handler map. The original handler still runs the call, with `detach: true` forced so it
 * returns as soon as the job is submitted. Only the returned CreateTaskResult skips the
 * SDK's result checks. The 2026-07-28 encoder passes `resultType: "task"` through for tools/call.
 */
function interceptJobSubmissions(
	server: McpServer,
	toTask: (job: SubmittedJob, ctx: unknown) => Record<string, unknown>
): void {
	const handlers = (server.server as unknown as { _requestHandlers: Map<string, RequestHandler> })._requestHandlers;
	const original = handlers.get('tools/call');
	if (!original) {
		logger.warn('No tools/call handler to wrap, so hf_jobs calls will not return tasks');
		return;
	}
	handlers.set('tools/call', async (request, ctx) => {
		const params = request.params;
		const toolArguments = params?.arguments;
		if (
			params?.name !== HF_JOBS_TOOL_CONFIG.name ||
			!isPlainObject(toolArguments) ||
			!TASK_OPERATIONS.has(toolArguments.operation as string) ||
			!isPlainObject(toolArguments.args) ||
			!requestDeclaresExtension(ctx, TASKS_EXTENSION)
		) {
			return original(request, ctx);
		}
		const detached = {
			...request,
			params: { ...params, arguments: { ...toolArguments, args: { ...toolArguments.args, detach: true } } },
		};
		const result = await original(detached, ctx);
		// Validation errors, help output and failed submissions come back as ordinary tool results.
		const job = submittedJob(result);
		return job ? toTask(job, ctx) : result;
	});
}

/** The CallToolResult for a finished job: the run operation's text, with the stage and the last log lines. */
function finishedJobResult(
	job: JobInfo,
	log: { lines: string[]; complete: boolean },
	hfToken: string
): Record<string, unknown> {
	const stage = job.status.stage;
	const url = job.url ?? `https://huggingface.co/jobs/${job.owner.name}/${job.id}`;
	const lastLines = log.lines.slice(-RESULT_LOG_LINES);
	const name = job.labels?.name;
	let text = `Job started: ${job.id}\n${name ? `**Name:** ${name}\n` : ''}`;
	text += `**Status:** ${stage}${job.status.message ? ` (${job.status.message})` : ''}\n\n`;
	if (lastLines.length > 0) {
		text += `**Logs (last ${RESULT_LOG_LINES} lines):**\n\`\`\`\n${lastLines.join('\n')}\n\`\`\`\n\n`;
	}
	if (!log.complete) {
		text += lastLines.length > 0 ? 'The log was not read to its end.\n\n' : 'Could not read the log.\n\n';
	}
	text += `Job finished. Full details: ${url}`;
	// The log lines are already redacted. The status message, name and URL come from the job.
	text = redactSensitiveText(text, collectSensitiveValues(job, [hfToken]));

	let structuredContent: unknown;
	try {
		structuredContent = createHfJobsToolResult(undefined, {
			formatted: text,
			outcome: {
				kind: 'job',
				job: toHfJobOutput(job, url, [hfToken]),
				logs: lastLines,
				logs_finished: log.complete,
				logs_truncated: !log.complete,
			},
			totalResults: 1,
			resultsShared: 1,
		}).structuredContent;
	} catch (error) {
		// The text is the result. Structured output is dropped if the Hub's job shape drifts.
		logger.warn({ error, jobId: job.id }, 'Could not build structured output for a finished job task');
	}

	return {
		content: [{ type: 'text', text }],
		...(structuredContent ? { structuredContent } : {}),
		...(stage === 'ERROR' ? { isError: true } : {}),
	};
}

/** No access and no such job look the same, so a task id does not reveal whether a job exists. */
function taskLookupError(error: unknown, jobId: string): ProtocolError {
	if (error instanceof HfApiError && [401, 403, 404].includes(error.status)) return taskNotFound();
	return jobLookupError(error, jobId);
}
