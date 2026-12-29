import { FlexibleExtractor, FlexibleResponse, RouteData } from 'flexible-core';
import { McpToolEvent, McpToolEventProperties } from '../mcp-tool-event';

/** Base of the extractors that read an `McpToolEvent`. */
export abstract class McpExtractor implements FlexibleExtractor {
    public isLastFilter?: boolean;
    public contextName?: string;
    public contextType?: any;

    public get staticRouting(): RouteData<McpToolEventProperties> {
        return { eventType: McpToolEvent.EventType } as RouteData<McpToolEventProperties>;
    }

    public async extractValue(
        event: McpToolEvent,
        _response: FlexibleResponse,
        _filterBinnacle: { [key: string]: string },
        _contextBinnacle: { [key: string]: any }
    ): Promise<any> {
        return this.extractFromToolEvent(event);
    }

    protected abstract extractFromToolEvent(event: McpToolEvent): unknown;
}
