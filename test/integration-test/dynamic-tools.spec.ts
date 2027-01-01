import { inject } from 'tsyringe';
import { FlexibleApp, FlexibleContainer, FlexibleEvent, FullEvent } from 'flexible-core';
import { Controller, DecoratorsFrameworkModule, ExplicitControllerLoader, Param, Route } from 'flexible-decorators';
import { FromBody, FromHeaders, HttpBodyType, HttpModule, HttpPost } from 'flexible-http';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { McpModule, McpRequestContext } from '../../src';
import {
    AuditMiddleware,
    BrokenToolsController,
    ConnectedTools,
    ConnectedToolsController,
    PartnerToolsController,
    ProjectTools,
    UtilityTools,
} from '../fixtures/sample-tools';

/**
 * Dynamic tools (flexible-mcp 0.2.0) through a real composed app and the SDK client: listing
 * after the declared tools, routing to exactly one resolver's route, conflicts refused, results
 * passed through, middleware, cancellation, batches and the body size cap.
 */
const PORT = 3418;
const BASE = `http://localhost:${PORT}`;
const MAX_BODY = 64 * 1024;

function authenticate(header: string | undefined): McpRequestContext | null {
    const match = /^Bearer ([a-z]+):([a-z,]*)$/.exec(header ?? '');
    if (!match) return null;
    return { caller: { userId: match[1] }, grantedScopes: match[2] ? match[2].split(',') : [] };
}

@Controller({ singleton: true })
class DynamicOuterController {
    constructor(@inject('DynamicMcpLayer') private readonly mcp: McpModule) {}

    @Route(HttpPost, { path: '/mcp' })
    async post(@Param(FullEvent) event: FlexibleEvent, @Param(FromHeaders, { name: 'authorization' }) auth: string) {
        const context = authenticate(auth);
        return context ? this.mcp.handle(event, context) : this.mcp.unauthorized();
    }

    /** An outer layer that parsed the body as text: the module caps and parses it itself. */
    @Route(HttpPost, { path: '/mcp-text' })
    async postText(
        @Param(FullEvent) event: FlexibleEvent,
        @Param(FromHeaders, { name: 'authorization' }) auth: string,
        @Param(FromBody, { allBody: true, bodyType: HttpBodyType.Text, bodyOptions: { type: 'application/json', limit: '4mb' } }) _text: string
    ) {
        const context = authenticate(auth);
        return context ? this.mcp.handle(event, context) : this.mcp.unauthorized();
    }
}

const rpcHeaders = {
    authorization: 'Bearer ada:read',
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
};

describe('flexible-mcp dynamic tools with the SDK client', () => {
    let outer: FlexibleApp;
    let mcp: McpModule;
    const clients: Client[] = [];

    beforeAll(async () => {
        const container = new FlexibleContainer();
        mcp = McpModule.builder()
            .withServerInfo({ name: 'dynamic', version: '0.2.0' })
            .withControllers([ProjectTools, UtilityTools, ConnectedToolsController, PartnerToolsController, BrokenToolsController])
            .withContainer(container)
            .withMaxBodyBytes(MAX_BODY)
            .build();
        container.registerValue('DynamicMcpLayer', mcp);
        outer = FlexibleApp.builder()
            .withContainer(container)
            .addEventSource(HttpModule.builder().withPort(PORT).build())
            .addFramework(
                DecoratorsFrameworkModule.builder()
                    .withControllerLoader(new ExplicitControllerLoader([DynamicOuterController]))
                    .build()
            )
            .createApp();
        await mcp.run();
        await outer.run();
    });

    afterAll(async () => {
        await Promise.all(clients.map((c) => c.close().catch(() => undefined)));
        await outer.stop();
        await mcp.stop();
    });

    beforeEach(() => {
        ConnectedToolsController.calls = [];
        PartnerToolsController.calls = [];
    });

    async function client(authorization = 'Bearer ada:read'): Promise<Client> {
        const c = new Client({ name: 'dynamic-test', version: '1.0.0' });
        await c.connect(new StreamableHTTPClientTransport(new URL(`${BASE}/mcp`), { requestInit: { headers: { authorization } } }));
        clients.push(c);
        return c;
    }

    async function refusal(promise: Promise<unknown>): Promise<any> {
        try {
            await promise;
        } catch (error) {
            return error;
        }
        throw new Error('expected a refusal');
    }

    it('lists the declared tools, then each resolver\'s tools in order, dropping clashes, duplicates and bad entries', async () => {
        const { tools } = await (await client()).listTools();
        expect(tools.map((t) => t.name)).toEqual([
            'get_project',
            'add',
            'echo_raw',
            'fragile',
            'plain_value',
            'explode',
            'remote__echo',
            'remote__image',
            'remote__slow',
            'remote__tasky',
            'partner__ping',
        ]);
        // Tasks aren't supported here: `execution` is removed from the entry.
        expect((tools.find((t) => t.name === 'remote__tasky') as any).execution).toBeUndefined();
        const echo: any = tools.find((t) => t.name === 'remote__echo');
        // Listed as the resolver gave it: a third-party schema is never rewritten or compiled.
        expect(echo.inputSchema).toEqual({
            $schema: 'http://json-schema.org/draft-07/schema#',
            type: 'object',
            properties: { text: { type: 'string' } },
            'x-vendor-hint': true,
        });
        expect(echo.annotations).toEqual({ readOnlyHint: true });
    });

    it('a dynamic tool named like a declared tool the caller can\'t see is not listed (it could never be called)', async () => {
        const reader = await client('Bearer ada:read');
        const names = (await reader.listTools()).tools.map((t) => t.name);
        expect(names).not.toContain('rename_project');
        const writer = await client('Bearer bob:read,write');
        const writerTools = (await writer.listTools()).tools;
        // The write caller sees the declared one, once.
        expect(writerTools.filter((t) => t.name === 'rename_project').length).toBe(1);
        expect(writerTools.find((t) => t.name === 'rename_project')!.description).toBe('Renames a project.');
    });

    it('a dynamic route\'s caller filters hide its tools and refuse its calls like unknown tools', async () => {
        const stranger = await client('Bearer eve:');
        const names = (await stranger.listTools()).tools.map((t) => t.name);
        expect(names).not.toContain('remote__echo');
        expect(names).toContain('partner__ping');
        const refused = await refusal(stranger.callTool({ name: 'remote__echo', arguments: {} }));
        expect(refused.code).toBe(-32602);
        expect(ConnectedToolsController.calls).toEqual([]);
    });

    it('calls a dynamic tool once, in its own route, with the arguments exactly as sent and the caller', async () => {
        const before = AuditMiddleware.calls;
        const result: any = await (await client()).callTool({
            name: 'remote__echo',
            arguments: { text: 'hi', extra: { nested: [1, 'x'] } },
        });
        expect(result.isError).toBeFalsy();
        expect(result.structuredContent).toEqual({ name: 'remote__echo', args: { text: 'hi', extra: { nested: [1, 'x'] } }, caller: 'ada' });
        expect(ConnectedToolsController.calls).toEqual(['remote__echo']);
        expect(PartnerToolsController.calls).toEqual([]);
        // The route's after-middleware ran: dynamic calls go through Flexible's pipeline.
        expect(AuditMiddleware.calls).toBe(before + 1);
    });

    it('routes each name to the resolver that offers it, and only there', async () => {
        const result: any = await (await client()).callTool({ name: 'partner__ping', arguments: {} });
        expect(result.content[0].text).toBe('pong from partner__ping');
        expect(PartnerToolsController.calls).toEqual(['partner__ping']);
        expect(ConnectedToolsController.calls).toEqual([]);
    });

    it('a name two resolvers offer is refused with a tool error, and neither route runs', async () => {
        const result: any = await (await client()).callTool({ name: 'shared__tool', arguments: {} });
        expect(result.isError).toBe(true);
        expect(result.content[0].text).toBe('The tool shared__tool is offered more than once, so it was not called');
        expect(ConnectedToolsController.calls).toEqual([]);
        expect(PartnerToolsController.calls).toEqual([]);
    });

    it('a name no resolver offers is refused like an unknown tool', async () => {
        const unknown = await refusal((await client()).callTool({ name: 'remote__nothing', arguments: {} }));
        expect(unknown.code).toBe(-32602);
        expect(unknown.message).toContain('Unknown tool: remote__nothing');
    });

    it('a declared tool runs without asking any resolver', async () => {
        const offersBefore = ConnectedTools.offerCalls;
        const result: any = await (await client()).callTool({ name: 'add', arguments: { a: 1, b: 2 } });
        expect(result.content[0].text).toBe('3');
        expect(ConnectedTools.offerCalls).toBe(offersBefore);
        expect(ConnectedToolsController.calls).toEqual([]);
    });

    it('passes a downstream result through unchanged: other content blocks, structuredContent and _meta', async () => {
        const result: any = await (await client()).callTool({ name: 'remote__image', arguments: {} });
        expect(result.content).toEqual([{ type: 'image', data: 'aGk=', mimeType: 'image/png' }]);
        expect(result.structuredContent).toEqual({ width: 1 });
        expect(result._meta).toEqual({ source: 'remote' });
    });

    it('a dynamic tool that throws answers the generic tool error, never its message', async () => {
        const result: any = await (await client()).callTool({ name: 'remote__fail', arguments: {} });
        expect(result.isError).toBe(true);
        expect(result.content[0].text).toBe('The tool remote__fail failed');
        expect(JSON.stringify(result)).not.toContain('hunter2');
    });

    it('a resolver whose listing fails is left out; the others are listed and nothing leaks', async () => {
        const { tools } = await (await client()).listTools();
        expect(tools.map((t) => t.name)).toContain('partner__ping');
        expect(JSON.stringify(tools)).not.toContain('secret');
    });

    it('aborts the call\'s signal when the client goes away before the tool answers', async () => {
        ConnectedToolsController.slowAborted = false;
        const controller = new AbortController();
        const pending = fetch(`${BASE}/mcp`, {
            method: 'POST',
            headers: rpcHeaders,
            body: JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'remote__slow', arguments: {} } }),
            signal: controller.signal,
        }).catch(() => undefined);
        const deadline = Date.now() + 3000;
        while (!ConnectedToolsController.calls.includes('remote__slow') && Date.now() < deadline) {
            await new Promise((resolve) => setTimeout(resolve, 20));
        }
        expect(ConnectedToolsController.calls).toEqual(['remote__slow']);
        controller.abort();
        await pending;
        const abortDeadline = Date.now() + 3000;
        while (!ConnectedToolsController.slowAborted && Date.now() < abortDeadline) {
            await new Promise((resolve) => setTimeout(resolve, 20));
        }
        expect(ConnectedToolsController.slowAborted).toBe(true);
    });

    it('refuses a JSON-RPC batch with -32600 before any tool runs', async () => {
        const call = { jsonrpc: '2.0', method: 'tools/call', params: { name: 'remote__echo', arguments: {} } };
        const response = await fetch(`${BASE}/mcp`, {
            method: 'POST',
            headers: rpcHeaders,
            body: JSON.stringify([
                { ...call, id: 1 },
                { ...call, id: 2 },
            ]),
        });
        expect(response.status).toBe(400);
        expect(((await response.json()) as any).error.code).toBe(-32600);
        expect(ConnectedToolsController.calls).toEqual([]);
    });

    it('refuses a body over the size cap with 413 before any tool runs', async () => {
        const response = await fetch(`${BASE}/mcp`, {
            method: 'POST',
            headers: rpcHeaders,
            body: JSON.stringify({
                jsonrpc: '2.0',
                id: 1,
                method: 'tools/call',
                params: { name: 'remote__echo', arguments: { text: 'x'.repeat(MAX_BODY) } },
            }),
        });
        expect(response.status).toBe(413);
        expect(((await response.json()) as any).error.code).toBe(-32600);
        expect(ConnectedToolsController.calls).toEqual([]);
    });

    it('a string body from the outer layer is parsed and capped by the module', async () => {
        const call = (text: string) =>
            fetch(`${BASE}/mcp-text`, {
                method: 'POST',
                headers: rpcHeaders,
                body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'remote__echo', arguments: { text } } }),
            });
        const small = await call('hello');
        expect(small.status).toBe(200);
        expect(((await small.json()) as any).result.structuredContent.args.text).toBe('hello');
        const big = await call('x'.repeat(MAX_BODY));
        expect(big.status).toBe(413);
        expect(big.headers.get('connection')).toBe('close');
        expect(ConnectedToolsController.calls).toEqual(['remote__echo']);
    });

    it('refuses a declared Content-Length over the cap before reading the body', async () => {
        const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: { pad: 'x'.repeat(MAX_BODY) } });
        const response = await fetch(`${BASE}/mcp`, { method: 'POST', headers: { ...rpcHeaders, 'content-length': String(Buffer.byteLength(body)) }, body });
        expect(response.status).toBe(413);
        expect(response.headers.get('connection')).toBe('close');
    });

    it('keeps the SDK\'s own 415 and 406 answers ahead of the body checks', async () => {
        const batch = JSON.stringify([{ jsonrpc: '2.0', id: 1, method: 'tools/list' }]);
        const wrongType = await fetch(`${BASE}/mcp`, { method: 'POST', headers: { ...rpcHeaders, 'content-type': 'text/plain' }, body: batch });
        expect(wrongType.status).toBe(415);
        const wrongAccept = await fetch(`${BASE}/mcp`, { method: 'POST', headers: { ...rpcHeaders, accept: 'text/html' }, body: batch });
        expect(wrongAccept.status).toBe(406);
    });

    it('a Content-Type the SDK accepts in another case or with parameters still gets the batch and size checks', async () => {
        const call = { jsonrpc: '2.0', method: 'tools/call', params: { name: 'remote__echo', arguments: {} } };
        for (const contentType of ['Application/JSON', 'application/JSON; charset=utf-8', ' application/json ;charset=utf-8']) {
            const batch = await fetch(`${BASE}/mcp`, {
                method: 'POST',
                headers: { ...rpcHeaders, 'content-type': contentType },
                body: JSON.stringify([
                    { ...call, id: 1 },
                    { ...call, id: 2 },
                ]),
            });
            expect(batch.status).withContext(contentType).toBe(400);
            expect(((await batch.json()) as any).error.code).withContext(contentType).toBe(-32600);
            const big = await fetch(`${BASE}/mcp`, {
                method: 'POST',
                headers: { ...rpcHeaders, 'content-type': contentType },
                body: JSON.stringify({ ...call, id: 3, params: { ...call.params, arguments: { text: 'x'.repeat(MAX_BODY) } } }),
            });
            expect(big.status).withContext(contentType).toBe(413);
        }
        expect(ConnectedToolsController.calls).toEqual([]);
    });

    it('pins the SDK\'s Accept rule: JSON alone is refused with 406 (an SDK change must update sdkChecksFirst)', async () => {
        const response = await fetch(`${BASE}/mcp`, {
            method: 'POST',
            headers: { ...rpcHeaders, accept: 'application/json' },
            body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
        });
        expect(response.status).toBe(406);
    });

    it('a Content-Type that only mentions JSON in a parameter gets the SDK\'s 415, batch or not', async () => {
        const response = await fetch(`${BASE}/mcp`, {
            method: 'POST',
            headers: { ...rpcHeaders, 'content-type': 'text/plain; x=application/json' },
            body: JSON.stringify([{ jsonrpc: '2.0', id: 1, method: 'tools/list' }]),
        });
        expect(response.status).toBe(415);
    });

    it('answers a body just under the cap', async () => {
        const text = 'x'.repeat(MAX_BODY - 200);
        const result: any = await (await client()).callTool({ name: 'remote__echo', arguments: { text } });
        expect(result.structuredContent.args.text.length).toBe(text.length);
    });
});
