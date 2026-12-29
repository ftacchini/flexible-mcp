import { injectable } from 'tsyringe';
import { McpExtractor } from './mcp-extractor';
import { McpToolEvent } from '../mcp-tool-event';
import { JsonSchema } from '../tools/json-schema';

/**
 * One argument of the tool: the parameter's value in `tools/call`, already validated and
 * converted. It also contributes the parameter to the tool's input schema:
 *
 * - `name`: the argument's name; defaults to the parameter's name.
 * - type: inferred from the parameter's TypeScript type (`string`, `number`, `boolean`), or from a
 *   value object class with a static `mcpSchema` and `from(raw)` (the method receives the value
 *   object). Anything else needs `schema`.
 * - `optional`: the argument may be left out (the method receives `undefined`).
 * - `description`: shown to the model in the input schema.
 * - `schema`: a JSON Schema that replaces the inferred one (a value object's `from` still applies).
 */
@injectable()
export class McpArgument extends McpExtractor {
    public name?: string;
    public description?: string;
    public optional?: boolean;
    public schema?: JsonSchema;

    public get argumentName(): string {
        return this.name ?? this.contextName ?? '';
    }

    protected extractFromToolEvent(event: McpToolEvent): unknown {
        return event.data.arguments[this.argumentName];
    }
}
