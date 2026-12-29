import type { NextFunction, Response } from 'express';

/**
 * 401 for an MCP request the app's security layer refused, with the `WWW-Authenticate` challenge
 * MCP clients use to discover how to authenticate (`resource_metadata`, RFC 9728).
 */
export class McpUnauthorizedResponse {
    constructor(
        public readonly error: string,
        public readonly metadataUrl?: string
    ) {}

    public get challenge(): string {
        return this.metadataUrl ? `Bearer resource_metadata="${this.metadataUrl}"` : 'Bearer';
    }

    public async writeToHttpResponse(response: Response, next: NextFunction): Promise<void> {
        response.status(401).set('WWW-Authenticate', this.challenge).json({ error: this.error });
        next();
    }
}
