import { injectable } from 'tsyringe';
import { McpExtractor } from './mcp-extractor';
import { McpToolEvent } from '../mcp-tool-event';

/** The caller the app's security layer passed to `McpModule.handle` (its `context.caller`). */
@injectable()
export class McpCaller extends McpExtractor {
    protected extractFromToolEvent(event: McpToolEvent): unknown {
        return event.data.context.caller;
    }
}
