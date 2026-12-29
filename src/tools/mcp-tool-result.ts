/** One content block of a tool result (text only for now). */
export interface McpTextContent {
    readonly type: 'text';
    readonly text: string;
}

/**
 * What a tool answers. `error` is a tool-level failure the model can read and react to
 * (`isError: true`), not a protocol error.
 */
export class McpToolResult {
    private constructor(
        public readonly content: readonly McpTextContent[],
        public readonly isError: boolean,
        public readonly structuredContent?: Readonly<Record<string, unknown>>
    ) {}

    public static text(text: string): McpToolResult {
        return new McpToolResult([{ type: 'text', text }], false);
    }

    /** JSON as text; a plain object is also sent as `structuredContent`. */
    public static json(value: unknown): McpToolResult {
        const text = JSON.stringify(value ?? null);
        const structured = isPlainObject(value) ? (value as Record<string, unknown>) : undefined;
        return new McpToolResult([{ type: 'text', text }], false, structured);
    }

    public static error(message: string): McpToolResult {
        return new McpToolResult([{ type: 'text', text: message }], true);
    }

    /** The MCP `CallToolResult` shape. */
    public toCallToolResult(): { content: McpTextContent[]; isError?: boolean; structuredContent?: Record<string, unknown> } {
        return {
            content: [...this.content],
            ...(this.isError ? { isError: true } : {}),
            ...(this.structuredContent ? { structuredContent: { ...this.structuredContent } } : {}),
        };
    }
}

function isPlainObject(value: unknown): boolean {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
}
