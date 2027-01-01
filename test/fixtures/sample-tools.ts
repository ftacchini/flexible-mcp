import { AfterExecution, Controller, Param, Route } from 'flexible-decorators';
import { inject, injectable } from 'tsyringe';
import {
    McpCallerFilter,
    McpRequestContext,
    McpArgument,
    McpArguments,
    McpCaller,
    McpCancellation,
    McpDynamicTools,
    McpDynamicToolDescription,
    McpToolResolver,
    McpScope,
    McpTool,
    McpToolName,
    McpToolResult,
    ToolEffect,
} from '../../src';

/** A value object argument: its own schema, built with `from`. */
export class ProjectId {
    public static readonly mcpSchema = { type: 'string', format: 'uuid' };

    private constructor(private readonly value: string) {}

    public static from(raw: unknown): ProjectId {
        if (typeof raw !== 'string' || raw.startsWith('00000000')) {
            throw new Error(`not a project id: ${String(raw)}`);
        }
        return new ProjectId(raw);
    }

    public getValue(): string {
        return this.value;
    }
}

export interface TestCaller {
    readonly userId: string;
}

@Controller({ singleton: true })
export class ProjectTools {
    @Route(McpTool, { name: 'get_project', description: 'Reads a project.', effect: ToolEffect.READ_ONLY })
    @Route(McpScope, { scope: 'read' })
    async getProject(
        @Param(McpCaller) caller: TestCaller,
        @Param(McpArgument, { description: 'The project to read' }) projectId: ProjectId,
        @Param(McpArgument, { optional: true }) verbose: boolean
    ): Promise<McpToolResult> {
        return McpToolResult.json({
            projectId: projectId.getValue(),
            isValueObject: projectId instanceof ProjectId,
            verbose: verbose ?? null,
            caller: caller?.userId ?? null,
        });
    }

    @Route(McpTool, { name: 'rename_project', description: 'Renames a project.', effect: ToolEffect.ADDITIVE, idempotent: true })
    @Route(McpScope, { scope: 'write' })
    async renameProject(
        @Param(McpArgument) projectId: ProjectId,
        @Param(McpArgument, { schema: { type: 'string', minLength: 1, maxLength: 64 } }) name: string
    ): Promise<McpToolResult> {
        return McpToolResult.text(`Renamed ${projectId.getValue()} to ${name}`);
    }

    @Route(McpTool, { name: 'delete_project', description: 'Deletes a project.', effect: ToolEffect.DESTRUCTIVE })
    @Route(McpScope, { scope: ['write', 'admin'] })
    async deleteProject(@Param(McpArgument) projectId: ProjectId): Promise<McpToolResult> {
        return McpToolResult.text(`Deleted ${projectId.getValue()}`);
    }
}

/** A caller filter that fails for the caller "boom" (its message must never reach a client). */
@injectable()
export class FragileFilter extends McpCallerFilter {
    allows(context: McpRequestContext): boolean {
        if ((context.caller as TestCaller | undefined)?.userId === 'boom') {
            throw new Error('db password=hunter2');
        }
        return true;
    }
}

/** An after-middleware that answers nothing: the tool's own result must survive it. */
@injectable()
export class AuditMiddleware {
    public static calls = 0;

    async record(): Promise<void> {
        AuditMiddleware.calls++;
    }
}

@Controller({ singleton: true })
export class UtilityTools {
    @Route(McpTool, { description: 'Adds two numbers.', effect: ToolEffect.READ_ONLY })
    @AfterExecution(AuditMiddleware, 'record', { singleton: true })
    async add(@Param(McpArgument) a: number, @Param(McpArgument) b: number): Promise<McpToolResult> {
        return McpToolResult.text(String(a + b));
    }

    @Route(McpTool, {
        name: 'echo_raw',
        description: 'Answers its raw arguments and its own name.',
        inputSchema: { type: 'object', properties: { anything: {} } },
    })
    async echoRaw(@Param(McpArguments) args: Record<string, unknown>, @Param(McpToolName) name: string): Promise<McpToolResult> {
        return McpToolResult.json({ name, args });
    }

    @Route(McpTool, { name: 'fragile', description: 'Listed unless its filter fails.' })
    @Route(FragileFilter)
    async fragile(): Promise<McpToolResult> {
        return McpToolResult.text('fine');
    }

    @Route(McpTool, { name: 'plain_value', description: 'Answers a plain value, which is not a result.' })
    async plainValue(): Promise<any> {
        return 42;
    }

    @Route(McpTool, { name: 'explode', description: 'Always fails.' })
    async explode(): Promise<McpToolResult> {
        throw new Error('secret internal detail');
    }
}

/**
 * Dynamic tools (0.2.0): tools known per request. `ConnectedTools` lists a few "remote" tools
 * (plus entries that must be dropped) and offers names without any remote call.
 */
@injectable()
export class ConnectedTools implements McpToolResolver {
    public static listCalls = 0;
    public static offerCalls = 0;

    async list(context: McpRequestContext): Promise<McpDynamicToolDescription[]> {
        ConnectedTools.listCalls++;
        if ((context.caller as TestCaller | undefined)?.userId === 'lonely') return [];
        return [
            {
                name: 'remote__echo',
                description: 'Echoes its arguments (a third-party schema: draft-07 and a vendor keyword).',
                inputSchema: {
                    $schema: 'http://json-schema.org/draft-07/schema#',
                    type: 'object',
                    properties: { text: { type: 'string' } },
                    'x-vendor-hint': true,
                },
                annotations: { readOnlyHint: true },
            },
            { name: 'remote__image', description: 'Answers an image.', inputSchema: { type: 'object' } },
            { name: 'remote__slow', description: 'Waits until cancelled.', inputSchema: { type: 'object' } },
            { name: 'get_project', description: 'Clashes with a declared tool.', inputSchema: { type: 'object' } },
            { name: 'remote__echo', description: 'A duplicate.', inputSchema: { type: 'object' } },
            { name: 'bad name!', description: 'Not a tool name.', inputSchema: { type: 'object' } },
            { name: 'remote__not_object', description: 'Schema is not an object schema.', inputSchema: { type: 'string' } },
            // A third-party entry the SDK client would choke on: dropped, the rest still listed.
            { name: 'remote__bad_output', description: 'Broken output schema.', inputSchema: { type: 'object' }, outputSchema: { type: 'array' } },
            // Passes the SDK's shape check, but its output schema doesn't compile (the SDK client would throw).
            {
                name: 'remote__bad_compile',
                description: 'Output schema with an unknown type.',
                inputSchema: { type: 'object' },
                outputSchema: { type: 'object', properties: { a: { type: 'nope' } } },
            },
            // Named like a declared tool a read-only caller can't see: dropped (it could never be called).
            { name: 'rename_project', description: 'Clashes with a hidden declared tool.', inputSchema: { type: 'object' } },
            // Tasks aren't supported: listed without `execution`.
            { name: 'remote__tasky', description: 'Asks for tasks.', inputSchema: { type: 'object' }, execution: { taskSupport: 'required' } },
        ];
    }

    offers(name: string): boolean {
        ConnectedTools.offerCalls++;
        return ['remote__echo', 'remote__image', 'remote__slow', 'remote__fail', 'remote__tasky', 'shared__tool'].includes(name);
    }
}

/** A second resolver: its own tool, and one name ConnectedTools also offers. */
@injectable()
export class PartnerTools implements McpToolResolver {
    async list(): Promise<McpDynamicToolDescription[]> {
        return [
            { name: 'partner__ping', description: 'Pong.', inputSchema: { type: 'object' } },
            { name: 'remote__image', description: 'Already listed by ConnectedTools.', inputSchema: { type: 'object' } },
        ];
    }

    offers(name: string): boolean {
        return name === 'partner__ping' || name === 'shared__tool';
    }
}

/** A resolver whose listing fails (its message must never reach a client). */
@injectable()
export class BrokenTools implements McpToolResolver {
    async list(): Promise<McpDynamicToolDescription[]> {
        throw new Error('token=secret');
    }

    offers(): boolean {
        return false;
    }
}

@Controller({ singleton: true })
export class ConnectedToolsController {
    public static calls: string[] = [];
    public static slowAborted = false;

    @Route(McpDynamicTools, { resolver: ConnectedTools })
    @Route(McpScope, { scope: 'read' })
    @AfterExecution(AuditMiddleware, 'record', { singleton: true })
    async call(
        @Param(McpCaller) caller: TestCaller,
        @Param(McpToolName) name: string,
        @Param(McpArguments) args: Record<string, unknown>,
        @Param(McpCancellation) signal: AbortSignal
    ): Promise<McpToolResult> {
        ConnectedToolsController.calls.push(name);
        switch (name) {
            case 'remote__image':
                return McpToolResult.of({
                    content: [{ type: 'image', data: 'aGk=', mimeType: 'image/png' }],
                    structuredContent: { width: 1 },
                    _meta: { source: 'remote' },
                });
            case 'remote__slow':
                await new Promise<void>((resolve) => {
                    const timer = setTimeout(resolve, 10000);
                    signal.addEventListener('abort', () => {
                        ConnectedToolsController.slowAborted = true;
                        clearTimeout(timer);
                        resolve();
                    });
                });
                return McpToolResult.text('finished');
            case 'remote__fail':
                throw new Error('remote said: password=hunter2');
            default:
                return McpToolResult.json({ name, args, caller: caller?.userId ?? null });
        }
    }
}

@Controller({ singleton: true })
export class PartnerToolsController {
    public static calls: string[] = [];

    @Route(McpDynamicTools, { resolver: PartnerTools })
    async call(@Param(McpToolName) name: string): Promise<McpToolResult> {
        PartnerToolsController.calls.push(name);
        return McpToolResult.text(`pong from ${name}`);
    }
}

@Controller({ singleton: true })
export class BrokenToolsController {
    @Route(McpDynamicTools, { resolver: BrokenTools })
    async call(): Promise<McpToolResult> {
        return McpToolResult.text('never');
    }
}

/** A resolver whose `offers` fails: a call can't be routed, so it answers a tool error. */
@injectable()
export class ThrowingOffers implements McpToolResolver {
    async list(): Promise<McpDynamicToolDescription[]> {
        return [];
    }

    offers(): boolean {
        throw new Error('offers exploded: key=secret');
    }
}

@Controller({ singleton: true })
export class ThrowingOffersController {
    public static calls = 0;

    @Route(McpDynamicTools, { resolver: ThrowingOffers })
    async call(): Promise<McpToolResult> {
        ThrowingOffersController.calls++;
        return McpToolResult.text('never');
    }
}

/** A resolver that needs a registration nobody made: `run()` must fail. */
@injectable()
export class UnbuildableTools implements McpToolResolver {
    constructor(@inject('NotRegistered') private readonly missing: unknown) {}

    async list(): Promise<McpDynamicToolDescription[]> {
        return [];
    }

    offers(): boolean {
        return !!this.missing;
    }
}

@Controller({ singleton: true })
export class UnbuildableToolsController {
    @Route(McpDynamicTools, { resolver: UnbuildableTools })
    async call(): Promise<McpToolResult> {
        return McpToolResult.text('never');
    }
}
