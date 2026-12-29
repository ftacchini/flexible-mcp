import { McpModule } from '../../src';
import { UtilityTools } from '../fixtures/sample-tools';

function builder() {
    return McpModule.builder().withServerInfo({ name: 's', version: '1' }).withControllers([UtilityTools]);
}

describe('McpModule', () => {
    it('challenges with a plain Bearer when no protected resource is configured', () => {
        const mcp = builder().build();
        expect(mcp.unauthorized().challenge).toBe('Bearer');
        expect(() => mcp.protectedResourceMetadata()).toThrowError(/no protected resource/);
    });

    it('points the challenge at the metadata document when configured', () => {
        const mcp = builder()
            .withProtectedResource({ resource: 'https://api.example.com/mcp', metadataUrl: 'https://api.example.com/.well-known/oauth-protected-resource' })
            .build();
        expect(mcp.unauthorized().challenge).toBe('Bearer resource_metadata="https://api.example.com/.well-known/oauth-protected-resource"');
        expect(mcp.protectedResourceMetadata()).toEqual({ resource: 'https://api.example.com/mcp', bearer_methods_supported: ['header'] });
    });

    it('refuses resource URLs that could break the challenge header or are not http(s)', () => {
        for (const metadataUrl of ['https://x.example.com/a"b', 'https://x.example.com/a b', 'javascript:alert(1)', 'relative/path', 'https://x.example.com/a\\b']) {
            expect(() => builder().withProtectedResource({ resource: 'https://x.example.com/mcp', metadataUrl }))
                .withContext(metadataUrl)
                .toThrowError(/absolute http\(s\) URL/);
        }
    });

    it('needs server info and at least one controller', () => {
        expect(() => McpModule.builder().withControllers([UtilityTools]).build()).toThrowError(/server info/);
        expect(() => McpModule.builder().withServerInfo({ name: 's', version: '1' }).build()).toThrowError(/tools controller/);
    });
});
