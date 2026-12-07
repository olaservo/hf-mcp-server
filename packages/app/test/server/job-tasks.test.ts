import { afterEach, describe, expect, it } from 'vitest';
import { McpServer, createMcpHandler, type McpHttpHandler } from '@modelcontextprotocol/server';
import {
	HF_JOBS_TOOL_CONFIG,
	HfApiError,
	createHfJobsToolResult,
	toHfJobOutput,
	type JobInfo,
} from '@llmindset/hf-mcp';
import {
	TASKS_CANCEL_METHOD,
	TASKS_GET_METHOD,
	TASKS_UPDATE_METHOD,
	jobTasksEnabled,
	registerJobTasks,
	signTaskId,
	taskEventStreamMode,
	verifyTaskId,
	type JobTaskBackend,
	type TaskEventStreamMode,
} from '../../src/server/tasks/job-tasks.js';
import { registerCapabilities } from '../../src/server/utils/capability-utils.js';

const SECRET = 'test-secret';
const NOW = '2026-12-02T10:00:00.000Z';
const TASK_ID = signTaskId('alice', 'job-1', SECRET);

function jobInfo(stage: string, extra: Partial<JobInfo> = {}): JobInfo {
	return {
		id: 'job-1',
		createdAt: '2026-12-02T09:59:00.000Z',
		environment: {},
		flavor: 'cpu-basic',
		status: { stage: stage as JobInfo['status']['stage'] },
		owner: { id: 'u1', name: 'alice', type: 'user' },
		...extra,
	};
}

interface Harness {
	handler: McpHttpHandler;
	toolCalls: Array<Record<string, unknown>>;
	backendCalls: string[];
}

function setup(
	options: {
		job?: () => Promise<JobInfo>;
		logs?: string[];
		eventStream?: TaskEventStreamMode;
		cancel?: () => Promise<void>;
		submitted?: Partial<JobInfo>;
		readLogs?: () => Promise<{ lines: string[]; firstLine: number; complete: boolean }>;
	} = {}
): Harness {
	const toolCalls: Array<Record<string, unknown>> = [];
	const backendCalls: string[] = [];
	const jobs: JobTaskBackend = {
		getJob: (jobId, namespace) => {
			backendCalls.push(`get ${namespace}/${jobId}`);
			return options.job ? options.job() : Promise.resolve(jobInfo('RUNNING'));
		},
		readLogs: (jobId, namespace, maxDurationMs) => {
			backendCalls.push(`logs ${namespace}/${jobId} ${maxDurationMs}`);
			if (options.readLogs) return options.readLogs();
			return Promise.resolve({ lines: options.logs ?? [], firstLine: 0, complete: true });
		},
		cancelJob: (jobId, namespace) => {
			backendCalls.push(`cancel ${namespace}/${jobId}`);
			return options.cancel ? options.cancel() : Promise.resolve();
		},
	};

	const handler = createMcpHandler(
		() => {
			const server = new McpServer({ name: 'job-tasks-test', version: '1.0.0' });
			server.registerTool(
				HF_JOBS_TOOL_CONFIG.name,
				{
					description: HF_JOBS_TOOL_CONFIG.description,
					inputSchema: HF_JOBS_TOOL_CONFIG.schema,
					outputSchema: HF_JOBS_TOOL_CONFIG.outputSchema,
				},
				(params) => {
					toolCalls.push(params);
					if (params.operation === 'ps') {
						return {
							content: [{ type: 'text', text: 'No jobs' }],
							structuredContent: createHfJobsToolResult('ps', {
								formatted: 'No jobs',
								outcome: { kind: 'jobs', jobs: [], total_jobs: 0 },
								totalResults: 0,
								resultsShared: 0,
							}).structuredContent,
						};
					}
					// What hf_jobs returns for a submitted job.
					const submitted = createHfJobsToolResult(params.operation, {
						formatted: 'Job started successfully!',
						outcome: { kind: 'job', job: toHfJobOutput(jobInfo('SCHEDULING', options.submitted)) },
						totalResults: 1,
						resultsShared: 1,
					});
					return {
						content: [{ type: 'text', text: submitted.formatted }],
						structuredContent: submitted.structuredContent,
					};
				}
			);
			registerJobTasks(server, {
				hfToken: 'hf_test',
				username: 'alice',
				jobs,
				now: () => new Date(NOW),
				secret: SECRET,
				eventStream: options.eventStream,
			});
			registerCapabilities(server, { hasTasks: true });
			return server;
		},
		{ legacy: 'reject', responseMode: 'json' }
	);
	return { handler, toolCalls, backendCalls };
}

const NAME_SOURCE: Record<string, string> = {
	'tools/call': 'name',
	[TASKS_GET_METHOD]: 'taskId',
	[TASKS_UPDATE_METHOD]: 'taskId',
	[TASKS_CANCEL_METHOD]: 'taskId',
};

async function rpc(
	handler: McpHttpHandler,
	method: string,
	params: Record<string, unknown>,
	options: { extensions?: Record<string, unknown>; nameHeader?: string } = {}
): Promise<{ status: number; body: { result?: Record<string, unknown>; error?: Record<string, unknown> } }> {
	const headers: Record<string, string> = {
		'Content-Type': 'application/json',
		Accept: 'application/json, text/event-stream',
		'MCP-Protocol-Version': '2026-07-28',
		'Mcp-Method': method,
	};
	const nameField = NAME_SOURCE[method];
	const name = options.nameHeader ?? (nameField ? params[nameField] : undefined);
	if (typeof name === 'string') headers['Mcp-Name'] = name;
	const response = await handler.fetch(
		new Request('http://localhost/mcp', {
			method: 'POST',
			headers,
			body: JSON.stringify({
				jsonrpc: '2.0',
				id: 1,
				method,
				params: {
					...params,
					_meta: {
						'io.modelcontextprotocol/protocolVersion': '2026-07-28',
						'io.modelcontextprotocol/clientInfo': { name: 'job-tasks-test', version: '1.0.0' },
						'io.modelcontextprotocol/clientCapabilities': {
							extensions: options.extensions ?? { 'io.modelcontextprotocol/tasks': {} },
						},
					},
				},
			}),
		})
	);
	return { status: response.status, body: (await response.json()) as never };
}

const BOTH = { 'io.modelcontextprotocol/tasks': {}, 'io.modelcontextprotocol/events': {} };
const STREAM_ARGUMENTS = { job_id: 'job-1', namespace: 'alice' };
const LOG_LINES_STREAM = { name: 'job.log_lines', arguments: STREAM_ARGUMENTS, initialCursor: '0' };
const METRICS_STREAM = { name: 'job.metrics', arguments: STREAM_ARGUMENTS, initialCursor: '0' };

const runCall = {
	name: 'hf_jobs',
	arguments: { operation: 'run', args: { image: 'python:3.12', command: ['python', '-c', 'print(1)'] } },
};

describe('job tasks', () => {
	afterEach(() => {
		delete process.env.MCP_TASKS_ENABLED;
		delete process.env.MCP_TASK_EVENT_STREAM;
	});

	it('is opt-in, and eventStream needs its own variable', () => {
		expect(jobTasksEnabled()).toBe(false);
		expect(taskEventStreamMode()).toBeUndefined();
		process.env.MCP_TASKS_ENABLED = 'true';
		expect(jobTasksEnabled()).toBe(true);
		for (const mode of ['log_lines', 'metrics', 'choice']) {
			process.env.MCP_TASK_EVENT_STREAM = mode;
			expect(taskEventStreamMode()).toBe(mode);
		}
		process.env.MCP_TASK_EVENT_STREAM = 'status';
		expect(taskEventStreamMode()).toBeUndefined();
	});

	describe('task ids', () => {
		it('round-trips the namespace and job id', () => {
			expect(TASK_ID).toMatch(/^alice\/job-1\.[A-Za-z0-9_-]{43}$/);
			expect(verifyTaskId(TASK_ID, SECRET)).toEqual({ namespace: 'alice', jobId: 'job-1' });
		});

		it('rejects tampered, foreign and malformed ids', () => {
			const sig = TASK_ID.slice(TASK_ID.lastIndexOf('.') + 1);
			expect(verifyTaskId(`mallory/job-1.${sig}`, SECRET)).toBeUndefined();
			expect(verifyTaskId(`alice/job-2.${sig}`, SECRET)).toBeUndefined();
			expect(verifyTaskId(`${TASK_ID.slice(0, -1)}${sig.endsWith('A') ? 'B' : 'A'}`, SECRET)).toBeUndefined();
			expect(verifyTaskId(TASK_ID, 'other-secret')).toBeUndefined();
			expect(verifyTaskId('alice/job-1', SECRET)).toBeUndefined();
			expect(verifyTaskId(`job-1.${sig}`, SECRET)).toBeUndefined();
			expect(verifyTaskId(`/job-1.${sig}`, SECRET)).toBeUndefined();
		});
	});

	describe('task creation', () => {
		it('returns a CreateTaskResult for run when the request declares the extension', async () => {
			const { handler, toolCalls, backendCalls } = setup();

			const { body } = await rpc(handler, 'tools/call', runCall);

			expect(body.result).toMatchObject({
				resultType: 'task',
				taskId: TASK_ID,
				status: 'working',
				statusMessage: 'SCHEDULING',
				createdAt: '2026-12-02T09:59:00.000Z',
				lastUpdatedAt: NOW,
				ttlMs: 3_600_000,
				pollIntervalMs: 10_000,
			});
			expect(body.result).not.toHaveProperty('content');
			expect(body.result).not.toHaveProperty('structuredContent');
			expect(body.result).not.toHaveProperty('eventStream');
			// The job is submitted detached, so the call returns without tailing logs.
			expect(toolCalls).toEqual([{ operation: 'run', args: { ...runCall.arguments.args, detach: true } }]);
			expect(backendCalls).toEqual([]);
		});

		it('keeps the task for the job timeout plus an hour', async () => {
			const { handler } = setup({ submitted: { timeout: 7200 } });

			const { body } = await rpc(handler, 'tools/call', runCall);

			expect(body.result).toMatchObject({ resultType: 'task', ttlMs: 10_800_000 });
		});

		it('returns a task for uv too', async () => {
			const { handler } = setup();

			const { body } = await rpc(handler, 'tools/call', {
				name: 'hf_jobs',
				arguments: { operation: 'uv', args: { script: 'print(1)' } },
			});

			expect(body.result).toMatchObject({ resultType: 'task', taskId: TASK_ID });
		});

		it('returns the ordinary tool result when the request does not declare the extension', async () => {
			const { handler, toolCalls } = setup();

			const { body } = await rpc(handler, 'tools/call', runCall, { extensions: {} });

			expect(body.result).toMatchObject({
				resultType: 'complete',
				content: [{ type: 'text', text: 'Job started successfully!' }],
			});
			expect(toolCalls).toEqual([runCall.arguments]);
		});

		it('leaves other operations and calls without args alone', async () => {
			const { handler } = setup();

			const ps = await rpc(handler, 'tools/call', { name: 'hf_jobs', arguments: { operation: 'ps', args: {} } });
			expect(ps.body.result).toMatchObject({ resultType: 'complete', content: [{ text: 'No jobs' }] });

			const help = await rpc(handler, 'tools/call', { name: 'hf_jobs', arguments: { operation: 'run' } });
			expect(help.body.result).toMatchObject({ resultType: 'complete' });
		});

		it('adds eventStream only when enabled and the request declares events', async () => {
			const { handler } = setup({ eventStream: 'log_lines' });

			const withEvents = await rpc(handler, 'tools/call', runCall, { extensions: BOTH });
			expect(withEvents.body.result).toMatchObject({ resultType: 'task', eventStream: LOG_LINES_STREAM });
			expect(withEvents.body.result).not.toHaveProperty('eventStreams');

			const tasksOnly = await rpc(handler, 'tools/call', runCall);
			expect(tasksOnly.body.result).toMatchObject({ resultType: 'task' });
			expect(tasksOnly.body.result).not.toHaveProperty('eventStream');

			const { handler: disabled } = setup();
			const off = await rpc(disabled, 'tools/call', runCall, { extensions: BOTH });
			expect(off.body.result).not.toHaveProperty('eventStream');
		});

		it('links to job.metrics in metrics mode', async () => {
			const { handler } = setup({ eventStream: 'metrics' });

			const { body } = await rpc(handler, 'tools/call', runCall, { extensions: BOTH });

			expect(body.result).toMatchObject({ eventStream: METRICS_STREAM });
		});

		it('offers both streams as eventStreams in choice mode', async () => {
			const { handler } = setup({ eventStream: 'choice' });

			const created = await rpc(handler, 'tools/call', runCall, { extensions: BOTH });
			expect(created.body.result?.eventStreams).toEqual([LOG_LINES_STREAM, METRICS_STREAM]);
			expect(created.body.result).not.toHaveProperty('eventStream');

			const working = await rpc(handler, TASKS_GET_METHOD, { taskId: TASK_ID }, { extensions: BOTH });
			expect(working.body.result?.eventStreams).toEqual(created.body.result?.eventStreams);

			const tasksOnly = await rpc(handler, 'tools/call', runCall);
			expect(tasksOnly.body.result).not.toHaveProperty('eventStreams');
		});
	});

	describe('tasks/get', () => {
		it.each(['SCHEDULING', 'RUNNING'])('reports %s as working with the stage as the message', async (stage) => {
			const { handler, backendCalls } = setup({ job: () => Promise.resolve(jobInfo(stage)) });

			const { body } = await rpc(handler, TASKS_GET_METHOD, { taskId: TASK_ID });

			expect(body.result).toMatchObject({
				resultType: 'complete',
				taskId: TASK_ID,
				status: 'working',
				statusMessage: stage,
				createdAt: '2026-12-02T09:59:00.000Z',
				lastUpdatedAt: NOW,
				ttlMs: 3_600_000,
				pollIntervalMs: 10_000,
			});
			expect(body.result).not.toHaveProperty('result');
			expect(backendCalls).toEqual(['get alice/job-1']);
		});

		it('adds the scheduling timeout to the TTL', async () => {
			const { handler } = setup({
				job: () => Promise.resolve(jobInfo('SCHEDULING', { timeout: 3_600, schedulingTimeoutSeconds: 600 })),
			});

			const { body } = await rpc(handler, TASKS_GET_METHOD, { taskId: TASK_ID });

			expect(body.result).toMatchObject({ ttlMs: 7_800_000 });
		});

		it('maps other Hub errors to an internal error', async () => {
			const { handler } = setup({ job: () => Promise.reject(new HfApiError('busy', 429, 'Too Many Requests')) });

			const { body } = await rpc(handler, TASKS_GET_METHOD, { taskId: TASK_ID });

			expect(body.error).toMatchObject({ code: -32603 });
		});

		it('still returns the result when the log cannot be read', async () => {
			const { handler } = setup({
				job: () => Promise.resolve(jobInfo('COMPLETED')),
				readLogs: () => Promise.reject(new Error('Failed to fetch logs: 403')),
			});

			const { body } = await rpc(handler, TASKS_GET_METHOD, { taskId: TASK_ID });

			expect(body.result).toMatchObject({ status: 'completed' });
			expect(body.result?.result).toMatchObject({
				content: [{ text: expect.stringContaining('Could not read the log.') }],
			});
		});

		it('says when the log was not read to its end', async () => {
			const { handler } = setup({
				job: () => Promise.resolve(jobInfo('COMPLETED')),
				readLogs: () => Promise.resolve({ lines: ['step 1'], firstLine: 0, complete: false }),
			});

			const { body } = await rpc(handler, TASKS_GET_METHOD, { taskId: TASK_ID });

			expect(body.result?.result).toMatchObject({
				content: [{ text: expect.stringContaining('The log was not read to its end.') }],
				structuredContent: { outcome: { logs_finished: false, logs_truncated: true } },
			});
		});

		it('redacts env values from the status message in the result text', async () => {
			const { handler } = setup({
				job: () =>
					Promise.resolve(
						jobInfo('ERROR', {
							environment: { API_KEY: 'sekrit-value' },
							status: { stage: 'ERROR', message: 'failed with sekrit-value' },
						})
					),
			});

			const { body } = await rpc(handler, TASKS_GET_METHOD, { taskId: TASK_ID });

			const text = (body.result?.result as { content: Array<{ text: string }> }).content[0]?.text ?? '';
			expect(text).toContain('**Status:** ERROR');
			expect(text).not.toContain('sekrit-value');
		});

		it('reports a TTL of the job timeout plus an hour', async () => {
			const { handler } = setup({ job: () => Promise.resolve(jobInfo('RUNNING', { timeout: 172_800 })) });

			const { body } = await rpc(handler, TASKS_GET_METHOD, { taskId: TASK_ID });

			expect(body.result).toMatchObject({ status: 'working', ttlMs: 176_400_000 });
		});

		it('repeats the eventStream from creation while the task is working', async () => {
			const { handler } = setup({ eventStream: 'log_lines' });

			const created = await rpc(handler, 'tools/call', runCall, { extensions: BOTH });
			const working = await rpc(handler, TASKS_GET_METHOD, { taskId: TASK_ID }, { extensions: BOTH });

			expect(working.body.result).toMatchObject({ status: 'working', eventStream: LOG_LINES_STREAM });
			expect(working.body.result?.eventStream).toEqual(created.body.result?.eventStream);

			const tasksOnly = await rpc(handler, TASKS_GET_METHOD, { taskId: TASK_ID });
			expect(tasksOnly.body.result).not.toHaveProperty('eventStream');
		});

		it.each(['COMPLETED', 'ERROR', 'CANCELED'])('sends no eventStream once the job is %s', async (stage) => {
			const { handler } = setup({ eventStream: 'log_lines', job: () => Promise.resolve(jobInfo(stage)) });

			const { body } = await rpc(handler, TASKS_GET_METHOD, { taskId: TASK_ID }, { extensions: BOTH });

			expect(body.result).toMatchObject({ statusMessage: stage });
			expect(body.result).not.toHaveProperty('eventStream');
		});

		it('sends no eventStreams once the job has finished', async () => {
			const { handler } = setup({ eventStream: 'choice', job: () => Promise.resolve(jobInfo('COMPLETED')) });

			const { body } = await rpc(handler, TASKS_GET_METHOD, { taskId: TASK_ID }, { extensions: BOTH });

			expect(body.result).toMatchObject({ status: 'completed' });
			expect(body.result).not.toHaveProperty('eventStreams');
		});

		it('reports COMPLETED with the stage and the last 40 log lines', async () => {
			const logs = Array.from({ length: 50 }, (_, i) => `line ${i + 1}`);
			const { handler, backendCalls } = setup({
				job: () =>
					Promise.resolve(jobInfo('COMPLETED', { finishedAt: '2026-12-02T10:05:00.000Z', labels: { name: 'probe' } })),
				logs,
			});

			const { body } = await rpc(handler, TASKS_GET_METHOD, { taskId: TASK_ID });

			expect(body.result).toMatchObject({
				status: 'completed',
				statusMessage: 'COMPLETED',
				lastUpdatedAt: '2026-12-02T10:05:00.000Z',
			});
			const result = body.result?.result as { content: Array<{ text: string }>; isError?: boolean };
			const text = result.content[0]?.text ?? '';
			expect(text).toBe(
				'Job started: job-1\n**Name:** probe\n**Status:** COMPLETED\n\n' +
					'**Logs (last 40 lines):**\n```\n' +
					logs.slice(-40).join('\n') +
					'\n```\n\nJob finished. Full details: https://huggingface.co/jobs/alice/job-1'
			);
			expect(result.isError).toBeUndefined();
			expect(result).toMatchObject({
				structuredContent: { outcome: { kind: 'job', job: { id: 'job-1' }, logs_finished: true } },
			});
			expect(backendCalls).toEqual(['get alice/job-1', 'logs alice/job-1 30000']);
		});

		it('reports ERROR as completed with isError, not failed', async () => {
			const { handler } = setup({
				job: () => Promise.resolve(jobInfo('ERROR', { status: { stage: 'ERROR', message: 'exit code 1' } })),
				logs: ['Traceback'],
			});

			const { body } = await rpc(handler, TASKS_GET_METHOD, { taskId: TASK_ID });

			expect(body.result).toMatchObject({ status: 'completed', statusMessage: 'ERROR' });
			expect(body.result).not.toHaveProperty('error');
			expect(body.result?.result).toMatchObject({
				isError: true,
				content: [{ text: expect.stringContaining('**Status:** ERROR (exit code 1)') }],
			});
		});

		it.each(['CANCELED', 'DELETED'])('reports %s as cancelled', async (stage) => {
			const { handler, backendCalls } = setup({ job: () => Promise.resolve(jobInfo(stage)) });

			const { body } = await rpc(handler, TASKS_GET_METHOD, { taskId: TASK_ID });

			expect(body.result).toMatchObject({ status: 'cancelled', statusMessage: stage });
			expect(body.result).not.toHaveProperty('result');
			expect(backendCalls).toEqual(['get alice/job-1']);
		});

		it('rejects a bad signature without calling the Hub', async () => {
			const { handler, backendCalls } = setup();

			const { body } = await rpc(handler, TASKS_GET_METHOD, { taskId: signTaskId('alice', 'job-1', 'wrong') });

			expect(body.error).toMatchObject({ code: -32602, message: 'Failed to retrieve task: Task not found' });
			expect(backendCalls).toEqual([]);
		});

		it.each([401, 403, 404])('answers a Hub %s as an unknown task', async (status) => {
			const { handler } = setup({ job: () => Promise.reject(new HfApiError('failed', status, 'status text')) });

			const { body } = await rpc(handler, TASKS_GET_METHOD, { taskId: TASK_ID });

			expect(body.error).toMatchObject({ code: -32602 });
		});

		it('requires the request to declare the extension', async () => {
			const { handler, backendCalls } = setup();

			const { body } = await rpc(handler, TASKS_GET_METHOD, { taskId: TASK_ID }, { extensions: {} });

			expect(body.error).toMatchObject({
				code: -32021,
				data: { requiredCapabilities: { extensions: { 'io.modelcontextprotocol/tasks': {} } } },
			});
			expect(backendCalls).toEqual([]);
		});

		it('accepts Mcp-Name equal to the task id and rejects a mismatch', async () => {
			const { handler } = setup();

			const mismatch = await rpc(handler, TASKS_GET_METHOD, { taskId: TASK_ID }, { nameHeader: 'alice/job-2' });
			expect(mismatch.status).toBe(400);
			expect(mismatch.body.error).toMatchObject({ code: -32020 });

			const encoded = `=?base64?${Buffer.from(TASK_ID).toString('base64')}?=`;
			const sentinel = await rpc(handler, TASKS_GET_METHOD, { taskId: TASK_ID }, { nameHeader: encoded });
			expect(sentinel.body.result).toMatchObject({ status: 'working' });
		});
	});

	describe('tasks/cancel', () => {
		it('cancels the job and acknowledges', async () => {
			const { handler, backendCalls } = setup();

			const { body } = await rpc(handler, TASKS_CANCEL_METHOD, { taskId: TASK_ID });

			expect(body.result).toMatchObject({ resultType: 'complete' });
			expect(Object.keys(body.result ?? {}).filter((key) => key !== '_meta')).toEqual(['resultType']);
			expect(backendCalls).toEqual(['get alice/job-1', 'cancel alice/job-1']);
		});

		it('acknowledges a finished job without cancelling it', async () => {
			const { handler, backendCalls } = setup({ job: () => Promise.resolve(jobInfo('COMPLETED')) });

			const { body } = await rpc(handler, TASKS_CANCEL_METHOD, { taskId: TASK_ID });

			expect(body.result).toMatchObject({ resultType: 'complete' });
			expect(backendCalls).toEqual(['get alice/job-1']);
		});

		it('rejects unknown tasks', async () => {
			const { handler, backendCalls } = setup({
				cancel: () => Promise.reject(new HfApiError('failed', 404, 'Not Found')),
			});

			const forged = await rpc(handler, TASKS_CANCEL_METHOD, { taskId: 'alice/job-1.forged' });
			expect(forged.body.error).toMatchObject({ code: -32602 });
			expect(backendCalls).toEqual([]);

			const missing = await rpc(handler, TASKS_CANCEL_METHOD, { taskId: TASK_ID });
			expect(missing.body.error).toMatchObject({ code: -32602 });
		});
	});

	describe('tasks/update', () => {
		it('acknowledges a known task and ignores its input responses', async () => {
			const { handler, backendCalls } = setup();

			const { body } = await rpc(handler, TASKS_UPDATE_METHOD, {
				taskId: TASK_ID,
				inputResponses: { name: { action: 'accept', content: {} } },
			});

			expect(body.result).toMatchObject({ resultType: 'complete' });
			expect(backendCalls).toEqual(['get alice/job-1']);
		});

		it('rejects an unknown task', async () => {
			const { handler } = setup();

			const { body } = await rpc(handler, TASKS_UPDATE_METHOD, { taskId: 'alice/job-1.forged' });

			expect(body.error).toMatchObject({ code: -32602 });
		});
	});
});
