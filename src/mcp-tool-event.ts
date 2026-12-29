import { FlexibleEvent, RouteData } from 'flexible-core';
import { McpRequestContext } from './mcp-request-context';

export type McpToolEventProperties = 'eventType' | 'tool';

/**
 * A `tools/call` as a Flexible event: routed to the controller method whose `McpTool` filter has
 * the tool's name. `arguments` are already validated against the tool's input schema and converted
 * (value objects built); `rawArguments` are the arguments as the client sent them.
 */
export class McpToolEvent implements FlexibleEvent {
    public static readonly EventType = 'McpToolEvent';

    public readonly routeData: RouteData<McpToolEventProperties>;

    constructor(
        private readonly toolName: string,
        private readonly args: Readonly<Record<string, unknown>>,
        private readonly rawArgs: Readonly<Record<string, unknown>>,
        private readonly context: McpRequestContext,
        public readonly requestId?: string,
        public readonly cancellationToken?: AbortSignal
    ) {
        this.routeData = { eventType: McpToolEvent.EventType, tool: toolName };
    }

    public get eventType(): string {
        return McpToolEvent.EventType;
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
    readonly arguments: Readonly<Record<string, unknown>>;
    readonly rawArguments: Readonly<Record<string, unknown>>;
    readonly context: McpRequestContext;
}
