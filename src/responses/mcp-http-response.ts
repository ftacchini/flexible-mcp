import type { NextFunction, Request, Response } from 'express';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { CallToolRequestSchema, ErrorCode, ListToolsRequestSchema, McpError } from '@modelcontextprotocol/sdk/types.js';
import type { McpModule } from '../mcp-module';
import { McpCallRefused } from '../mcp-call-refused';
import { McpRequestContext } from '../mcp-request-context';

/**
 * Lets the MCP SDK answer one HTTP request: a stateless Streamable HTTP transport with JSON
 * answers, and a server whose `tools/list` and `tools/call` go to the module. The SDK handles
 * `initialize`, `ping`, protocol versions and JSON-RPC errors. One server per request: no session
 * state is kept.
 */
export class McpHttpResponse {
    constructor(
        private readonly module: McpModule,
        private readonly request: Request,
        private readonly body: unknown,
        private readonly context: McpRequestContext
    ) {}

    public async writeToHttpResponse(response: Response, next: NextFunction): Promise<void> {
        const { name, version, title, instructions } = this.module.serverInfo;
        const server = new Server(
            { name, version, ...(title ? { title } : {}) },
            { capabilities: { tools: { listChanged: false } }, ...(instructions ? { instructions } : {}) }
        );
        server.setRequestHandler(ListToolsRequestSchema, async () => {
            try {
                return { tools: (await this.module.listTools(this.context)) as any[] };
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
                    extra.signal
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
        await transport.handleRequest(this.request, response, this.body);
        next();
    }
}
