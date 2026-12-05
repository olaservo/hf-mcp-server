import { afterEach, describe, expect, it } from 'vitest';
import { ProtocolErrorCode, type McpServer } from '@modelcontextprotocol/server';
import { HfApiError } from '@llmindset/hf-mcp';
import {
	EVENTS_LIST_METHOD,
	EVENTS_POLL_METHOD,
	eventsNameHeaderMismatch,
	JOB_LOG_LINES,
	JOB_METRICS,
	JOB_STATUS_CHANGED,
	jobEventsEnabled,
	registerJobEvents,
	supportsEventsProtocol,
	type JobLogReader,
	type JobStatusReader,
} from '../../src/server/events/job-events.js';

type RequestHandler = (params: Record<string, unknown>) => unknown;
type Job = Awaited<ReturnType<JobStatusReader['getJob']>>;

interface PollResult {
	resultType: string;
	terminated?: boolean;
	events: Array<{ eventId: string; name: string; timestamp: string; data: Record<string, unknown> }>;
	cursor: string;
	truncated: boolean;
	hasMore: boolean;
	nextPollMs: number;
}

function setup(
	getJob: JobStatusReader['getJob'],
	readLogs: JobLogReader['readLogs'] = () => Promise.resolve([])
): {
	list: RequestHandler;
	poll: (params: Record<string, unknown>) => Promise<PollResult>;
	calls: Array<[string, string | undefined]>;
	logReads: Array<[string, string | undefined, number]>;
} {
	const handlers = new Map<string, RequestHandler>();
	const server = {
		server: {
			setRequestHandler(method: string, _schemas: unknown, handler: RequestHandler) {
				handlers.set(method, handler);
			},
		},
	} as unknown as McpServer;
	const calls: Array<[string, string | undefined]> = [];
	const logReads: Array<[string, string | undefined, number]> = [];
	registerJobEvents(server, {
		hfToken: 'hf_test',
		username: 'alice',
		jobs: {
			getJob: (jobId, namespace) => {
				calls.push([jobId, namespace]);
				return getJob(jobId, namespace);
			},
			readLogs: (jobId, namespace, maxDurationMs) => {
				logReads.push([jobId, namespace, maxDurationMs]);
				return readLogs(jobId, namespace, maxDurationMs);
			},
		},
		now: () => new Date('2026-11-12T10:00:00Z'),
	});
	const list = handlers.get(EVENTS_LIST_METHOD);
	const poll = handlers.get(EVENTS_POLL_METHOD);
	if (!list || !poll) throw new Error('event handlers were not registered');
	return { list, poll: (params) => poll(params) as Promise<PollResult>, calls, logReads };
}

function job(stage: string, extra: Partial<Job> = {}): Job {
	return { id: 'job-1', status: { stage }, owner: { name: 'alice' }, ...extra };
}

describe('job events', () => {
	afterEach(() => {
		delete process.env.MCP_EVENTS_ENABLED;
	});

	it('is opt-in and limited to the 2026-07-28 protocol and later', () => {
		expect(jobEventsEnabled()).toBe(false);
		process.env.MCP_EVENTS_ENABLED = 'true';
		expect(jobEventsEnabled()).toBe(true);

		expect(supportsEventsProtocol(undefined)).toBe(false);
		expect(supportsEventsProtocol('2025-11-25')).toBe(false);
		expect(supportsEventsProtocol('2026-07-28')).toBe(true);
	});

	it('requires Mcp-Name to match the event name on events/poll only', () => {
		const poll = { method: EVENTS_POLL_METHOD, params: { name: JOB_STATUS_CHANGED } };
		expect(eventsNameHeaderMismatch(poll, JOB_STATUS_CHANGED)).toBeNull();
		const encoded = `=?base64?${Buffer.from(JOB_STATUS_CHANGED).toString('base64')}?=`;
		expect(eventsNameHeaderMismatch(poll, encoded)).toBeNull();
		expect(eventsNameHeaderMismatch(poll, undefined)).toMatch(/required/);
		expect(eventsNameHeaderMismatch(poll, 'job.deleted')).toMatch(/does not match/);
		expect(eventsNameHeaderMismatch({ method: EVENTS_LIST_METHOD, params: {} }, undefined)).toBeNull();
		expect(eventsNameHeaderMismatch({ method: EVENTS_POLL_METHOD, params: {} }, undefined)).toBeNull();
		expect(eventsNameHeaderMismatch({ method: 'tools/call', params: { name: 'x' } }, undefined)).toBeNull();
	});

	it('lists the poll-only event types', () => {
		const { list } = setup(() => Promise.resolve(job('RUNNING')));

		const result = list({}) as { resultType: string; events: Array<Record<string, unknown>> };

		expect(result.resultType).toBe('complete');
		expect(result.events).toHaveLength(3);
		expect(result.events[0]).toMatchObject({ name: JOB_STATUS_CHANGED, delivery: ['poll'] });
		expect(result.events[0]?.inputSchema).toMatchObject({ required: ['job_id'] });
		expect(result.events[1]).toMatchObject({ name: JOB_LOG_LINES, delivery: ['poll'] });
		expect(result.events[1]?.payloadSchema).toMatchObject({ required: ['lines', 'stage'] });
		expect(result.events[2]).toMatchObject({ name: JOB_METRICS, delivery: ['poll'] });
		expect(result.events[2]?.payloadSchema).toMatchObject({ required: ['lines', 'stage'] });
	});

	it('starts from now when no cursor is supplied', async () => {
		const { poll, calls } = setup(() => Promise.resolve(job('RUNNING')));

		const result = await poll({ name: JOB_STATUS_CHANGED, arguments: { job_id: 'job-1' } });

		expect(result).toEqual({
			resultType: 'complete',
			events: [],
			cursor: 'RUNNING',
			truncated: false,
			hasMore: false,
			nextPollMs: 15_000,
		});
		expect(calls).toEqual([['job-1', undefined]]);
	});

	it('reports nothing while the stage matches the cursor', async () => {
		const { poll } = setup(() => Promise.resolve(job('RUNNING')));

		const result = await poll({ name: JOB_STATUS_CHANGED, arguments: { job_id: 'job-1' }, cursor: 'RUNNING' });

		expect(result.events).toEqual([]);
		expect(result.cursor).toBe('RUNNING');
	});

	it('delivers one event when the stage changes and then slows polling', async () => {
		const { poll, calls } = setup(() =>
			Promise.resolve(
				job('ERROR', {
					status: { stage: 'ERROR', message: 'exit code 1' },
					url: 'https://huggingface.co/jobs/acme/job-1',
					finishedAt: '2026-11-12T09:59:00Z',
				})
			)
		);

		const result = await poll({
			name: JOB_STATUS_CHANGED,
			arguments: { job_id: 'job-1', namespace: 'acme' },
			cursor: 'RUNNING',
		});

		expect(result.events).toEqual([
			{
				eventId: 'job-1:ERROR',
				name: JOB_STATUS_CHANGED,
				timestamp: '2026-11-12T09:59:00Z',
				data: {
					job_id: 'job-1',
					namespace: 'acme',
					stage: 'ERROR',
					message: 'exit code 1',
					url: 'https://huggingface.co/jobs/acme/job-1',
				},
			},
		]);
		expect(result.cursor).toBe('ERROR');
		expect(result.nextPollMs).toBe(600_000);
		expect(calls).toEqual([['job-1', 'acme']]);

		const repeat = await poll({
			name: JOB_STATUS_CHANGED,
			arguments: { job_id: 'job-1', namespace: 'acme' },
			cursor: result.cursor,
		});
		expect(repeat.events).toEqual([]);
	});

	it('rejects unknown event names and bad arguments before calling the Hub', async () => {
		const { poll, calls } = setup(() => Promise.resolve(job('RUNNING')));

		await expect(poll({ name: 'job.deleted', arguments: { job_id: 'job-1' } })).rejects.toMatchObject({
			code: -32023,
			data: { kind: 'event' },
		});
		await expect(poll({ name: JOB_STATUS_CHANGED })).rejects.toMatchObject({
			code: ProtocolErrorCode.InvalidParams,
		});
		await expect(
			poll({ name: JOB_STATUS_CHANGED, arguments: { job_id: 'job-1', namespace: 7 } })
		).rejects.toMatchObject({ code: ProtocolErrorCode.InvalidParams });
		expect(calls).toEqual([]);
	});

	it('maps Hub failures onto protocol errors', async () => {
		const failing = (status: number) =>
			setup(() => Promise.reject(new HfApiError('failed', status, 'status text'))).poll({
				name: JOB_STATUS_CHANGED,
				arguments: { job_id: 'job-1' },
				cursor: 'RUNNING',
			});

		await expect(failing(403)).rejects.toMatchObject({ code: -32024 });
		await expect(failing(401)).rejects.toMatchObject({ code: -32024 });
		await expect(failing(404)).rejects.toMatchObject({ code: ProtocolErrorCode.InvalidParams });
		await expect(failing(503)).rejects.toBeInstanceOf(HfApiError);
	});

	describe('job.log_lines', () => {
		const lines = ['step 1', 'step 2', 'step 3'];

		it('replays from the first line when the cursor is "0"', async () => {
			const { poll, logReads } = setup(
				() => Promise.resolve(job('RUNNING')),
				() => Promise.resolve(lines)
			);

			const result = await poll({ name: JOB_LOG_LINES, arguments: { job_id: 'job-1' }, cursor: '0' });

			expect(result).toEqual({
				resultType: 'complete',
				events: [
					{
						eventId: 'job-1:log:0-3',
						name: JOB_LOG_LINES,
						timestamp: '2026-11-12T10:00:00.000Z',
						data: { lines, stage: 'RUNNING' },
					},
				],
				cursor: '3',
				truncated: false,
				hasMore: false,
				nextPollMs: 10_000,
			});
			// A running job's stream is followed for a short window, from the job owner's namespace.
			expect(logReads).toEqual([['job-1', 'alice', 2_000]]);
		});

		it('delivers only the lines past the cursor', async () => {
			const { poll } = setup(
				() => Promise.resolve(job('RUNNING')),
				() => Promise.resolve(lines)
			);

			const result = await poll({ name: JOB_LOG_LINES, arguments: { job_id: 'job-1' }, cursor: '2' });

			expect(result.events).toHaveLength(1);
			expect(result.events[0]).toMatchObject({ eventId: 'job-1:log:2-3', data: { lines: ['step 3'] } });
			expect(result.cursor).toBe('3');
		});

		it('returns no occurrence and keeps the cursor when nothing is new', async () => {
			const { poll } = setup(
				() => Promise.resolve(job('RUNNING')),
				() => Promise.resolve(lines)
			);

			const caughtUp = await poll({ name: JOB_LOG_LINES, arguments: { job_id: 'job-1' }, cursor: '3' });
			expect(caughtUp.events).toEqual([]);
			expect(caughtUp.cursor).toBe('3');

			// The short window on a running job can stop before the cursor. That is not a gap.
			const short = await poll({ name: JOB_LOG_LINES, arguments: { job_id: 'job-1' }, cursor: '5' });
			expect(short.events).toEqual([]);
			expect(short).toMatchObject({ cursor: '5', truncated: false });
		});

		it('starts from now when no cursor is supplied', async () => {
			const { poll } = setup(
				() => Promise.resolve(job('RUNNING')),
				() => Promise.resolve(lines)
			);

			const result = await poll({ name: JOB_LOG_LINES, arguments: { job_id: 'job-1' } });

			expect(result.events).toEqual([]);
			expect(result.cursor).toBe('3');
		});

		it('reads a finished job to the end and slows polling', async () => {
			const { poll, logReads } = setup(
				() => Promise.resolve(job('COMPLETED')),
				() => Promise.resolve([...lines, '===== Job finished: status=COMPLETED ====='])
			);

			const result = await poll({
				name: JOB_LOG_LINES,
				arguments: { job_id: 'job-1', namespace: 'acme' },
				cursor: '3',
			});

			expect(result.events[0]?.data).toEqual({
				lines: ['===== Job finished: status=COMPLETED ====='],
				stage: 'COMPLETED',
			});
			expect(result).toMatchObject({ cursor: '4', truncated: false, nextPollMs: 600_000, terminated: true });
			expect(logReads).toEqual([['job-1', 'acme', 30_000]]);
		});

		it('reports a cursor past the end of a finished log as truncated', async () => {
			const { poll } = setup(
				() => Promise.resolve(job('ERROR')),
				() => Promise.resolve(lines)
			);

			const result = await poll({ name: JOB_LOG_LINES, arguments: { job_id: 'job-1' }, cursor: '9' });

			expect(result).toMatchObject({ events: [], cursor: '3', truncated: true, terminated: true });
		});

		it('redacts the caller token and rejects a malformed cursor', async () => {
			const { poll, calls } = setup(
				() => Promise.resolve(job('RUNNING')),
				() => Promise.resolve(['token=hf_test'])
			);

			const result = await poll({ name: JOB_LOG_LINES, arguments: { job_id: 'job-1' }, cursor: '0' });
			expect(result.events[0]?.data).toMatchObject({ lines: ['token=<redacted>'] });

			await expect(
				poll({ name: JOB_LOG_LINES, arguments: { job_id: 'job-1' }, cursor: 'RUNNING' })
			).rejects.toMatchObject({ code: ProtocolErrorCode.InvalidParams });
			expect(calls).toHaveLength(1);
		});
	});

	describe('job.metrics', () => {
		const lines = [
			'Downloading model',
			"{'loss': 0.9, 'epoch': 1.0}",
			"{'eval_loss': 0.71, 'eval_runtime': 1.2, 'epoch': 1.0}",
			'step 20/40',
			"{'eval_loss': 0.65, 'epoch': 2.0}",
			'retrieval_loss=0.3',
		];

		it('delivers only metric lines and counts every line in the cursor', async () => {
			const { poll } = setup(
				() => Promise.resolve(job('RUNNING')),
				() => Promise.resolve(lines)
			);

			const result = await poll({ name: JOB_METRICS, arguments: { job_id: 'job-1' }, cursor: '0' });

			expect(result).toEqual({
				resultType: 'complete',
				events: [
					{
						eventId: 'job-1:metrics:0-6',
						name: JOB_METRICS,
						timestamp: '2026-11-12T10:00:00.000Z',
						data: { lines: [lines[2], lines[4]], stage: 'RUNNING' },
					},
				],
				cursor: '6',
				truncated: false,
				hasMore: false,
				nextPollMs: 10_000,
			});
		});

		it('advances the cursor past skipped lines when none match', async () => {
			const { poll } = setup(
				() => Promise.resolve(job('RUNNING')),
				() => Promise.resolve(lines.slice(0, 2))
			);

			const result = await poll({ name: JOB_METRICS, arguments: { job_id: 'job-1' }, cursor: '0' });

			expect(result).toMatchObject({ events: [], cursor: '2', truncated: false });
			expect(result).not.toHaveProperty('terminated');

			const repeat = await poll({ name: JOB_METRICS, arguments: { job_id: 'job-1' }, cursor: result.cursor });
			expect(repeat).toMatchObject({ events: [], cursor: '2' });
		});

		it('marks the final poll of a finished job terminated, with or without a match', async () => {
			const finished = (log: string[]) =>
				setup(
					() => Promise.resolve(job('COMPLETED')),
					() => Promise.resolve(log)
				).poll({ name: JOB_METRICS, arguments: { job_id: 'job-1' }, cursor: '5' });

			const last = await finished(lines);
			expect(last).toMatchObject({ cursor: '6', terminated: true });
			expect(last.events).toEqual([]);

			const withMetric = await finished([...lines, "{'eval_loss': 0.6, 'epoch': 3.0}"]);
			expect(withMetric).toMatchObject({ cursor: '7', terminated: true });
			expect(withMetric.events[0]?.data).toEqual({
				lines: ["{'eval_loss': 0.6, 'epoch': 3.0}"],
				stage: 'COMPLETED',
			});
		});

		it('rejects a malformed cursor', async () => {
			const { poll, calls } = setup(() => Promise.resolve(job('RUNNING')));

			await expect(poll({ name: JOB_METRICS, arguments: { job_id: 'job-1' }, cursor: 'x' })).rejects.toMatchObject({
				code: ProtocolErrorCode.InvalidParams,
				message: expect.stringContaining('job.metrics cursor'),
			});
			expect(calls).toEqual([]);
		});
	});
});
