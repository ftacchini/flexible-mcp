import {
    FlexibleContainer,
    FlexibleEventSource,
    FlexibleEventSourceModule,
    FlexibleExtractor,
    FlexibleFilter,
    FlexibleResponse,
    Type,
} from 'flexible-core';
import { McpToolEvent } from './mcp-tool-event';
import { McpTool } from './filters/mcp-tool';
import { McpScope } from './filters/mcp-scope';
import { McpDynamicTools } from './filters/mcp-dynamic-tools';
import { McpCancellation } from './extractors/mcp-cancellation';
import { McpArgument } from './extractors/mcp-argument';
import { McpArguments } from './extractors/mcp-arguments';
import { McpToolName } from './extractors/mcp-tool-name';
import { McpCaller } from './extractors/mcp-caller';

/**
 * The tools app's event source: `McpModule` hands it each `tools/call` as an `McpToolEvent`, and it
 * returns what the matching controller answered. It owns no transport: the HTTP request arrives
 * through the app's outer layer.
 */
export class McpEventSource implements FlexibleEventSource {
    public readonly availableEventTypes = [McpToolEvent.EventType];
    public readonly filters: Type<FlexibleFilter>[] = [McpTool, McpScope, McpDynamicTools];
    public readonly extractors: Type<FlexibleExtractor>[] = [McpArgument, McpArguments, McpToolName, McpCaller, McpCancellation];

    private handler?: (event: McpToolEvent) => Promise<FlexibleResponse[]>;
    private running = false;

    public async run(): Promise<boolean> {
        this.running = true;
        return true;
    }

    public async stop(): Promise<boolean> {
        this.running = false;
        return true;
    }

    public onEvent(handler: (event: any) => Promise<FlexibleResponse[]>): void {
        this.handler = handler;
    }

    public isRunning(): boolean {
        return this.running && this.handler !== undefined;
    }

    public async dispatch(event: McpToolEvent): Promise<FlexibleResponse[]> {
        if (!this.isRunning()) {
            throw new Error('The MCP tools app is not running: call McpModule.run() first');
        }
        return this.handler!(event);
    }
}

/** Registers one `McpEventSource` in the tools app. */
export class McpEventSourceModule implements FlexibleEventSourceModule {
    constructor(private readonly source: McpEventSource) {}

    public register(): void {}

    public registerIsolated(): void {}

    public getInstance(_container: FlexibleContainer): FlexibleEventSource {
        return this.source;
    }
}
