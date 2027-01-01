import {
    FLEXIBLE_APP_TYPES,
    FlexibleApp,
    FlexibleContainer,
    FlexibleEvent,
    FlexibleLogger,
    FlexibleLoggerModule,
    FlexibleResponse,
    Type,
} from 'flexible-core';
import { DecoratorsFrameworkModule, ExplicitControllerLoader } from 'flexible-decorators';
import { McpEventSource, McpEventSourceModule } from './mcp-event-source';
import { McpToolEvent } from './mcp-tool-event';
import { McpRequestContext, NO_CONTEXT } from './mcp-request-context';
import { McpDynamicToolsDefinition, McpInvalidArgumentsError, McpToolCatalog, McpToolDescription } from './tools/tool-catalog';
import { McpDynamicToolDescription } from './tools/mcp-tool-resolver';
import { McpToolResult } from './tools/mcp-tool-result';
import { McpHttpResponse } from './responses/mcp-http-response';
import { McpUnauthorizedResponse } from './responses/mcp-unauthorized-response';
import { McpMethodNotAllowedResponse } from './responses/mcp-method-not-allowed-response';
import { ProtectedResourceMetadata, ProtectedResource, protectedResourceMetadata } from './protected-resource';
import { McpCallRefused } from './mcp-call-refused';
import { ToolSchema } from '@modelcontextprotocol/sdk/types.js';
import { AjvJsonSchemaValidator } from '@modelcontextprotocol/sdk/validation/ajv-provider.js';

/** Who the server says it is in `initialize`. */
export interface McpServerInfo {
    readonly name: string;
    readonly version: string;
    readonly title?: string;
    /** Free text the client may give the model about how to use the server. */
    readonly instructions?: string;
}


/**
 * The MCP layer of a composed Flexible app.
 *
 * The app's own outer layer (usually an HTTP app with its security middleware) authenticates the
 * request and hands it over with `handle(event, context)`. The module speaks MCP through the
 * official SDK (stateless Streamable HTTP with JSON answers) and dispatches each `tools/call` as an
 * `McpToolEvent` into its tools app: a Flexible app built from the given controllers, whose
 * `@Route(McpTool)` methods are the tools.
 *
 * ```ts
 * const mcp = McpModule.builder()
 *   .withServerInfo({ name: 'my-server', version: '1.0.0' })
 *   .withControllers([ProjectTools])
 *   .build();
 * await mcp.run();
 * ```
 */
export class McpModule {
    public static builder(): McpModuleBuilder {
        return new McpModuleBuilder();
    }

    /** @internal Built by `McpModule.builder()`. */
    constructor(
        public readonly serverInfo: McpServerInfo,
        private readonly catalog: McpToolCatalog,
        private readonly source: McpEventSource,
        private readonly toolsApp: FlexibleApp,
        private readonly toolsContainer: FlexibleContainer,
        private readonly resource?: ProtectedResource,
        /** The largest request body read (bytes); larger bodies answer 413. */
        public readonly maxBodyBytes: number = DEFAULT_MAX_BODY_BYTES
    ) {}

    /**
     * Starts the tools app. Call it once at startup, like any other layer of a composed app.
     * Every dynamic tools resolver is resolved here, so one that can't be built fails at startup
     * rather than on the first call.
     */
    public async run(): Promise<void> {
        await this.toolsApp.run();
        for (const route of this.catalog.dynamic) {
            try {
                route.resolver(this.toolsContainer);
            } catch (error) {
                try {
                    await this.toolsApp.stop();
                } catch (stopError) {
                    this.reportError('MCP tools app could not be stopped after a failed start', stopError);
                }
                throw new Error(`${route.where}: its resolver ${route.resolverName} could not be resolved: ${describe(error)}`);
            }
        }
    }

    public async stop(): Promise<void> {
        await this.toolsApp.stop();
    }

    /**
     * Answers an authenticated MCP request. `event` is the outer layer's HTTP event (flexible-http),
     * `context` what the outer layer knows about the caller. The returned response lets the SDK
     * write the JSON-RPC answer.
     */
    public handle(
        event: FlexibleEvent,
        context: McpRequestContext = NO_CONTEXT
    ): McpHttpResponse | McpMethodNotAllowedResponse {
        const request = (event as any)?.data?.request;
        if (!request) {
            throw new Error('McpModule.handle needs the HTTP event of flexible-http (event.data.request)');
        }
        // Stateless JSON mode: no server-sent event stream (GET) and no session to end (DELETE).
        if (String(request.method).toUpperCase() !== 'POST') {
            return new McpMethodNotAllowedResponse();
        }
        return new McpHttpResponse(this, request, request.body, context);
    }

    /**
     * The answer to an MCP request the outer layer could not authenticate: 401 with
     * `WWW-Authenticate: Bearer`, pointing at the protected-resource metadata when configured.
     */
    public unauthorized(error = 'Authentication required'): McpUnauthorizedResponse {
        return new McpUnauthorizedResponse(error, this.resource?.metadataUrl);
    }

    /**
     * The OAuth 2.0 protected-resource metadata document (RFC 9728), for the app to serve at
     * `/.well-known/oauth-protected-resource`. Throws when the module has no protected resource.
     */
    public protectedResourceMetadata(): ProtectedResourceMetadata {
        if (!this.resource) {
            throw new Error('McpModule has no protected resource: configure it with withProtectedResource');
        }
        return protectedResourceMetadata(this.resource);
    }

    /**
     * The tools this caller sees (`tools/list`): the declared tools, then each dynamic tools
     * route's resolver list in declaration order. A dynamic entry whose name is declared or
     * already listed, isn't a valid tool name, or has no object input schema is dropped (logged).
     * A resolver that fails is left out (logged); the rest are listed. Entries are checked with the
     * MCP SDK's own tool schema, so one bad entry can't make the whole listing unreadable.
     */
    public async listTools(
        context: McpRequestContext,
        signal?: AbortSignal
    ): Promise<(McpToolDescription | McpDynamicToolDescription)[]> {
        const listed: (McpToolDescription | McpDynamicToolDescription)[] = await this.catalog.visibleTo(context, this.toolsContainer);
        if (this.catalog.dynamic.length === 0) return listed;
        // Every declared name, seen or hidden: a dynamic tool named like a hidden declared tool
        // could be listed but never called (the declared tool takes the call).
        const names = new Set(this.catalog.all().map((tool) => tool.name));
        const lists = await Promise.all(
            this.catalog.dynamic.map(async (route) => {
                try {
                    if (!(await route.visibleTo(context, this.toolsContainer))) return [];
                    return (await route.resolver(this.toolsContainer).list(context, signal ?? NEVER_ABORTED)) ?? [];
                } catch (error) {
                    this.reportError('MCP dynamic tools could not be listed', error, { route: route.where });
                    return [];
                }
            })
        );
        // One compiler per listing (the SDK client's own), so compiled schemas don't pile up.
        let outputSchemas: AjvJsonSchemaValidator | undefined;
        const compiler = () => (outputSchemas ??= new AjvJsonSchemaValidator());
        lists.forEach((entries, index) => {
            const route = this.catalog.dynamic[index];
            for (const entry of Array.isArray(entries) ? entries : []) {
                const checked = checkedDynamicEntry(entry, names, compiler);
                if (typeof checked === 'string') {
                    this.reportWarning('MCP dynamic tool dropped from tools/list', {
                        route: route.where,
                        tool: typeof (entry as any)?.name === 'string' ? (entry as any).name.slice(0, 128) : undefined,
                        problem: checked,
                    });
                    continue;
                }
                names.add(checked.name);
                listed.push(checked);
            }
        });
        return listed;
    }

    /**
     * Runs one `tools/call`. An unknown tool, or one the caller may not see, is refused the same
     * way (`unknown_tool`), so a caller can't probe for tools it isn't allowed to use. Arguments
     * that don't fit the input schema answer a tool error naming the problem (so the model can
     * correct the call); the tool doesn't run. A tool that throws answers a generic tool error; the
     * error is logged, never sent.
     */
    public async callTool(
        name: string,
        rawArguments: unknown,
        context: McpRequestContext,
        signal?: AbortSignal,
        requestId?: string
    ): Promise<McpToolResult> {
        const tool = this.catalog.get(name);
        if (!tool) {
            return this.callDynamicTool(name, rawArguments, context, signal, requestId);
        }
        if (!(await tool.visibleTo(context, this.toolsContainer))) {
            throw new McpCallRefused('unknown_tool', `Unknown tool: ${name}`);
        }
        let args: Record<string, unknown>;
        try {
            args = tool.parseArguments(rawArguments);
        } catch (error) {
            if (error instanceof McpInvalidArgumentsError) {
                return McpToolResult.error(error.message);
            }
            throw error;
        }
        const raw = (rawArguments ?? {}) as Record<string, unknown>;
        let responses: FlexibleResponse[];
        try {
            responses = await this.source.dispatch(
                new McpToolEvent(name, args, raw, context, { requestId, cancellationToken: signal })
            );
        } catch (error) {
            this.reportError('MCP tool failed', error, { tool: name });
            return McpToolResult.error(`The tool ${name} failed`);
        }
        return this.resultOf(name, responses);
    }

    /**
     * A name no `@McpTool` declares: every dynamic tools route the caller may use is asked whether
     * its resolver offers it, before anything runs. None → refused like an unknown tool; more
     * than one → a tool error and nothing runs (a call must never run twice); exactly one → sent
     * to that route only. Arguments are only checked to be an object.
     */
    private async callDynamicTool(
        name: string,
        rawArguments: unknown,
        context: McpRequestContext,
        signal: AbortSignal | undefined,
        requestId: string | undefined
    ): Promise<McpToolResult> {
        if (this.catalog.dynamic.length === 0 || !VALID_TOOL_NAME.test(name)) {
            throw new McpCallRefused('unknown_tool', `Unknown tool: ${name}`);
        }
        let claims: McpDynamicToolsDefinition[];
        try {
            const answers = await Promise.all(
                this.catalog.dynamic.map(async (route) =>
                    (await route.visibleTo(context, this.toolsContainer)) &&
                    (await route.resolver(this.toolsContainer).offers(name, context)) === true
                )
            );
            claims = this.catalog.dynamic.filter((_, index) => answers[index]);
        } catch (error) {
            this.reportError('MCP dynamic tool could not be resolved', error, { tool: name });
            return McpToolResult.error(`The tool ${name} failed`);
        }
        if (claims.length === 0) {
            throw new McpCallRefused('unknown_tool', `Unknown tool: ${name}`);
        }
        if (claims.length > 1) {
            this.reportWarning('MCP dynamic tool offered by more than one resolver; not called', {
                tool: name,
                routes: claims.map((route) => route.where),
            });
            return McpToolResult.error(`The tool ${name} is offered more than once, so it was not called`);
        }
        const raw = rawArguments ?? {};
        if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
            return McpToolResult.error(`Invalid arguments for ${name}: must be an object`);
        }
        const args = raw as Record<string, unknown>;
        let responses: FlexibleResponse[];
        try {
            responses = await this.source.dispatch(
                new McpToolEvent(name, args, args, context, { requestId, cancellationToken: signal, dynamicTools: claims[0].key })
            );
        } catch (error) {
            this.reportError('MCP tool failed', error, { tool: name });
            return McpToolResult.error(`The tool ${name} failed`);
        }
        return this.resultOf(name, responses);
    }

    private resultOf(name: string, responses: FlexibleResponse[]): McpToolResult {
        if (responses.length === 0) {
            // The tool's route did not match: a routing filter (for example McpScope) refused it.
            throw new McpCallRefused('unknown_tool', `Unknown tool: ${name}`);
        }
        const error = responses.flatMap((r) => r.errorStack ?? []).find((e) => e !== undefined && e !== null);
        if (error !== undefined) {
            this.reportError('MCP tool failed', error, { tool: name });
            return McpToolResult.error(`The tool ${name} failed`);
        }
        // The pipeline's response stack also holds what before/after middleware returned, so the
        // tool's answer is told apart by its type: the last McpToolResult wins.
        const values = responses.flatMap((r) => r.responseStack ?? []);
        const result = [...values].reverse().find((value) => value instanceof McpToolResult);
        if (result) return result as McpToolResult;
        this.reportError('MCP tool answered no McpToolResult', undefined, { tool: name });
        return McpToolResult.error(`The tool ${name} failed`);
    }

    /** @internal Logs a warning of the MCP layer. */
    public reportWarning(message: string, details: Record<string, unknown> = {}): void {
        this.logger()?.warning(message, details);
    }

    /** @internal Logs an error of the MCP layer (never sent to the client). */
    public reportError(message: string, error: unknown, details: Record<string, unknown> = {}): void {
        this.logger()?.error(message, { ...details, ...(error !== undefined ? { error: describe(error) } : {}) });
    }

    private logger(): FlexibleLogger | undefined {
        try {
            return this.toolsContainer.isRegistered(FLEXIBLE_APP_TYPES.LOGGER)
                ? this.toolsContainer.resolve<FlexibleLogger>(FLEXIBLE_APP_TYPES.LOGGER)
                : undefined;
        } catch {
            return undefined;
        }
    }
}

/** The largest request body read by default (1 MiB). */
export const DEFAULT_MAX_BODY_BYTES = 1024 * 1024;
const VALID_TOOL_NAME = /^[A-Za-z0-9_.-]{1,128}$/;

const NEVER_ABORTED = new AbortController().signal;

/**
 * A resolver's entry as it will be listed (checked with the SDK's `ToolSchema`, which keeps the
 * input schema's own keywords), or why it can't be. `execution` is removed: this server runs no
 * tasks, so a tool can't require them.
 */
function checkedDynamicEntry(
    entry: unknown,
    names: ReadonlySet<string>,
    compiler: () => AjvJsonSchemaValidator
): McpDynamicToolDescription | string {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) return 'not an object';
    const { execution: _tasks, ...rest } = entry as Record<string, unknown>;
    if (typeof rest.name !== 'string' || !VALID_TOOL_NAME.test(rest.name)) return 'invalid name';
    if (names.has(rest.name)) return 'name already declared or listed';
    const parsed = ToolSchema.safeParse(rest);
    if (!parsed.success) {
        const issue = parsed.error.issues[0];
        return `not a valid MCP tool (${issue?.path?.join('.') || 'entry'}: ${issue?.message ?? 'invalid'})`;
    }
    const outputSchema = (parsed.data as { outputSchema?: unknown }).outputSchema;
    if (outputSchema !== undefined) {
        // The SDK client compiles every listed output schema and fails the whole listing on one
        // that doesn't compile: check it the same way here.
        try {
            compiler().getValidator(outputSchema as any);
        } catch (error) {
            return `output schema does not compile (${error instanceof Error ? error.message.slice(0, 200) : 'invalid'})`;
        }
    }
    return parsed.data as unknown as McpDynamicToolDescription;
}


function isHttpUrl(value: string): boolean {
    if (/["\\\s]/.test(value)) return false;
    try {
        const url = new URL(value);
        return url.protocol === 'https:' || url.protocol === 'http:';
    } catch {
        return false;
    }
}

function describe(error: unknown): string {
    if (error instanceof Error) return `${error.name}: ${error.message}`;
    return String(error);
}

/** Builds an `McpModule` and its tools app. */
export class McpModuleBuilder {
    private serverInfo?: McpServerInfo;
    private controllers: Type<object>[] = [];
    private parent?: FlexibleContainer;
    private loggerModule?: FlexibleLoggerModule;
    private resource?: ProtectedResource;
    private maxBodyBytes = DEFAULT_MAX_BODY_BYTES;

    public withServerInfo(info: McpServerInfo): this {
        this.serverInfo = info;
        return this;
    }

    /** The controllers whose `@Route(McpTool)` methods are the tools. */
    public withControllers(controllers: Type<object>[]): this {
        this.controllers = [...controllers];
        return this;
    }

    /** The container the tools app's container is a child of (shared registrations). */
    public withContainer(container: FlexibleContainer): this {
        this.parent = container;
        return this;
    }

    public withLogger(logger: FlexibleLoggerModule): this {
        this.loggerModule = logger;
        return this;
    }

    /**
     * The largest request body the module reads when the outer layer left the body unparsed
     * (default 1 MiB); a larger one answers 413. A body the outer layer parsed is used as is.
     */
    public withMaxBodyBytes(bytes: number): this {
        if (!Number.isInteger(bytes) || bytes < 1) {
            throw new Error('withMaxBodyBytes needs a positive whole number of bytes');
        }
        this.maxBodyBytes = bytes;
        return this;
    }

    /** Publishes the server as an OAuth protected resource (RFC 9728). */
    public withProtectedResource(resource: ProtectedResource): this {
        for (const [field, value] of [
            ['resource', resource.resource],
            ['metadataUrl', resource.metadataUrl],
        ] as const) {
            if (value !== undefined && !isHttpUrl(value)) {
                throw new Error(`Protected resource ${field} must be an absolute http(s) URL without quotes or spaces`);
            }
        }
        this.resource = resource;
        return this;
    }

    public build(): McpModule {
        if (!this.serverInfo) {
            throw new Error('McpModule needs server info: call withServerInfo');
        }
        if (this.controllers.length === 0) {
            throw new Error('McpModule needs at least one tools controller: call withControllers');
        }
        const catalog = McpToolCatalog.fromControllers(this.controllers);
        const container = this.parent ? this.parent.createChild() : new FlexibleContainer();
        const source = new McpEventSource();
        const builder = FlexibleApp.builder()
            .withContainer(container)
            .addEventSource(new McpEventSourceModule(source))
            .addFramework(
                DecoratorsFrameworkModule.builder()
                    .withControllerLoader(new ExplicitControllerLoader(this.controllers))
                    .build()
            );
        if (this.loggerModule) builder.withLogger(this.loggerModule);
        const toolsApp = builder.createApp();
        return new McpModule(this.serverInfo, catalog, source, toolsApp, container, this.resource, this.maxBodyBytes);
    }
}
