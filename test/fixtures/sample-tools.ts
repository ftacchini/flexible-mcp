import { AfterExecution, Controller, Param, Route } from 'flexible-decorators';
import { injectable } from 'tsyringe';
import {
    McpCallerFilter,
    McpRequestContext,
    McpArgument,
    McpArguments,
    McpCaller,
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
