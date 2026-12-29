import { McpScope } from '../../src/filters/mcp-scope';

function scope(required: string | string[]): McpScope {
    return Object.assign(new McpScope(), { scope: required });
}

describe('McpScope', () => {
    it('allows a caller holding every required scope', () => {
        expect(scope('read').allows({ grantedScopes: ['read', 'write'] })).toBe(true);
        expect(scope(['write', 'admin']).allows({ grantedScopes: ['admin', 'write'] })).toBe(true);
    });

    it('refuses a caller missing any required scope, or with no scopes', () => {
        expect(scope(['write', 'admin']).allows({ grantedScopes: ['write'] })).toBe(false);
        expect(scope('read').allows({})).toBe(false);
        expect(scope('read').allows(undefined as any)).toBe(false);
    });

    it('compares exact strings (no prefixes, no case folding)', () => {
        expect(scope('read').allows({ grantedScopes: ['read:all', 'READ'] })).toBe(false);
    });
});
