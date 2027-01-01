import type { NextFunction, Request, Response } from 'express';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { CallToolRequestSchema, ErrorCode, ListToolsRequestSchema, McpError } from '@modelcontextprotocol/sdk/types.js';
import type { McpModule } from '../mcp-module';
import { McpCallRefused } from '../mcp-call-refused';
import { McpRequestContext } from '../mcp-request-context';

/**
 * The SDK's own Content-Type rule (`shared/mediaType.js`, not a public export, so it may move in a
 * later 1.x). Without it, the media type before any parameter, lowercased. Either way a wrong
 * guess is safe: a request the SDK refuses after all gets a checked body, one it accepts after
 * all gets an empty one.
 */
const sdkIsJsonContentType: ((header: string | undefined) => boolean) | undefined = (() => {
    try {
        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const found = require('@modelcontextprotocol/sdk/shared/mediaType.js').isJsonContentType;
        return typeof found === 'function' ? found : undefined;
    } catch {
        return undefined;
    }
})();

function isJsonContentType(header: string | undefined): boolean {
    if (sdkIsJsonContentType) return sdkIsJsonContentType(header);
    return (header?.split(';', 1)[0] ?? '').trim().toLowerCase() === 'application/json';
}

type Body = { ok: true; value: unknown } | { ok: false; status: number; code: number; message: string };

/**
 * Lets the MCP SDK answer one HTTP request: a stateless Streamable HTTP transport with JSON
 * answers, and a server whose `tools/list` and `tools/call` go to the module. The SDK handles
 * `initialize`, `ping`, protocol versions and JSON-RPC errors. One server per request: no session
 * state is kept.
 *
 * Before the SDK sees it, the body is read (when the outer layer left it unparsed) with the
 * module's size cap (413 over it, -32700 when it isn't JSON), and a JSON-RPC batch is refused
 * with -32600: MCP removed batching (2025-06-18), and one request must not run many tool calls.
 *
 * When the client goes away before the answer (the HTTP connection closes), the server is closed,
 * which aborts the signal of every call still running (`McpCancellation`).
 */
export class McpHttpResponse {
    constructor(
        private readonly module: McpModule,
        private readonly request: Request,
        private readonly body: unknown,
        private readonly context: McpRequestContext
    ) {}

    public async writeToHttpResponse(response: Response, next: NextFunction): Promise<void> {
        // When the SDK will refuse the request by its headers, it gets an empty body: should it
        // accept after all, the request fails closed instead of skipping the checks below.
        const body = this.sdkChecksFirst() ? { ok: true as const, value: {} } : await this.readBody();
        if (!body.ok) {
            if (body.status === 413) {
                // The rest of the body is left unread: don't keep the connection for another request.
                response.setHeader('Connection', 'close');
            }
            writeJsonRpcError(response, body.status, body.code, body.message);
            next();
            return;
        }
        if (Array.isArray(body.value)) {
            writeJsonRpcError(response, 400, ErrorCode.InvalidRequest, 'Batch requests are not supported');
            next();
            return;
        }
        const { name, version, title, instructions } = this.module.serverInfo;
        const server = new Server(
            { name, version, ...(title ? { title } : {}) },
            { capabilities: { tools: { listChanged: false } }, ...(instructions ? { instructions } : {}) }
        );
        server.setRequestHandler(ListToolsRequestSchema, async (_request, extra) => {
            try {
                return { tools: (await this.module.listTools(this.context, extra.signal)) as any[] };
            } catch (error) {
                this.module.reportError('MCP tools/list failed', error);
                throw new McpError(ErrorCode.InternalError, 'Internal error');
            }
        });
        server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
            try {
                const result = await this.module.callTool(
                    request.params.name,
                    request.params.arguments ?? {},
                    this.context,
                    extra.signal,
                    extra.requestId === undefined ? undefined : String(extra.requestId)
                );
                return result.toCallToolResult() as any;
            } catch (error) {
                if (error instanceof McpCallRefused) {
                    throw new McpError(ErrorCode.InvalidParams, error.message);
                }
                this.module.reportError('MCP tools/call failed', error, { tool: request.params.name });
                throw new McpError(ErrorCode.InternalError, 'Internal error');
            }
        });
        const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
        response.on('close', () => {
            void transport.close();
            void server.close();
        });
        await server.connect(transport);
        await transport.handleRequest(this.request, response, body.value);
        next();
    }

    /**
     * Whether the SDK should answer the request as it is: a request whose Accept or Content-Type
     * the SDK refuses (406, 415) gets that answer before the body is read or checked.
     */
    private sdkChecksFirst(): boolean {
        // The SDK's own rules: Accept by substring, Content-Type by parsed media type.
        const accept = String(this.request.headers?.accept ?? '');
        const contentType = this.request.headers?.['content-type'];
        return !(
            accept.includes('application/json') &&
            accept.includes('text/event-stream') &&
            isJsonContentType(typeof contentType === 'string' ? contentType : undefined)
        );
    }

    /**
     * The parsed body: what the outer layer parsed, else the request stream read with the cap. A
     * `Buffer` or string body counts as unparsed (capped and parsed here).
     */
    private async readBody(): Promise<Body> {
        const given = this.body;
        if (given !== undefined && !Buffer.isBuffer(given) && typeof given !== 'string') {
            return { ok: true, value: given };
        }
        const declared = Number(this.request.headers?.['content-length']);
        if (given === undefined && Number.isFinite(declared) && declared > this.module.maxBodyBytes) {
            return { ok: false, status: 413, code: ErrorCode.InvalidRequest, message: 'Request body too large' };
        }
        let text: string | null | undefined;
        if (typeof given === 'string' || Buffer.isBuffer(given)) {
            const bytes = Buffer.isBuffer(given) ? given.length : Buffer.byteLength(given);
            text = bytes > this.module.maxBodyBytes ? null : given.toString();
        } else {
            text = await readStream(this.request, this.module.maxBodyBytes);
        }
        if (text === null) {
            return { ok: false, status: 413, code: ErrorCode.InvalidRequest, message: 'Request body too large' };
        }
        if (text === undefined) {
            return { ok: false, status: 400, code: ErrorCode.InvalidRequest, message: 'Request body could not be read' };
        }
        try {
            return { ok: true, value: JSON.parse(text) };
        } catch {
            return { ok: false, status: 400, code: ErrorCode.ParseError, message: 'Parse error' };
        }
    }
}

/** The request body as text; null when it is larger than `max` bytes, undefined when it can't be read. */
function readStream(request: Request, max: number): Promise<string | null | undefined> {
    // A stream another layer already consumed (without setting the body) would never end.
    if ((request as any).readableEnded || (request as any).destroyed) return Promise.resolve(undefined);
    return new Promise((resolve) => {
        const chunks: Buffer[] = [];
        let size = 0;
        let done = false;
        const finish = (value: string | null | undefined) => {
            if (!done) {
                done = true;
                resolve(value);
            }
        };
        request.on('data', (chunk: Buffer) => {
            if (done) return;
            size += chunk.length;
            if (size > max) {
                finish(null);
                request.pause?.();
                return;
            }
            chunks.push(chunk);
        });
        request.on('end', () => finish(Buffer.concat(chunks).toString('utf-8')));
        request.on('error', () => finish(undefined));
    });
}

function writeJsonRpcError(response: Response, status: number, code: number, message: string): void {
    response.status(status).json({ jsonrpc: '2.0', id: null, error: { code, message } });
}
