/** A JSON Schema object (draft 2020-12 subset as MCP uses it for tool input schemas). */
export type JsonSchema = { [keyword: string]: unknown };

/**
 * A value object usable as a tool argument type: the class carries its own JSON Schema and builds
 * an instance from the raw (already schema-valid) value. `from` may still throw to refuse a value
 * the schema can't express; the call then fails as invalid params.
 *
 * ```ts
 * class ProjectId {
 *   static readonly mcpSchema = { type: 'string', format: 'uuid' };
 *   static from(raw: unknown): ProjectId { ... }
 * }
 * ```
 */
export interface McpArgumentType<T = unknown> {
    readonly mcpSchema: JsonSchema;
    from(raw: unknown): T;
}

export function isMcpArgumentType(type: unknown): type is McpArgumentType {
    return (
        typeof type === 'function' &&
        typeof (type as any).mcpSchema === 'object' &&
        (type as any).mcpSchema !== null &&
        typeof (type as any).from === 'function'
    );
}
