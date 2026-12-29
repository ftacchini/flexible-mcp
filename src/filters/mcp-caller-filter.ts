import { FlexibleFilter, RouteData } from 'flexible-core';
import { McpToolEvent, McpToolEventProperties } from '../mcp-tool-event';
import { McpRequestContext } from '../mcp-request-context';

/**
 * Base of filters that decide from the caller alone (never from the arguments).
 *
 * They do two jobs with one rule: on `tools/call` they are ordinary Flexible filters (the route
 * only matches when `allows` is true), and on `tools/list` flexible-mcp asks the same `allows` with
 * no arguments to decide whether the caller sees the tool at all. Filters that need the arguments
 * must not extend this class: they still guard calls, but cannot hide tools.
 */
export abstract class McpCallerFilter implements FlexibleFilter {
    public isLastFilter?: boolean;
    public contextName?: string;

    public get staticRouting(): RouteData<McpToolEventProperties> {
        return { eventType: McpToolEvent.EventType } as RouteData<McpToolEventProperties>;
    }

    public abstract allows(context: McpRequestContext): boolean | Promise<boolean>;

    public async filterEvent(event: McpToolEvent): Promise<boolean> {
        return this.allows(event.data.context);
    }
}
