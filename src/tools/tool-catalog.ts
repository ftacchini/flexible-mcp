import 'reflect-metadata';
import { FlexibleContainer, FlexibleFilter, Type } from 'flexible-core';
import { CONTROLLER_KEY, ControllerDefinition, EXTRACTOR_KEY, ROUTE_KEY, RouteDefinition, ExtractorDefinition } from 'flexible-decorators';
import Ajv2020, { ValidateFunction } from 'ajv/dist/2020';
import addFormats from 'ajv-formats';
import { McpTool } from '../filters/mcp-tool';
import { McpCallerFilter } from '../filters/mcp-caller-filter';
import { McpScope } from '../filters/mcp-scope';
import { McpArgument } from '../extractors/mcp-argument';
import { McpRequestContext } from '../mcp-request-context';
import { ToolAnnotations, toolAnnotations } from '../tool-effect';
import { isMcpArgumentType, JsonSchema } from './json-schema';

/** Thrown when a call's arguments don't fit the tool: answered as a tool error (`isError`). */
export class McpInvalidArgumentsError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'McpInvalidArgumentsError';
    }
}

/** Thrown at build time when a controller declares a tool flexible-mcp can't describe. */
export class McpToolDeclarationError extends Error {
    constructor(message: string) {
        super(message);
        this.name = 'McpToolDeclarationError';
    }
}

/** What a tool looks like in `tools/list`. */
export interface McpToolDescription {
    readonly name: string;
    readonly description: string;
    readonly inputSchema: JsonSchema;
    readonly annotations?: ToolAnnotations;
    readonly title?: string;
}

interface ArgumentDefinition {
    readonly name: string;
    readonly optional: boolean;
    readonly convert: (raw: unknown) => unknown;
}

interface CallerFilterRecipe {
    readonly type: Type<McpCallerFilter>;
    readonly configuration: Record<string, unknown>;
}

/**
 * One declared tool: its description for `tools/list`, how to validate and convert its arguments,
 * and the caller filters that decide whether a caller sees it.
 */
export class McpToolDefinition {
    /** Caller filters crafted once per container (filters may have injected dependencies). */
    private readonly callerFilters = new WeakMap<FlexibleContainer, McpCallerFilter[]>();

    constructor(
        public readonly description: McpToolDescription,
        private readonly args: readonly ArgumentDefinition[],
        private readonly validate: ValidateFunction,
        private readonly callerFilterRecipes: readonly CallerFilterRecipe[]
    ) {}

    public get name(): string {
        return this.description.name;
    }

    /** Validates the raw arguments against the input schema, then converts them (value objects). */
    public parseArguments(raw: unknown): Record<string, unknown> {
        const args = raw ?? {};
        if (!this.validate(args)) {
            const first = this.validate.errors?.[0];
            const where = first?.instancePath ? `${first.instancePath.slice(1)} ` : '';
            throw new McpInvalidArgumentsError(`Invalid arguments for ${this.name}: ${where}${first?.message ?? 'invalid'}`);
        }
        const values = args as Record<string, unknown>;
        const converted: Record<string, unknown> = {};
        for (const arg of this.args) {
            const value = values[arg.name];
            if (value === undefined) continue;
            try {
                converted[arg.name] = arg.convert(value);
            } catch {
                throw new McpInvalidArgumentsError(`Invalid arguments for ${this.name}: ${arg.name} is not valid`);
            }
        }
        return converted;
    }

    /** Whether every caller filter of the tool allows this caller (same rule as on calls). */
    public async visibleTo(context: McpRequestContext, container: FlexibleContainer): Promise<boolean> {
        let filters = this.callerFilters.get(container);
        if (!filters) {
            filters = this.callerFilterRecipes.map((recipe) =>
                Object.assign(container.resolve<McpCallerFilter>(recipe.type as any), recipe.configuration)
            );
            this.callerFilters.set(container, filters);
        }
        for (const filter of filters) {
            if (!(await filter.allows(context))) return false;
        }
        return true;
    }
}

/**
 * The tools of a set of controllers, read from their decorator metadata: `@Route(McpTool)` routes,
 * their caller filters, and their `@Param(McpArgument)` parameters with TypeScript's
 * `design:paramtypes`.
 */
export class McpToolCatalog {
    private readonly byName: ReadonlyMap<string, McpToolDefinition>;

    private constructor(private readonly tools: readonly McpToolDefinition[]) {
        this.byName = new Map(tools.map((tool) => [tool.name, tool]));
    }

    public static fromControllers(controllers: readonly Type<object>[]): McpToolCatalog {
        const ajv = new Ajv2020({ allErrors: false, strict: true, logger: false });
        addFormats(ajv);
        const tools: McpToolDefinition[] = [];
        const seen = new Set<string>();
        for (const controller of controllers) {
            // Same rule as flexible-decorators: only @Controller classes have routes.
            const definitions: ControllerDefinition<FlexibleFilter | undefined>[] | undefined =
                Reflect.getMetadata(CONTROLLER_KEY, controller);
            if (!definitions || definitions.length === 0) continue;
            const controllerFilters = controllerCallerFilters(controller, definitions);
            const prototype = controller.prototype;
            for (const method of Object.getOwnPropertyNames(prototype)) {
                const routes: RouteDefinition<FlexibleFilter>[] | undefined = Reflect.getMetadata(ROUTE_KEY, prototype, method);
                const toolRoute = routes?.find((route) => isFilterOf(route.filter, McpTool));
                if (!routes || !toolRoute) continue;
                const tool = readTool(ajv, controller, prototype, method, routes, toolRoute, controllerFilters);
                if (seen.has(tool.name)) {
                    throw new McpToolDeclarationError(`Tool "${tool.name}" is declared twice`);
                }
                seen.add(tool.name);
                tools.push(tool);
            }
        }
        return new McpToolCatalog(tools);
    }

    public get(name: string): McpToolDefinition | undefined {
        return this.byName.get(name);
    }

    public all(): readonly McpToolDefinition[] {
        return this.tools;
    }

    /** The tools this caller sees, in declaration order. */
    public async visibleTo(context: McpRequestContext, container: FlexibleContainer): Promise<McpToolDescription[]> {
        const visible: McpToolDescription[] = [];
        for (const tool of this.tools) {
            if (await tool.visibleTo(context, container)) visible.push(tool.description);
        }
        return visible;
    }
}

/**
 * The class-level filter of a tools controller, which flexible-decorators puts first in every
 * route's filter stack. Tools need one consistent rule for listing and calling, so a tools
 * controller has exactly one @Controller, and its filter (if any) is a caller filter.
 */
function controllerCallerFilters(
    controller: Type<object>,
    definitions: ControllerDefinition<FlexibleFilter | undefined>[]
): CallerFilterRecipe[] {
    if (definitions.length > 1) {
        throw new McpToolDeclarationError(`${controller.name}: a tools controller has one @Controller decorator`);
    }
    const [definition] = definitions;
    if (!definition.filter) return [];
    if (!isFilterOf(definition.filter as Type<FlexibleFilter>, McpCallerFilter)) {
        throw new McpToolDeclarationError(
            `${controller.name}: the @Controller filter of a tools controller must be a caller filter (McpCallerFilter)`
        );
    }
    return [
        {
            type: definition.filter as unknown as Type<McpCallerFilter>,
            configuration: { ...(definition.configuration ?? {}) } as Record<string, unknown>,
        },
    ];
}

function isFilterOf(filter: Type<FlexibleFilter> | undefined, base: Function): boolean {
    return typeof filter === 'function' && (filter === base || filter.prototype instanceof base);
}

function readTool(
    ajv: Ajv2020,
    controller: Type<object>,
    prototype: object,
    method: string,
    routes: RouteDefinition<FlexibleFilter>[],
    toolRoute: RouteDefinition<FlexibleFilter>,
    controllerFilters: readonly CallerFilterRecipe[]
): McpToolDefinition {
    const options = (toolRoute.configuration ?? {}) as Partial<McpTool> & { inputSchema?: JsonSchema };
    const name = options.name ?? method;
    const where = `${controller.name}.${method} (tool "${name}")`;
    if (!/^[A-Za-z0-9_.-]{1,128}$/.test(name)) {
        throw new McpToolDeclarationError(`${where}: a tool name is 1 to 128 letters, digits, "_", "-" or "."`);
    }
    if (typeof options.description !== 'string' || options.description.trim() === '') {
        throw new McpToolDeclarationError(`${where}: a tool needs a description`);
    }

    const callerFilterRecipes: CallerFilterRecipe[] = [
        ...controllerFilters,
        ...routes
            .filter((route) => route !== toolRoute && isFilterOf(route.filter, McpCallerFilter))
            .map((route) => ({
                type: route.filter as unknown as Type<McpCallerFilter>,
                configuration: { ...(route.configuration ?? {}) } as Record<string, unknown>,
            })),
    ];
    for (const recipe of callerFilterRecipes) {
        if (isFilterOf(recipe.type as any, McpScope)) {
            const scope = recipe.configuration.scope;
            const scopes = typeof scope === 'string' ? [scope] : Array.isArray(scope) ? scope : [];
            if (scopes.length === 0 || scopes.some((s) => typeof s !== 'string' || s === '')) {
                throw new McpToolDeclarationError(`${where}: McpScope needs a scope (a string or a list of strings)`);
            }
        }
    }

    const extractors: ExtractorDefinition<any>[] = Reflect.getMetadata(EXTRACTOR_KEY, prototype, method) ?? [];
    // flexible-decorators reads parameter names from the method's source; default values and
    // destructuring can shift them, so such methods must name every argument.
    const namesAreReliable = !hasComplexParameters((prototype as any)[method]);
    const paramTypes: unknown[] = Reflect.getMetadata('design:paramtypes', prototype, method) ?? [];
    const properties: Record<string, JsonSchema> = {};
    const required: string[] = [];
    const args: ArgumentDefinition[] = [];
    for (const extractor of [...extractors].sort((a, b) => a.index - b.index)) {
        if (!isFilterOf(extractor.extractor, McpArgument)) continue;
        const config = (extractor.configuration ?? {}) as Partial<McpArgument>;
        const argName = config.name ?? config.contextName;
        // An inferred name comes from parsing the method's source (flexible-decorators); a default
        // value or destructuring can make it wrong, so it must look like a plain identifier.
        const valid = config.name !== undefined ? ARGUMENT_NAME : INFERRED_ARGUMENT_NAME;
        if (config.name === undefined && !namesAreReliable) {
            throw new McpToolDeclarationError(
                `${where}: parameter ${extractor.index} needs a name option (the method has default values or destructuring)`
            );
        }
        if (!argName || !valid.test(argName)) {
            throw new McpToolDeclarationError(
                `${where}: parameter ${extractor.index} needs a valid argument name` +
                    (argName ? ` (got "${argName}"; give it a name option)` : ' (give it a name option)')
            );
        }
        if (properties[argName]) {
            throw new McpToolDeclarationError(`${where}: argument "${argName}" is declared twice`);
        }
        const type = paramTypes[extractor.index];
        const schema = argumentSchema(where, argName, type, config.schema);
        properties[argName] = config.description ? { ...schema, description: config.description } : schema;
        if (!config.optional) required.push(argName);
        args.push({
            name: argName,
            optional: config.optional === true,
            convert: isMcpArgumentType(type) ? (raw) => type.from(raw) : (raw) => raw,
        });
    }

    let inputSchema: JsonSchema;
    if (options.inputSchema) {
        if (args.length > 0) {
            throw new McpToolDeclarationError(`${where}: give either inputSchema or @Param(McpArgument) parameters, not both`);
        }
        inputSchema = options.inputSchema;
    } else {
        inputSchema = {
            type: 'object',
            properties,
            ...(required.length > 0 ? { required } : {}),
            additionalProperties: false,
        };
    }
    if (inputSchema.type !== 'object') {
        throw new McpToolDeclarationError(`${where}: an input schema is an object schema`);
    }

    let validate: ValidateFunction;
    try {
        validate = ajv.compile(inputSchema);
    } catch (error: any) {
        throw new McpToolDeclarationError(`${where}: invalid input schema: ${error?.message ?? error}`);
    }

    const annotations = toolAnnotations({
        effect: options.effect,
        idempotent: options.idempotent,
        openWorld: options.openWorld,
        title: options.title,
    });
    const description: McpToolDescription = {
        name,
        description: options.description,
        inputSchema,
        ...(options.title ? { title: options.title } : {}),
        ...(annotations ? { annotations } : {}),
    };
    return new McpToolDefinition(description, args, validate, callerFilterRecipes);
}

/** Whether the parameter list (top level of the first parentheses) holds defaults or patterns. */
function hasComplexParameters(fn: unknown): boolean {
    if (typeof fn !== 'function') return true;
    const source = Function.prototype.toString.call(fn);
    const start = source.indexOf('(');
    if (start < 0) return true;
    let depth = 0;
    for (let i = start; i < source.length; i++) {
        const c = source[i];
        if (c === '(') {
            depth++;
            if (depth > 1) return true;
        } else if (c === ')') {
            depth--;
            if (depth === 0) return false;
        } else if (depth === 1 && (c === '=' || c === '{' || c === '[' || c === '`' || c === '"' || c === "'")) {
            return true;
        }
    }
    return true;
}

const ARGUMENT_NAME = /^[A-Za-z0-9_.-]{1,64}$/;
const INFERRED_ARGUMENT_NAME = /^[A-Za-z_$][A-Za-z0-9_$]{0,63}$/;

function argumentSchema(where: string, name: string, type: unknown, explicit: JsonSchema | undefined): JsonSchema {
    if (explicit) return { ...explicit };
    if (type === String) return { type: 'string' };
    if (type === Number) return { type: 'number' };
    if (type === Boolean) return { type: 'boolean' };
    if (isMcpArgumentType(type)) return { ...type.mcpSchema };
    const typeName = typeof type === 'function' ? type.name : String(type);
    throw new McpToolDeclarationError(
        `${where}: cannot infer a schema for argument "${name}" from type ${typeName}; ` +
            'give it a schema, or use a value object with a static mcpSchema and from(raw)'
    );
}
