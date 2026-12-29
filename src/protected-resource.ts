/**
 * The MCP server as an OAuth 2.0 protected resource (RFC 9728). Scope names are the app's own;
 * they are published here so clients know which ones to ask for.
 */
export interface ProtectedResource {
    /** The resource identifier: the MCP endpoint's URL, e.g. `https://api.example.com/mcp`. */
    readonly resource: string;
    /** Where the app serves the metadata document; sent in `WWW-Authenticate` on a 401. */
    readonly metadataUrl?: string;
    /** Issuer URLs of the authorization servers that issue tokens for this resource. */
    readonly authorizationServers?: readonly string[];
    readonly scopesSupported?: readonly string[];
    /** How a token may be sent; defaults to `['header']`. */
    readonly bearerMethodsSupported?: readonly ('header' | 'body' | 'query')[];
    readonly resourceName?: string;
    readonly resourceDocumentation?: string;
}

/** The RFC 9728 metadata document (field names as the RFC defines them). */
export interface ProtectedResourceMetadata {
    readonly resource: string;
    readonly authorization_servers?: string[];
    readonly scopes_supported?: string[];
    readonly bearer_methods_supported: string[];
    readonly resource_name?: string;
    readonly resource_documentation?: string;
}

export function protectedResourceMetadata(resource: ProtectedResource): ProtectedResourceMetadata {
    return {
        resource: resource.resource,
        ...(resource.authorizationServers ? { authorization_servers: [...resource.authorizationServers] } : {}),
        ...(resource.scopesSupported ? { scopes_supported: [...resource.scopesSupported] } : {}),
        bearer_methods_supported: [...(resource.bearerMethodsSupported ?? ['header'])],
        ...(resource.resourceName ? { resource_name: resource.resourceName } : {}),
        ...(resource.resourceDocumentation ? { resource_documentation: resource.resourceDocumentation } : {}),
    };
}
