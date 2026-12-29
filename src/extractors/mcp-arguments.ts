import { injectable } from 'tsyringe';
import { McpExtractor } from './mcp-extractor';
import { McpToolEvent } from '../mcp-tool-event';

/** All arguments as the client sent them (validated against the input schema, not converted). */
@injectable()
export class McpArguments extends McpExtractor {
    protected extractFromToolEvent(event: McpToolEvent): unknown {
        return event.data.rawArguments;
    }
}
