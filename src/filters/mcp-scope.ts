import { injectable } from 'tsyringe';
import { McpCallerFilter } from './mcp-caller-filter';
import { McpRequestContext } from '../mcp-request-context';

/**
 * Requires granted OAuth scopes: the tool is listed and callable only when the caller holds every
 * scope named here. Scope strings are the app's own (published in the protected-resource metadata,
 * RFC 9728); flexible-mcp only compares them.
 *
 * ```ts
 * @Route(McpScope, { scope: 'write' })
 * @Route(McpScope, { scope: ['projects:read', 'agents:run'] })
 * ```
 */
@injectable()
export class McpScope extends McpCallerFilter {
    public scope?: string | readonly string[];

    public get requiredScopes(): readonly string[] {
        if (this.scope === undefined) return [];
        return typeof this.scope === 'string' ? [this.scope] : this.scope;
    }

    public allows(context: McpRequestContext): boolean {
        const granted = new Set(context?.grantedScopes ?? []);
        return this.requiredScopes.every((scope) => granted.has(scope));
    }
}
