import { FlexibleFilter, RouteData, Type } from 'flexible-core';
import { injectable } from 'tsyringe';
import { McpToolEvent, McpToolEventProperties } from '../mcp-tool-event';
import { McpToolResolver } from '../tools/mcp-tool-resolver';

const keys = new WeakMap<Function, string>();
let nextKey = 1;

/** @internal The routing key of the dynamic tools route that names `resolver`. */
export function dynamicToolsKey(resolver: Function): string {
    let key = keys.get(resolver);
    if (!key) {
        key = `dynamic-${nextKey++}`;
        keys.set(resolver, key);
    }
    return key;
}

/**
 * Declares a route for tools that aren't known in code but asked of a resolver per request:
 *
 * ```ts
 * @Route(McpDynamicTools, { resolver: ConnectedTools })
 * async call(@Param(McpToolName) name: string, @Param(McpArguments) args: Record<string, unknown>) {
 *   ...
 * }
 * ```
 *
 * `tools/list` adds the resolver's `list(context)` after the declared tools. A `tools/call` of a
 * name no `@McpTool` declares is sent to this route when its resolver `offers` the name (and no
 * other resolver does). Arguments are only checked to be an object. Other filters on the route
 * (caller filters such as `McpScope`) decide whether the caller sees and may call these tools.
 */
@injectable()
export class McpDynamicTools implements FlexibleFilter {
    public isLastFilter?: boolean;
    public contextName?: string;
    /** The class that lists and offers the tools (resolved from the tools app's container). */
    public resolver?: Type<McpToolResolver>;

    public get staticRouting(): RouteData<McpToolEventProperties> {
        return {
            eventType: McpToolEvent.EventType,
            dynamicTools: this.resolver ? dynamicToolsKey(this.resolver) : '',
        } as RouteData<McpToolEventProperties>;
    }

    public async filterEvent(event: McpToolEvent): Promise<boolean> {
        // McpModule asked the resolvers before dispatch and marked the one that offered the name.
        return !!this.resolver && event.dynamicTools === dynamicToolsKey(this.resolver);
    }
}
