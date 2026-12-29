/**
 * What a tool does, as MCP tool annotations describe it. A hint for clients (for example, to ask
 * for confirmation before a destructive call), never an authorization rule: who may call a tool is
 * `McpScope`'s job.
 */
export enum ToolEffect {
    /** Reads only: `readOnlyHint: true`. */
    READ_ONLY = 'read_only',
    /** Changes something without destroying anything: `readOnlyHint: false, destructiveHint: false`. */
    ADDITIVE = 'additive',
    /** May delete or overwrite: `readOnlyHint: false, destructiveHint: true`. */
    DESTRUCTIVE = 'destructive',
}

/** The MCP `annotations` object of a tool. */
export interface ToolAnnotations {
    title?: string;
    readOnlyHint?: boolean;
    destructiveHint?: boolean;
    idempotentHint?: boolean;
    openWorldHint?: boolean;
}

export function toolAnnotations(options: {
    effect?: ToolEffect;
    idempotent?: boolean;
    openWorld?: boolean;
    title?: string;
}): ToolAnnotations | undefined {
    const annotations: ToolAnnotations = {};
    if (options.title !== undefined) annotations.title = options.title;
    switch (options.effect) {
        case undefined:
            break;
        case ToolEffect.READ_ONLY:
            annotations.readOnlyHint = true;
            break;
        case ToolEffect.ADDITIVE:
            annotations.readOnlyHint = false;
            annotations.destructiveHint = false;
            break;
        case ToolEffect.DESTRUCTIVE:
            annotations.readOnlyHint = false;
            annotations.destructiveHint = true;
            break;
        default:
            throw new Error(`Unknown tool effect: ${String(options.effect)}`);
    }
    if (options.idempotent !== undefined) annotations.idempotentHint = options.idempotent;
    if (options.openWorld !== undefined) annotations.openWorldHint = options.openWorld;
    return Object.keys(annotations).length > 0 ? annotations : undefined;
}
