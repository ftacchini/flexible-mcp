import { McpRequestContext } from '../mcp-request-context';
import { JsonSchema } from './json-schema';

/**
 * A tool a resolver offers, as it appears in `tools/list`. Only `name` and `inputSchema` are
 * required by MCP; anything else the entry carries (`title`, `annotations`, `outputSchema`,
 * `_meta`, ...) is listed as given. The schema is never compiled: the server behind the tool
 * validates its own arguments.
 */
export interface McpDynamicToolDescription {
    readonly name: string;
    readonly inputSchema: JsonSchema;
    readonly description?: string;
    readonly title?: string;
    readonly [field: string]: unknown;
}

/**
 * Knows, per request, tools that aren't declared in code (for example the operations of servers
 * a caller has connected). Named by a `@Route(McpDynamicTools, { resolver })` route and resolved
 * from the tools app's container.
 *
 * - `list` answers `tools/list`; it may be slow (it can ask other services).
 * - `offers` decides whether a `tools/call` of `name` is this resolver's. It runs for every call
 *   of a name that isn't declared with `@McpTool`, so it must be cheap: no remote calls.
 *
 * Two resolvers must not offer the same name: flexible-mcp refuses such a call rather than run
 * it twice.
 *
 * A resolver is resolved once per module (at `run()`), so whatever it knows about a request
 * comes through `context` (the caller the outer layer passed), never from its own fields.
 */
export interface McpToolResolver {
    /** `signal` aborts when the client goes away; pass it to the requests the listing makes. */
    list(context: McpRequestContext, signal: AbortSignal): Promise<readonly McpDynamicToolDescription[]>;
    offers(name: string, context: McpRequestContext): Promise<boolean> | boolean;
}
