import { injectable } from 'tsyringe';
import { McpExtractor } from './mcp-extractor';
import { McpToolEvent } from '../mcp-tool-event';

const NEVER = new AbortController().signal;

/**
 * The call's `AbortSignal`: aborted when the client goes away (the HTTP connection closes) before
 * the tool answers. Pass it to outgoing requests so their work stops with the call. A call with
 * no signal gets one that never aborts.
 */
@injectable()
export class McpCancellation extends McpExtractor {
    protected extractFromToolEvent(event: McpToolEvent): unknown {
        return event.cancellationToken ?? NEVER;
    }
}
