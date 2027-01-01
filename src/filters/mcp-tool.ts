import { FlexibleFilter, RouteData } from 'flexible-core';
import { injectable } from 'tsyringe';
import { McpToolEvent, McpToolEventProperties } from '../mcp-tool-event';
import { ToolEffect } from '../tool-effect';
import { JsonSchema } from '../tools/json-schema';

/**
 * Declares a controller method as an MCP tool and routes that tool's `tools/call` to it.
 *
 * ```ts
 * @Route(McpTool, { name: 'get_invocation', description: 'Reads an invocation', effect: ToolEffect.READ_ONLY })
 * ```
 *
 * `name` defaults to the method name. The tool's input schema comes from the method's
 * `@Param(McpArgument)` parameters; `tools/list` is built from these declarations.
 */
@injectable()
export class McpTool implements FlexibleFilter {
    public isLastFilter?: boolean;
    public contextName?: string;

    /** The tool name clients call; defaults to the method name. */
    public name?: string;
    /** What the tool does, for the model choosing it. Required. */
    public description?: string;
    /** A human-readable title (MCP `title` annotation). */
    public title?: string;
    /** What the tool does to the world (MCP read-only / destructive hints). */
    public effect?: ToolEffect;
    /** Calling it again with the same arguments has no further effect (MCP `idempotentHint`). */
    public idempotent?: boolean;
    /** It reaches outside systems (MCP `openWorldHint`). */
    public openWorld?: boolean;
    /**
     * The whole input schema, for tools that read `@Param(McpArguments)` instead of declaring
     * `@Param(McpArgument)` parameters. Normally inferred; never both.
     */
    public inputSchema?: JsonSchema;

    public get toolName(): string {
        return this.name ?? this.contextName ?? '';
    }

    public get staticRouting(): RouteData<McpToolEventProperties> {
        return { eventType: McpToolEvent.EventType, tool: this.toolName } as RouteData<McpToolEventProperties>;
    }

    public async filterEvent(event: McpToolEvent): Promise<boolean> {
        return event.data.toolName === this.toolName;
    }
}
