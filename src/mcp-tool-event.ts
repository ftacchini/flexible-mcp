import { FlexibleEvent, RouteData } from 'flexible-core';
import { McpRequestContext } from './mcp-request-context';

export type McpToolEventProperties = 'eventType' | 'tool' | 'dynamicTools';

/** How a `tools/call` reaches the tools app. */
export interface McpToolEventOptions {
    /** The JSON-RPC request id of the call, when the client sent one. */
    readonly requestId?: string;
    /** Aborted when the client goes away (the HTTP connection closes) before the tool answers. */
    readonly cancellationToken?: AbortSignal;
    /**
     * Set only for a dynamic tool: the key of the `McpDynamicTools` route whose resolver offered
     * the name. That route, and only that route, matches the event.
     */
    readonly dynamicTools?: string;
}

/** One `tools/call`, dispatched into the tools app. */
export class McpToolEvent implements FlexibleEvent {
    public static readonly EventType = 'McpToolEvent';

    public readonly routeData: RouteData<McpToolEventProperties>;
    public readonly requestId?: string;
    public readonly cancellationToken?: AbortSignal;

    constructor(
        private readonly toolName: string,
        private readonly args: Readonly<Record<string, unknown>>,
        private readonly rawArgs: Readonly<Record<string, unknown>>,
        private readonly context: McpRequestContext,
        options: McpToolEventOptions = {}
    ) {
        this.requestId = options.requestId;
        this.cancellationToken = options.cancellationToken;
        // A declared tool's event has no dynamicTools key, so no McpDynamicTools route matches it.
        this.routeData = (
            options.dynamicTools === undefined
                ? { eventType: McpToolEvent.EventType, tool: toolName }
                : { eventType: McpToolEvent.EventType, tool: toolName, dynamicTools: options.dynamicTools }
        ) as RouteData<McpToolEventProperties>;
    }

    public get eventType(): string {
        return McpToolEvent.EventType;
    }

    /** The key of the dynamic tools route that claimed the call; undefined for a declared tool. */
    public get dynamicTools(): string | undefined {
        return this.routeData.dynamicTools as string | undefined;
    }

    public get data(): McpToolEventData {
        return {
            toolName: this.toolName,
            arguments: this.args,
            rawArguments: this.rawArgs,
            context: this.context,
        };
    }
}

export interface McpToolEventData {
    readonly toolName: string;
    /** Validated and converted arguments (declared tools); as sent for dynamic tools. */
    readonly arguments: Readonly<Record<string, unknown>>;
    /** The arguments exactly as the client sent them. */
    readonly rawArguments: Readonly<Record<string, unknown>>;
    readonly context: McpRequestContext;
}
