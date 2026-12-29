/**
 * What the app's own security layer knows about the request, handed to `McpModule.handle`.
 *
 * flexible-mcp never authenticates: the outer layer of the composed app does, as it does for any
 * other route, and passes the result here.
 * - `caller`: whatever the app uses to describe the caller; tools read it with `@Param(McpCaller)`.
 * - `grantedScopes`: the OAuth scope strings the caller holds; `McpScope` filters compare against them.
 */
export interface McpRequestContext {
    readonly caller?: unknown;
    readonly grantedScopes?: readonly string[];
}

/** The context of a request that brought none: no caller, no scopes. */
export const NO_CONTEXT: McpRequestContext = Object.freeze({ grantedScopes: Object.freeze([]) as readonly string[] });
