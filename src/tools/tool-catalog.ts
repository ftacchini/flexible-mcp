import 'reflect-metadata';
import { FlexibleContainer, FlexibleFilter, Type } from 'flexible-core';
import { CONTROLLER_KEY, ControllerDefinition, EXTRACTOR_KEY, ROUTE_KEY, RouteDefinition, ExtractorDefinition } from 'flexible-decorators';
import Ajv2020, { ValidateFunction } from 'ajv/dist/2020';
import addFormats from 'ajv-formats';
import { McpTool } from '../filters/mcp-tool';
import { McpDynamicTools, dynamicToolsKey } from '../filters/mcp-dynamic-tools';
import { McpToolResolver } from './mcp-tool-resolver';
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
        return allowsCaller(this.callerFilterRecipes, this.callerFilters, context, container);
    }
}

/**
 * One `@Route(McpDynamicTools, { resolver })` route: its resolver and the caller filters that
 * decide whether a caller sees and may call its tools.
 */
export class McpDynamicToolsDefinition {
    private readonly callerFilters = new WeakMap<FlexibleContainer, McpCallerFilter[]>();
    private readonly resolvers = new WeakMap<FlexibleContainer, McpToolResolver>();

    constructor(
        /** Where it is declared (`Controller.method`), for logs. */
        public readonly where: string,
        private readonly resolverType: Type<McpToolResolver>,
        private readonly callerFilterRecipes: readonly CallerFilterRecipe[]
    ) {}

    /** The routing key events for this route carry. */
    public get key(): string {
        return dynamicToolsKey(this.resolverType);
    }

    public get resolverName(): string {
        return this.resolverType.name;
    }

    public async visibleTo(context: McpRequestContext, container: FlexibleContainer): Promise<boolean> {
        return allowsCaller(this.callerFilterRecipes, this.callerFilters, context, container);
    }

    /** The resolver, resolved once per container. */
    public resolver(container: FlexibleContainer): McpToolResolver {
        let resolver = this.resolvers.get(container);
        if (!resolver) {
            resolver = container.resolve<McpToolResolver>(this.resolverType as any);
            this.resolvers.set(container, resolver);
        }
        return resolver;
    }
}

/** Caller filters crafted once per container, then asked in order. */
async function allowsCaller(
    recipes: readonly CallerFilterRecipe[],
    cache: WeakMap<FlexibleContainer, McpCallerFilter[]>,
    context: McpRequestContext,
    container: FlexibleContainer
): Promise<boolean> {
    let filters = cache.get(container);
    if (!filters) {
        filters = recipes.map((recipe) =>
            Object.assign(container.resolve<McpCallerFilter>(recipe.type as any), recipe.configuration)
        );
        cache.set(container, filters);
    }
    for (const filter of filters) {
        if (!(await filter.allows(context))) return false;
    }
    return true;
}

/**
 * The tools of a set of controllers, read from their decorator metadata: `@Route(McpTool)` routes,
 * their caller filters, and their `@Param(McpArgument)` parameters with TypeScript's
 * `design:paramtypes`.
 */
export class McpToolCatalog {
    private readonly byName: ReadonlyMap<string, McpToolDefinition>;

    private constructor(
        private readonly tools: readonly McpToolDefinition[],
        /** The dynamic tools routes, in declaration order. */
        public readonly dynamic: readonly McpDynamicToolsDefinition[]
    ) {
        this.byName = new Map(tools.map((tool) => [tool.name, tool]));
    }

    public static fromControllers(controllers: readonly Type<object>[]): McpToolCatalog {
        const ajv = new Ajv2020({ allErrors: false, strict: true, logger: false });
        addFormats(ajv);
        const tools: McpToolDefinition[] = [];
        const dynamic: McpDynamicToolsDefinition[] = [];
        const resolvers = new Set<Function>();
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
                if (!routes || routes.length === 0) continue;
                const toolRoute = routes.find((route) => isFilterOf(route.filter, McpTool));
                const dynamicRoutes = routes.filter((route) => isFilterOf(route.filter, McpDynamicTools));
                const dynamicRoute = dynamicRoutes[0];
                if (!toolRoute && !dynamicRoute) {
                    // Without McpTool or McpDynamicTools, its filters would match every tool call
                    // and it would run next to the tool the call is for.
                    throw new McpToolDeclarationError(
                        `${controller.name}.${method}: a route of a tools controller needs McpTool or McpDynamicTools`
                    );
                }
                if (dynamicRoutes.length > 1) {
                    throw new McpToolDeclarationError(
                        `${controller.name}.${method}: one McpDynamicTools route per method (give each resolver its own method)`
                    );
                }
                if (toolRoute && dynamicRoute) {
                    throw new McpToolDeclarationError(
                        `${controller.name}.${method}: a route is either a tool (McpTool) or dynamic tools (McpDynamicTools), not both`
                    );
                }
                if (dynamicRoute) {
                    const definition = readDynamicTools(controller, prototype, method, routes, dynamicRoute, controllerFilters);
                    const resolver = (dynamicRoute.configuration as any).resolver as Function;
                    if (resolvers.has(resolver)) {
                        throw new McpToolDeclarationError(
                            `${definition.where}: the resolver ${resolver.name} is named by more than one McpDynamicTools route`
                        );
                    }
                    resolvers.add(resolver);
                    dynamic.push(definition);
                    continue;
                }
                if (!toolRoute) continue;
                const tool = readTool(ajv, controller, prototype, method, routes, toolRoute, controllerFilters);
                if (seen.has(tool.name)) {
                    throw new McpToolDeclarationError(`Tool "${tool.name}" is declared twice`);
                }
                seen.add(tool.name);
                tools.push(tool);
            }
        }
        return new McpToolCatalog(tools, dynamic);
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

/** A dynamic tools route: a resolver class, only caller filters that don't need arguments. */
function readDynamicTools(
    controller: Type<object>,
    prototype: object,
    method: string,
    routes: RouteDefinition<FlexibleFilter>[],
    dynamicRoute: RouteDefinition<FlexibleFilter>,
    controllerFilters: readonly CallerFilterRecipe[]
): McpDynamicToolsDefinition {
    const where = `${controller.name}.${method} (dynamic tools)`;
    const resolver = (dynamicRoute.configuration as Partial<McpDynamicTools> | undefined)?.resolver;
    if (typeof resolver !== 'function') {
        throw new McpToolDeclarationError(`${where}: McpDynamicTools needs a resolver class (an McpToolResolver)`);
    }
    const extractors: ExtractorDefinition<any>[] = Reflect.getMetadata(EXTRACTOR_KEY, prototype, method) ?? [];
    if (extractors.some((extractor) => isFilterOf(extractor.extractor, McpArgument))) {
        throw new McpToolDeclarationError(
            `${where}: dynamic tools have no declared arguments; read them with @Param(McpArguments)`
        );
    }
    const recipes = routeCallerFilters(where, routes, dynamicRoute, controllerFilters);
    return new McpDynamicToolsDefinition(`${controller.name}.${method}`, resolver as Type<McpToolResolver>, recipes);
}

/** The caller filters of a route (the controller's first), with McpScope options checked. */
function routeCallerFilters(
    where: string,
    routes: RouteDefinition<FlexibleFilter>[],
    mainRoute: RouteDefinition<FlexibleFilter>,
    controllerFilters: readonly CallerFilterRecipe[]
): CallerFilterRecipe[] {
    const recipes: CallerFilterRecipe[] = [
        ...controllerFilters,
        ...routes
            .filter((route) => route !== mainRoute && isFilterOf(route.filter, McpCallerFilter))
            .map((route) => ({
                type: route.filter as unknown as Type<McpCallerFilter>,
                configuration: { ...(route.configuration ?? {}) } as Record<string, unknown>,
            })),
    ];
    for (const recipe of recipes) {
        if (isFilterOf(recipe.type as any, McpScope)) {
            const scope = recipe.configuration.scope;
            const scopes = typeof scope === 'string' ? [scope] : Array.isArray(scope) ? scope : [];
            if (scopes.length === 0 || scopes.some((s) => typeof s !== 'string' || s === '')) {
                throw new McpToolDeclarationError(`${where}: McpScope needs a scope (a string or a list of strings)`);
            }
        }
    }
    return recipes;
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

    const callerFilterRecipes = routeCallerFilters(where, routes, toolRoute, controllerFilters);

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
