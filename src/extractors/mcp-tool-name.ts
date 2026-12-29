import { injectable } from 'tsyringe';
import { McpExtractor } from './mcp-extractor';
import { McpToolEvent } from '../mcp-tool-event';

/** The name of the tool being called. */
@injectable()
export class McpToolName extends McpExtractor {
    protected extractFromToolEvent(event: McpToolEvent): unknown {
        return event.data.toolName;
    }
}
