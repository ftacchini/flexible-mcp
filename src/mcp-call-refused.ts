/** Why a `tools/call` was refused before the tool ran (answered as a JSON-RPC error). */
export class McpCallRefused extends Error {
    constructor(
        public readonly reason: 'unknown_tool' | 'invalid_arguments',
        message: string
    ) {
        super(message);
        this.name = 'McpCallRefused';
    }
}
