/** A text content block of a tool result. */
export interface McpTextContent {
    readonly type: 'text';
    readonly text: string;
}

/**
 * Any content block of a tool result (text, image, audio, resource link, embedded resource, ...),
 * as MCP defines them. flexible-mcp builds text blocks itself; other blocks come from
 * `McpToolResult.of`.
 */
export interface McpContentBlock {
    readonly type: string;
    readonly [field: string]: unknown;
}

/** A `CallToolResult` as another MCP server answered it, for `McpToolResult.of`. */
export interface McpCallToolResult {
    readonly content: readonly McpContentBlock[];
    readonly isError?: boolean;
    readonly structuredContent?: Readonly<Record<string, unknown>>;
    readonly _meta?: Readonly<Record<string, unknown>>;
}

/** Thrown by `McpToolResult.of` for something that isn't a `CallToolResult`. */
export class McpInvalidToolResultError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'McpInvalidToolResultError';
    }
}

/**
 * What a tool answers. `error` is a tool-level failure the model can read and react to
 * (`isError: true`), not a protocol error.
 */
export class McpToolResult {
    private constructor(
        public readonly content: readonly McpContentBlock[],
        public readonly isError: boolean,
        public readonly structuredContent?: Readonly<Record<string, unknown>>,
        public readonly meta?: Readonly<Record<string, unknown>>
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

    /**
     * A result passed through as another MCP server answered it: its content blocks (of any
     * type), `isError`, `structuredContent` and `_meta` are kept as they are. Only the outer
     * shape is checked (content is a list of objects with a string `type`; the rest are plain
     * objects or a boolean); throws `McpInvalidToolResultError` otherwise.
     */
    public static of(result: McpCallToolResult): McpToolResult {
        if (!isPlainObject(result)) {
            throw new McpInvalidToolResultError('A tool result is an object');
        }
        const { content, isError, structuredContent, _meta } = result as McpCallToolResult;
        if (!Array.isArray(content) || content.some((block) => !isPlainObject(block) || typeof block.type !== 'string')) {
            throw new McpInvalidToolResultError('A tool result has a content list of blocks with a type');
        }
        if (isError !== undefined && typeof isError !== 'boolean') {
            throw new McpInvalidToolResultError('A tool result isError is a boolean');
        }
        for (const [field, value] of [['structuredContent', structuredContent], ['_meta', _meta]] as const) {
            if (value !== undefined && !isPlainObject(value)) {
                throw new McpInvalidToolResultError(`A tool result ${field} is an object`);
            }
        }
        return new McpToolResult(
            content.map((block) => ({ ...block })),
            isError === true,
            structuredContent ? { ...structuredContent } : undefined,
            _meta ? { ..._meta } : undefined
        );
    }

    /** The MCP `CallToolResult` shape. */
    public toCallToolResult(): {
        content: McpContentBlock[];
        isError?: boolean;
        structuredContent?: Record<string, unknown>;
        _meta?: Record<string, unknown>;
    } {
        return {
            content: this.content.map((block) => ({ ...block })),
            ...(this.isError ? { isError: true } : {}),
            ...(this.structuredContent ? { structuredContent: { ...this.structuredContent } } : {}),
            ...(this.meta ? { _meta: { ...this.meta } } : {}),
        };
    }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
}
