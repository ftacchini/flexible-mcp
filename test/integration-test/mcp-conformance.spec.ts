import { inject } from 'tsyringe';
import { FlexibleApp, FlexibleContainer, FlexibleEvent, FullEvent } from 'flexible-core';
import { Controller, DecoratorsFrameworkModule, ExplicitControllerLoader, Param, Route } from 'flexible-decorators';
import { FromHeaders, HttpDelete, HttpGet, HttpModule, HttpPost, JsonResponse } from 'flexible-http';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { McpModule, McpRequestContext } from '../../src';
import { AuditMiddleware, ProjectTools, UtilityTools } from '../fixtures/sample-tools';

/**
 * Conformance: a real composed app (flexible-http outer layer with its own auth → McpModule →
 * tools app) driven by the official SDK client.
 */
const PORT = 3417;
const BASE = `http://localhost:${PORT}`;
const PROJECT = '3f1c2d9e-6b1a-4c2e-9a77-0c1d2e3f4a5b';

/** The outer layer's authentication: `Bearer <user>:<scope,scope>`. */
function authenticate(header: string | undefined): McpRequestContext | null {
    const match = /^Bearer ([a-z]+):([a-z,]*)$/.exec(header ?? '');
    if (!match) return null;
    return { caller: { userId: match[1] }, grantedScopes: match[2] ? match[2].split(',') : [] };
}

@Controller({ singleton: true })
class OuterController {
    constructor(@inject('McpLayer') private readonly mcp: McpModule) {}

    @Route(HttpPost, { path: '/mcp' })
    async post(@Param(FullEvent) event: FlexibleEvent, @Param(FromHeaders, { name: 'authorization' }) auth: string) {
        const context = authenticate(auth);
        return context ? this.mcp.handle(event, context) : this.mcp.unauthorized();
    }

    @Route(HttpGet, { path: '/mcp' })
    async get(@Param(FullEvent) event: FlexibleEvent, @Param(FromHeaders, { name: 'authorization' }) auth: string) {
        const context = authenticate(auth);
        return context ? this.mcp.handle(event, context) : this.mcp.unauthorized();
    }

    @Route(HttpDelete, { path: '/mcp' })
    async delete(@Param(FullEvent) event: FlexibleEvent, @Param(FromHeaders, { name: 'authorization' }) auth: string) {
        const context = authenticate(auth);
        return context ? this.mcp.handle(event, context) : this.mcp.unauthorized();
    }

    @Route(HttpGet, { path: '/.well-known/oauth-protected-resource' })
    async metadata() {
        return new JsonResponse(this.mcp.protectedResourceMetadata(), 200);
    }
}

async function connect(authorization: string): Promise<Client> {
    const client = new Client({ name: 'conformance-test', version: '1.0.0' });
    const transport = new StreamableHTTPClientTransport(new URL(`${BASE}/mcp`), {
        requestInit: { headers: { authorization } },
    });
    await client.connect(transport);
    return client;
}

describe('flexible-mcp with the SDK client', () => {
    let outer: FlexibleApp;
    let mcp: McpModule;
    const clients: Client[] = [];

    beforeAll(async () => {
        const container = new FlexibleContainer();
        mcp = McpModule.builder()
            .withServerInfo({ name: 'conformance', version: '1.2.3', instructions: 'Use the project tools.' })
            .withControllers([ProjectTools, UtilityTools])
            .withContainer(container)
            .withProtectedResource({
                resource: `${BASE}/mcp`,
                metadataUrl: `${BASE}/.well-known/oauth-protected-resource`,
                authorizationServers: ['https://auth.example.com'],
                scopesSupported: ['read', 'write', 'admin'],
            })
            .build();
        container.registerValue('McpLayer', mcp);
        outer = FlexibleApp.builder()
            .withContainer(container)
            .addEventSource(HttpModule.builder().withPort(PORT).build())
            .addFramework(
                DecoratorsFrameworkModule.builder().withControllerLoader(new ExplicitControllerLoader([OuterController])).build()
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

    async function client(authorization: string): Promise<Client> {
        const c = await connect(authorization);
        clients.push(c);
        return c;
    }

    it('initializes: server info, instructions and the tools capability', async () => {
        const c = await client('Bearer ada:read');
        expect(c.getServerVersion()).toEqual(jasmine.objectContaining({ name: 'conformance', version: '1.2.3' }));
        expect(c.getInstructions()).toBe('Use the project tools.');
        expect(c.getServerCapabilities()?.tools).toBeDefined();
    });

    it('lists only the tools the caller\'s scopes allow, with inferred schemas and annotations', async () => {
        const reader = await client('Bearer ada:read');
        const { tools } = await reader.listTools();
        expect(tools.map((t) => t.name)).toEqual(['get_project', 'add', 'echo_raw', 'fragile', 'plain_value', 'explode']);
        const getProject = tools.find((t) => t.name === 'get_project')!;
        expect(getProject.description).toBe('Reads a project.');
        expect(getProject.annotations).toEqual(jasmine.objectContaining({ readOnlyHint: true }));
        expect(getProject.inputSchema).toEqual(
            jasmine.objectContaining({
                type: 'object',
                required: ['projectId'],
                properties: jasmine.objectContaining({ projectId: jasmine.objectContaining({ format: 'uuid' }) }),
            })
        );

        const admin = await client('Bearer bob:read,write,admin');
        expect((await admin.listTools()).tools.map((t) => t.name)).toContain('delete_project');
    });

    it('calls a tool: value objects built, optional arguments absent, the caller passed through', async () => {
        const c = await client('Bearer ada:read');
        const result: any = await c.callTool({ name: 'get_project', arguments: { projectId: PROJECT } });
        expect(result.isError).toBeFalsy();
        expect(result.structuredContent).toEqual({ projectId: PROJECT, isValueObject: true, verbose: null, caller: 'ada' });
        expect(JSON.parse(result.content[0].text)).toEqual(result.structuredContent);
    });

    it('keeps the tool\'s result behind an after-middleware, and passes raw arguments and the tool name', async () => {
        const c = await client('Bearer ada:');
        const before = AuditMiddleware.calls;
        const sum: any = await c.callTool({ name: 'add', arguments: { a: 2, b: 3 } });
        expect(sum.isError).toBeFalsy();
        expect(sum.content[0].text).toBe('5');
        expect(AuditMiddleware.calls).toBe(before + 1);
        const raw: any = await c.callTool({ name: 'echo_raw', arguments: { anything: [1, 'x'] } });
        expect(raw.structuredContent).toEqual({ name: 'echo_raw', args: { anything: [1, 'x'] } });
    });

    it('answers invalid arguments as a tool error the model can correct, before the tool runs', async () => {
        const c = await client('Bearer ada:read');
        const missing: any = await c.callTool({ name: 'get_project', arguments: {} });
        expect(missing.isError).toBe(true);
        expect(missing.content[0].text).toMatch(/^Invalid arguments for get_project: .*projectId/);
        const before = AuditMiddleware.calls;
        const wrongType: any = await c.callTool({ name: 'add', arguments: { a: 'two', b: 3 } });
        expect(wrongType.isError).toBe(true);
        expect(AuditMiddleware.calls).toBe(before);
    });

    it('answers GET and DELETE with 405 (stateless, JSON only), and the client still works', async () => {
        for (const method of ['GET', 'DELETE']) {
            const response = await fetch(`${BASE}/mcp`, { method, headers: { authorization: 'Bearer ada:read', accept: 'text/event-stream' } });
            expect(response.status).withContext(method).toBe(405);
            expect(response.headers.get('allow')).toBe('POST');
        }
    });

    it('answers a tool the caller may not use exactly like an unknown tool', async () => {
        const c = await client('Bearer ada:read');
        let hidden: any;
        let unknown: any;
        try {
            await c.callTool({ name: 'rename_project', arguments: { projectId: PROJECT, name: 'X' } });
        } catch (error) {
            hidden = error;
        }
        try {
            await c.callTool({ name: 'no_such_tool', arguments: {} });
        } catch (error) {
            unknown = error;
        }
        expect(hidden?.code).toBe(-32602);
        expect(unknown?.code).toBe(-32602);
        expect(hidden.message.replace('rename_project', 'X')).toBe(unknown.message.replace('no_such_tool', 'X'));
    });

    it('a failing filter answers a generic internal error on tools/list, never its message', async () => {
        const c = await client('Bearer boom:read');
        let failure: any;
        try {
            await c.listTools();
        } catch (error) {
            failure = error;
        }
        expect(failure?.code).toBe(-32603);
        expect(String(failure?.message)).not.toContain('hunter2');
    });

    it('a write scope reaches the write tool', async () => {
        const c = await client('Bearer ada:read,write');
        const result: any = await c.callTool({ name: 'rename_project', arguments: { projectId: PROJECT, name: 'New' } });
        expect(result.content[0].text).toBe(`Renamed ${PROJECT} to New`);
    });

    it('a tool that throws answers a generic tool error, never the internal message', async () => {
        const c = await client('Bearer ada:');
        const result: any = await c.callTool({ name: 'explode', arguments: {} });
        expect(result.isError).toBe(true);
        expect(result.content[0].text).toBe('The tool explode failed');
        expect(JSON.stringify(result)).not.toContain('secret internal detail');
    });

    it('a tool answering no McpToolResult fails like a throwing tool', async () => {
        const c = await client('Bearer ada:');
        const result: any = await c.callTool({ name: 'plain_value', arguments: {} });
        expect(result.isError).toBe(true);
        expect(result.content[0].text).toBe('The tool plain_value failed');
    });

    it('an unauthenticated request gets 401 with the RFC 9728 challenge', async () => {
        const response = await fetch(`${BASE}/mcp`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
            body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
        });
        expect(response.status).toBe(401);
        expect(response.headers.get('www-authenticate')).toBe(
            `Bearer resource_metadata="${BASE}/.well-known/oauth-protected-resource"`
        );
    });

    it('serves the protected-resource metadata document', async () => {
        const response = await fetch(`${BASE}/.well-known/oauth-protected-resource`);
        expect(await response.json()).toEqual({
            resource: `${BASE}/mcp`,
            authorization_servers: ['https://auth.example.com'],
            scopes_supported: ['read', 'write', 'admin'],
            bearer_methods_supported: ['header'],
        });
    });

    it('a malformed JSON-RPC body is a protocol error, not a crash', async () => {
        const response = await fetch(`${BASE}/mcp`, {
            method: 'POST',
            headers: {
                authorization: 'Bearer ada:read',
                'content-type': 'application/json',
                accept: 'application/json, text/event-stream',
            },
            body: '{"jsonrpc":"2.0","id":1,',
        });
        expect(response.status).toBe(400);
        const body: any = await response.json();
        expect(body.error.code).toBe(-32700);
    });
});
