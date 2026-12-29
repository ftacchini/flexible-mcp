import type { NextFunction, Response } from 'express';

/**
 * 405 for anything but POST: the server is stateless and answers in JSON, so it has no
 * server-sent event stream to open (GET) and no session to end (DELETE). MCP clients treat 405
 * as "not offered" and carry on.
 */
export class McpMethodNotAllowedResponse {
    public async writeToHttpResponse(response: Response, next: NextFunction): Promise<void> {
        response
            .status(405)
            .set('Allow', 'POST')
            .json({ jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed' }, id: null });
        next();
    }
}
