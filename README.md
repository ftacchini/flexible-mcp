# flexible-mcp

Model Context Protocol (MCP) tools servers for the [Flexible](https://github.com/ftacchini/flexible-core) framework.

Tools are ordinary Flexible controller methods. The protocol (JSON-RPC, `initialize`, `ping`, protocol versions, Streamable HTTP) is handled by the official [MCP TypeScript SDK](https://github.com/modelcontextprotocol/typescript-sdk); flexible-mcp gives it Flexible's shape: routes, filters, extractors, dependency injection and composed apps.

```sh
npm install flexible-mcp flexible-core flexible-decorators flexible-http tsyringe reflect-metadata
```

Node.js 20 or later.

## Composed apps

flexible-mcp never authenticates. Your app's outer layer (for example a flexible-http app with its security middleware) authenticates `/mcp` like any other route and hands the request over; flexible-mcp runs the protocol and dispatches each `tools/call` into a tools app built from your controllers.

```
HTTP app (yours: auth)  ──handle(event, context)──▶  McpModule (SDK)  ──McpToolEvent──▶  tools app (@Route(McpTool) controllers)
```

```ts
import 'reflect-metadata';
import { FlexibleApp, FlexibleContainer, FlexibleEvent, FullEvent } from 'flexible-core';
import { Controller, DecoratorsFrameworkModule, ExplicitControllerLoader, Param, Route } from 'flexible-decorators';
import { FromHeaders, HttpDelete, HttpGet, HttpModule, HttpPost, JsonResponse } from 'flexible-http';
import { inject } from 'tsyringe';
import { McpModule } from 'flexible-mcp';

@Controller({ singleton: true })
class McpEndpoint {
  constructor(@inject('Mcp') private readonly mcp: McpModule) {}

  @Route(HttpPost, { path: '/mcp' })
  async post(@Param(FullEvent) event: FlexibleEvent, @Param(FromHeaders, { name: 'authorization' }) auth: string) {
    return this.mcpRequest(event, auth);
  }

  // GET and DELETE go to the module too: it answers them 405.
  @Route(HttpGet, { path: '/mcp' })
  async get(@Param(FullEvent) event: FlexibleEvent, @Param(FromHeaders, { name: 'authorization' }) auth: string) {
    return this.mcpRequest(event, auth);
  }

  @Route(HttpDelete, { path: '/mcp' })
  async delete(@Param(FullEvent) event: FlexibleEvent, @Param(FromHeaders, { name: 'authorization' }) auth: string) {
    return this.mcpRequest(event, auth);
  }

  private async mcpRequest(event: FlexibleEvent, auth: string) {
    const user = await authenticate(auth);                 // your own authentication
    if (!user) return this.mcp.unauthorized();             // 401 + WWW-Authenticate (RFC 9728)
    return this.mcp.handle(event, { caller: user, grantedScopes: user.scopes });
  }

  @Route(HttpGet, { path: '/.well-known/oauth-protected-resource' })
  async metadata() {
    return new JsonResponse(this.mcp.protectedResourceMetadata(), 200);
  }
}

const container = new FlexibleContainer();
const mcp = McpModule.builder()
  .withServerInfo({ name: 'my-server', version: '1.0.0' })
  .withControllers([ProjectTools])
  .withContainer(container)                                // the tools app's container is a child of it
  .withProtectedResource({
    resource: 'https://api.example.com/mcp',
    metadataUrl: 'https://api.example.com/.well-known/oauth-protected-resource',
    authorizationServers: ['https://auth.example.com'],
    scopesSupported: ['read', 'write'],
  })
  .build();
container.registerValue('Mcp', mcp);

const http = FlexibleApp.builder()
  .withContainer(container)
  .addEventSource(HttpModule.builder().withPort(8080).build())
  .addFramework(DecoratorsFrameworkModule.builder().withControllerLoader(new ExplicitControllerLoader([McpEndpoint])).build())
  .createApp();

await mcp.run();
await http.run();
```

The transport is stateless Streamable HTTP with JSON answers: one SDK server serves each POST, there are no sessions and no server-sent events, so GET and DELETE answer 405 (`Allow: POST`), which MCP clients accept.

## Tools

```ts
import { Controller, Param, Route } from 'flexible-decorators';
import { McpArgument, McpCaller, McpScope, McpTool, McpToolResult, ToolEffect } from 'flexible-mcp';

@Controller({ singleton: true })
export class ProjectTools {
  @Route(McpTool, { name: 'get_project', description: 'Reads a project.', effect: ToolEffect.READ_ONLY })
  @Route(McpScope, { scope: 'read' })
  async getProject(
    @Param(McpCaller) caller: User,
    @Param(McpArgument, { description: 'The project to read' }) projectId: ProjectId,
    @Param(McpArgument, { optional: true }) verbose: boolean,
  ): Promise<McpToolResult> {
    return McpToolResult.json(await projects.read(caller, projectId, verbose));
  }
}
```

### `McpTool`

| Option | Meaning |
|---|---|
| `name` | The tool name clients call (1-128 of `A-Z a-z 0-9 _ - .`). Defaults to the method name. |
| `description` | Required: what the tool does, for the model choosing it. |
| `effect` | `ToolEffect.READ_ONLY`, `ADDITIVE` or `DESTRUCTIVE`: the MCP `readOnlyHint` / `destructiveHint` annotations. |
| `idempotent`, `openWorld`, `title` | The other MCP annotations. |
| `inputSchema` | The whole input schema, for tools that read `@Param(McpArguments)` instead of `McpArgument` parameters. |

The effect is a hint for clients (for example to confirm a destructive call). It is never an authorization rule.

### Input schema inferred from `@Param(McpArgument)`

| Parameter | Schema |
|---|---|
| name | `name` option, else the parameter's name (read from the method's source; a method with default values or destructuring must give every argument a `name`, or `build()` fails) |
| `string`, `number`, `boolean` | `{ type: 'string' }`, `{ type: 'number' }`, `{ type: 'boolean' }` (from TypeScript's `design:paramtypes`) |
| a value object | its static `mcpSchema`; the method receives `Type.from(raw)` |
| anything else (arrays, objects, unions, interfaces) | give it a `schema`, or use a value object |
| `optional: true` | not in `required`; the method receives `undefined` when left out |
| `description` | added to the property |

An inferred schema is closed (`additionalProperties: false`); an explicit `inputSchema` is used as given. Schemas are JSON Schema 2020-12 only (MCP's default; a schema declaring another `$schema` dialect fails at `build()`), compiled in ajv's strict mode, so unknown keywords and incomplete type constraints fail at `build()`. Arguments are validated before routing: a call that doesn't fit, or a value object whose `from` throws, answers a tool error naming the problem (`isError: true`, so the model can correct the call) and never reaches the method. TypeScript can't see `?` or `| undefined` in decorator metadata, so optional arguments must say `optional: true`. Requires `emitDecoratorMetadata`.

```ts
export class ProjectId {
  static readonly mcpSchema = { type: 'string', format: 'uuid' };
  static from(raw: unknown): ProjectId { /* validate and build */ }
}
```

Declaration mistakes fail at `build()`, not at the first call: no description, an invalid or duplicate tool name, an argument type with no schema, an argument name that can't be inferred, a schema that doesn't compile, `McpScope` without a scope, two `@Controller` decorators, or a controller filter that isn't a caller filter.

### Extractors and results

- `McpArgument`: one argument, validated and converted.
- `McpArguments`: all arguments as sent.
- `McpToolName`: the tool's name.
- `McpCaller`: the `caller` the outer layer passed to `handle`.
- `McpCancellation`: the call's `AbortSignal`, aborted when the HTTP connection of the call closes before the tool answers (the client went away, or closed its transport); pass it to outgoing requests. A call without one gets a signal that never aborts. A client that cancels with `notifications/cancelled` (for example the SDK Client's `signal` or request timeout) sends it on a separate request, which a stateless server can't relate to the call: that doesn't abort it.
- `McpToolResult.text(text)`, `McpToolResult.json(value)` (a plain object is also sent as `structuredContent`), `McpToolResult.error(message)` (`isError: true`, a tool failure the model can read).
- `McpToolResult.of({ content, isError?, structuredContent?, _meta? })`: a result another MCP server answered, passed through unchanged (images, resource links and any other content blocks). Only the outer shape is checked; anything else throws `McpInvalidToolResultError`.

A tool method returns an `McpToolResult`; middleware may run before and after it (the last `McpToolResult` in the pipeline's responses is the answer). A method that throws, or answers no `McpToolResult`, answers `The tool <name> failed`; the error is logged, never sent. Calling an unknown tool, or one the caller may not use, is a JSON-RPC invalid-params error (`Unknown tool: <name>`).

## Dynamic tools: known per request, not in code
Some servers offer tools they only learn per request, for example the operations of servers a user has connected. Declare one route for them, naming a resolver:
```ts
@injectable()
export class ConnectedTools implements McpToolResolver {
  /** tools/list: may be slow (it can ask other services). */
  async list(context: McpRequestContext): Promise<McpDynamicToolDescription[]> { /* ... */ }
  /** tools/call routing: must be cheap (no remote calls); runs for every undeclared name. */
  offers(name: string, context: McpRequestContext): boolean { /* ... */ }
}

@Controller({ singleton: true })
export class ConnectedToolsController {
  @Route(McpDynamicTools, { resolver: ConnectedTools })
  @Route(McpScope, { scope: 'read' })
  async call(
    @Param(McpCaller) caller: User,
    @Param(McpToolName) name: string,
    @Param(McpArguments) args: Record<string, unknown>,
    @Param(McpCancellation) signal: AbortSignal,
  ): Promise<McpToolResult> {
    return McpToolResult.of(await connected.call(caller, name, args, signal));
  }
}
```
- **Listing:** `tools/list` answers the declared tools, then each resolver's `list(context, signal)` in declaration order, when the route's caller filters allow the caller. Input schemas are never compiled. Each entry is checked with the MCP SDK's tool schema, and its `outputSchema` compiled the way the SDK client compiles it, so one bad entry (a broken `outputSchema` or `annotations`) can't make the whole listing unreadable. Top-level fields MCP doesn't define are removed (the input schema keeps all its keywords). Output schemas are compiled on every listing, so keep them small. An entry that fails, whose name is declared (even for a tool this caller can't see) or already listed, or isn't a valid tool name, is dropped and logged. `execution` is removed from entries (this server runs no tasks). A resolver whose `list` throws is left out and logged; the rest are listed.
- **Calling:** a declared name runs its `@McpTool` method and never asks a resolver. For any other name, flexible-mcp asks every resolver the caller may use whether it `offers` the name, before anything runs: none → `Unknown tool`; exactly one → that route, and only that route, runs; more than one → a tool error (`offered more than once`) and nothing runs, since a tool call must never run twice. Any number of dynamic routes is allowed; a resolver class is named by one route.
- **Arguments** of dynamic tools are only checked to be an object: the server behind the tool validates them (third-party schemas may use other JSON Schema dialects, and two validators can disagree).
- Dynamic calls go through Flexible's pipeline like declared tools: route filters, middleware, extractors, and the same generic error for a method that throws.
- A dynamic route has no `McpArgument` parameters (read them with `McpArguments`), isn't also an `McpTool`, and a method has one; these fail at `build()`, as does a route without a resolver. Every method with routes in a tools controller needs `McpTool` or `McpDynamicTools` (caller filters alone would match every call).
- A resolver is resolved once, at `run()` (which fails when it can't be built), so what it knows about a request comes through `context`, never its own fields.

## Request handling
`handle(event, context)` answers stateless Streamable HTTP with JSON (GET and DELETE answer 405). When the outer layer left the body unparsed, the module reads it with a size cap (`withMaxBodyBytes`, 1 MiB by default): a larger body answers 413, a body that isn't JSON answers 400 with -32700. A body the outer layer parsed is used as is. A declared `Content-Length` over the cap is refused before reading, and a 413 closes the connection. A `Buffer` or string body counts as unparsed (capped and parsed here). A request whose `Accept` or `Content-Type` the SDK refuses (by the SDK's own rules) still gets the SDK's 406 or 415 first, and its body is never handed to the SDK. A JSON-RPC batch (an array body) answers 400 with -32600 before any tool runs: MCP removed batching in 2025-06-18, and one request must not run many tool calls. Each call's tool event (read it with `FullEvent`) carries the JSON-RPC request id as text (`event.requestId`) and the cancellation signal. The id is chosen by the client (SDK clients count from 0 per connection), so it repeats across clients and reconnects: never use it alone as an idempotency key.

## Who sees and calls a tool: caller filters

`McpScope` requires OAuth scopes the caller was granted (`context.grantedScopes`); several on one tool are all required:

```ts
@Route(McpScope, { scope: 'write' })
@Route(McpScope, { scope: ['projects:write', 'billing'] })
```

`McpScope` extends `McpCallerFilter`, the base for filters that decide from the caller alone. A caller filter may also be the controller's own filter (`@Controller({ filter: McpScope, configuration: { scope: 'admin' } })`); a tools controller has one `@Controller`, and its filter, if any, is a caller filter. Such filters do two jobs with one rule: on `tools/call` they are ordinary Flexible route filters, and on `tools/list` the same `allows(context)` decides whether the caller sees the tool at all. A tool the caller may not use is refused exactly like an unknown tool. Write your own by extending it:

```ts
@injectable()
export class StaffOnly extends McpCallerFilter {
  allows(context: McpRequestContext): boolean {
    return (context.caller as User)?.isStaff === true;
  }
}
```

Scope names are your app's: publish them with `withProtectedResource({ scopesSupported })` (OAuth 2.0 Protected Resource Metadata, RFC 9728).

## Changes in 0.2.0
- Dynamic tools (`McpDynamicTools`, `McpToolResolver`), `McpToolResult.of`, `McpCancellation`, `withMaxBodyBytes`, batches refused.
- Behavior: bodies are capped at 1 MiB by default (the SDK alone allowed 4 MiB; `withMaxBodyBytes` to change it); every JSON-RPC batch is refused (the SDK alone accepted up to 100 messages); a body that isn't valid JSON answers 400 with -32700 from the module.
- Breaking: every method with routes in a tools controller needs `McpTool` or `McpDynamicTools` (`build()` fails otherwise). `McpToolEvent`'s constructor takes an options object (`{ requestId, cancellationToken, dynamicTools }`) after the context, instead of two positional arguments; `McpToolResult.content` is a list of `McpContentBlock` (any block type), no longer only text blocks; `McpModule.listTools` answers `McpToolDescription | McpDynamicToolDescription` entries.

## Not covered (yet)

Resources, prompts, sampling, completions, sessions and server-sent events, `notifications/cancelled` (stateless: see `McpCancellation`), tasks, paging of `tools/list`, and the client side.

## License

MIT
