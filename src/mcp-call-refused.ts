/**
 * Why a `tools/call` was refused before any tool ran: answered as a JSON-RPC invalid-params error.
 * A tool the caller may not use is refused exactly like a tool that doesn't exist.
 */
export class McpCallRefused extends Error {
    constructor(
        public readonly reason: 'unknown_tool',
        message: string
    ) {
        super(message);
        this.name = 'McpCallRefused';
    }
}
