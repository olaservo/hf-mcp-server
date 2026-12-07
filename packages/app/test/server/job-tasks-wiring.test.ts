import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createMcpHandler } from '@modelcontextprotocol/server';
import { createServerFactory } from '../../src/server/mcp-server.js';
import { McpApiClient } from '../../src/server/utils/mcp-api-client.js';
import type { TransportInfo } from '../../src/shared/transport-info.js';

const mocks = vi.hoisted(() => ({
	executeJobs: vi.fn(),
}));

vi.mock('@llmindset/hf-mcp', async (importOriginal) => {
	const actual = await importOriginal<typeof import('@llmindset/hf-mcp')>();
	return {
		...actual,
		HfJobsTool: class {
			execute = mocks.executeJobs;
		},
	};
});

const transportInfo: TransportInfo = {
	transport: 'streamableHttpJson',
	port: 3000,
	defaultHfTokenSet: false,
	externalApiMode: false,
	stdioClient: null,
};

const TASKS = { 'io.modelcontextprotocol/tasks': {} };

/** Builds the real per-request server and sends it one 2026-07-28 request. */
async function call(
	method: string,
	params: Record<string, unknown>,
	extensions: Record<string, unknown>
): Promise<Record<string, unknown>> {
	const factory = createServerFactory(new McpApiClient({ type: 'static' }, transportInfo));
	const { server } = await factory({ authorization: 'Bearer hf_test', 'x-mcp-bouquet': 'jobs' }, undefined, true, {
		protocolEra: 'modern',
		protocolVersion: '2026-07-28',
		isAuthenticated: true,
		authenticatedUser: {
			id: 'user-1',
			type: 'user',
			name: 'alice',
			orgs: [],
			auth: {
				type: 'access_token',
				accessToken: { displayName: 'write-token', role: 'write', createdAt: '2026-01-01T00:00:00.000Z' },
			},
		},
	});
	const handler = createMcpHandler(() => server, { legacy: 'reject', responseMode: 'json' });
	const response = await handler.fetch(
		new Request('http://localhost/mcp', {
			method: 'POST',
			headers: {
				'Content-Type': 'application/json',
				Accept: 'application/json, text/event-stream',
				'MCP-Protocol-Version': '2026-07-28',
				'Mcp-Method': method,
				...(method === 'tools/call' ? { 'Mcp-Name': params.name as string } : {}),
			},
			body: JSON.stringify({
				jsonrpc: '2.0',
				id: 1,
				method,
				params: {
					...params,
					_meta: {
						'io.modelcontextprotocol/protocolVersion': '2026-07-28',
						'io.modelcontextprotocol/clientInfo': { name: 'wiring-test', version: '1.0.0' },
						'io.modelcontextprotocol/clientCapabilities': { extensions },
					},
				},
			}),
		})
	);
	const body = (await response.json()) as { result: Record<string, unknown> };
	await handler.close();
	return body.result;
}

const runCall = { name: 'hf_jobs', arguments: { operation: 'run', args: { image: 'python:3.12', command: ['true'] } } };

describe('job tasks wiring', () => {
	beforeEach(() => {
		mocks.executeJobs.mockResolvedValue({
			formatted: 'Job started successfully!',
			totalResults: 1,
			resultsShared: 1,
			structuredContent: {
				operation: 'run',
				outcome: {
					kind: 'job',
					job: {
						id: 'job-1',
						created_at: '2026-12-02T09:59:00.000Z',
						environment_variable_names: [],
						secret_names: [],
						flavor: 'cpu-basic',
						status: { stage: 'SCHEDULING' },
						owner: { id: 'u1', name: 'alice' },
					},
				},
				total_results: 1,
				results_shared: 1,
			},
		});
	});

	afterEach(() => {
		delete process.env.MCP_TASKS_ENABLED;
		delete process.env.MCP_EVENTS_ENABLED;
		delete process.env.MCP_TASK_EVENT_STREAM;
		vi.clearAllMocks();
	});

	it('neither advertises tasks nor returns one with the flag off', async () => {
		const discovered = await call('server/discover', {}, TASKS);
		expect(discovered.capabilities).not.toHaveProperty(['extensions', 'io.modelcontextprotocol/tasks']);

		const result = await call('tools/call', runCall, TASKS);
		expect(result).toMatchObject({ resultType: 'complete', content: [{ text: 'Job started successfully!' }] });
		expect(mocks.executeJobs.mock.calls[0]?.[0]).toEqual(runCall.arguments);
	});

	it('advertises tasks and returns a task with MCP_TASKS_ENABLED=true', async () => {
		process.env.MCP_TASKS_ENABLED = 'true';

		const discovered = await call('server/discover', {}, TASKS);
		expect(discovered.capabilities).toMatchObject({ extensions: { 'io.modelcontextprotocol/tasks': {} } });

		const result = await call('tools/call', runCall, TASKS);
		expect(result).toMatchObject({ resultType: 'task', status: 'working', statusMessage: 'SCHEDULING' });
		expect(result.taskId).toMatch(/^alice\/job-1\./);
		expect(result).not.toHaveProperty('eventStream');
		expect(mocks.executeJobs.mock.calls[0]?.[0]).toMatchObject({ args: { detach: true } });
	});

	it('adds eventStream only with events and MCP_TASK_EVENT_STREAM on', async () => {
		process.env.MCP_TASKS_ENABLED = 'true';
		process.env.MCP_TASK_EVENT_STREAM = 'log_lines';
		const both = { ...TASKS, 'io.modelcontextprotocol/events': {} };

		expect(await call('tools/call', runCall, both)).not.toHaveProperty('eventStream');

		process.env.MCP_EVENTS_ENABLED = 'true';
		expect(await call('tools/call', runCall, both)).toMatchObject({
			eventStream: { name: 'job.log_lines', arguments: { job_id: 'job-1', namespace: 'alice' }, initialCursor: '0' },
		});

		process.env.MCP_TASK_EVENT_STREAM = 'metrics';
		expect(await call('tools/call', runCall, both)).toMatchObject({ eventStream: { name: 'job.metrics' } });

		process.env.MCP_TASK_EVENT_STREAM = 'choice';
		expect(await call('tools/call', runCall, both)).toMatchObject({
			eventStreams: [{ name: 'job.log_lines' }, { name: 'job.metrics' }],
		});
	});
});
