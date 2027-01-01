import { FlexibleContainer } from 'flexible-core';
import { Controller, Param, Route } from 'flexible-decorators';
import {
    McpArgument,
    McpArguments,
    McpCancellation,
    McpDynamicTools,
    McpInvalidToolResultError,
    McpModule,
    McpScope,
    McpTool,
    McpToolDeclarationError,
    McpToolEvent,
    McpToolResult,
} from '../../src';
import { McpToolCatalog } from '../../src/tools/tool-catalog';
import { PassThrough } from 'stream';
import { McpHttpResponse } from '../../src/responses/mcp-http-response';
import {
    ConnectedTools,
    ConnectedToolsController,
    PartnerTools,
    PartnerToolsController,
    ProjectTools,
    ThrowingOffersController,
    UnbuildableToolsController,
} from '../fixtures/sample-tools';

function catalogOf(build: () => Function): () => McpToolCatalog {
    return () => McpToolCatalog.fromControllers([build() as any]);
}

describe('Dynamic tools (catalog)', () => {
    it('records each McpDynamicTools route, in declaration order, apart from the declared tools', () => {
        const catalog = McpToolCatalog.fromControllers([ProjectTools, ConnectedToolsController, PartnerToolsController]);
        expect(catalog.all().map((t) => t.name)).toEqual(['get_project', 'rename_project', 'delete_project']);
        expect(catalog.dynamic.map((route) => route.where)).toEqual(['ConnectedToolsController.call', 'PartnerToolsController.call']);
        expect(catalog.dynamic.map((route) => route.resolverName)).toEqual(['ConnectedTools', 'PartnerTools']);
        expect(new Set(catalog.dynamic.map((route) => route.key)).size).toBe(2);
    });

    it('resolves the resolver once per container', () => {
        const [route] = McpToolCatalog.fromControllers([ConnectedToolsController]).dynamic;
        const container = new FlexibleContainer();
        const first = route.resolver(container);
        expect(first).toBeInstanceOf(ConnectedTools);
        expect(route.resolver(container)).toBe(first);
    });

    it('applies the route\'s caller filters to visibility', async () => {
        const [route] = McpToolCatalog.fromControllers([ConnectedToolsController]).dynamic;
        const container = new FlexibleContainer();
        expect(await route.visibleTo({ grantedScopes: ['read'] }, container)).toBe(true);
        expect(await route.visibleTo({ grantedScopes: [] }, container)).toBe(false);
    });

    describe('declaration errors (at build time)', () => {
        it('a route is a tool or dynamic tools, not both', () => {
            expect(
                catalogOf(() => {
                    @Controller()
                    class Both {
                        @Route(McpTool, { description: 'x' })
                        @Route(McpDynamicTools, { resolver: ConnectedTools })
                        async both(): Promise<McpToolResult> {
                            return McpToolResult.text('x');
                        }
                    }
                    return Both;
                })
            ).toThrowError(McpToolDeclarationError, /either a tool .* or dynamic tools/);
        });

        it('needs a resolver class', () => {
            expect(
                catalogOf(() => {
                    @Controller()
                    class NoResolver {
                        @Route(McpDynamicTools)
                        async call(): Promise<McpToolResult> {
                            return McpToolResult.text('x');
                        }
                    }
                    return NoResolver;
                })
            ).toThrowError(McpToolDeclarationError, /needs a resolver class/);
        });

        it('has no declared arguments (they are read with McpArguments)', () => {
            expect(
                catalogOf(() => {
                    @Controller()
                    class WithArgument {
                        @Route(McpDynamicTools, { resolver: ConnectedTools })
                        async call(@Param(McpArgument) text: string): Promise<McpToolResult> {
                            return McpToolResult.text(text);
                        }
                    }
                    return WithArgument;
                })
            ).toThrowError(McpToolDeclarationError, /no declared arguments/);
        });

        it('a resolver is named by one route only (its tools would run twice)', () => {
            expect(() =>
                McpToolCatalog.fromControllers([
                    ConnectedToolsController,
                    (() => {
                        @Controller()
                        class Again {
                            @Route(McpDynamicTools, { resolver: ConnectedTools })
                            async call(@Param(McpArguments) args: Record<string, unknown>): Promise<McpToolResult> {
                                return McpToolResult.json(args);
                            }
                        }
                        return Again;
                    })() as any,
                ])
            ).toThrowError(McpToolDeclarationError, /ConnectedTools is named by more than one/);
        });

        it('checks McpScope options on a dynamic route too', () => {
            expect(
                catalogOf(() => {
                    @Controller()
                    class EmptyScope {
                        @Route(McpDynamicTools, { resolver: PartnerTools })
                        @Route(McpScope, { scope: [] })
                        async call(): Promise<McpToolResult> {
                            return McpToolResult.text('x');
                        }
                    }
                    return EmptyScope;
                })
            ).toThrowError(McpToolDeclarationError, /McpScope needs a scope/);
        });
    });
});

describe('McpDynamicTools filter', () => {
    const filter = Object.assign(new McpDynamicTools(), { resolver: ConnectedTools });
    const other = Object.assign(new McpDynamicTools(), { resolver: PartnerTools });
    const key = McpToolCatalog.fromControllers([ConnectedToolsController]).dynamic[0].key;

    it('matches only events claimed for its resolver', async () => {
        const claimed = new McpToolEvent('remote__echo', {}, {}, {}, { dynamicTools: key });
        const declared = new McpToolEvent('remote__echo', {}, {}, {});
        expect(filter.staticRouting).toEqual(jasmine.objectContaining({ dynamicTools: key }));
        expect(await filter.filterEvent(claimed)).toBe(true);
        expect(await other.filterEvent(claimed)).toBe(false);
        expect(await filter.filterEvent(declared)).toBe(false);
        expect(declared.routeData).toEqual({ eventType: McpToolEvent.EventType, tool: 'remote__echo' } as any);
    });
});

describe('McpCancellation', () => {
    it('answers the call\'s signal, or one that never aborts', async () => {
        const extractor = new McpCancellation();
        const controller = new AbortController();
        const withSignal = new McpToolEvent('t', {}, {}, {}, { cancellationToken: controller.signal });
        expect(await extractor.extractValue(withSignal, {} as any, {}, {})).toBe(controller.signal);
        const none: AbortSignal = await extractor.extractValue(new McpToolEvent('t', {}, {}, {}), {} as any, {}, {});
        expect(none instanceof AbortSignal).toBe(true);
        expect(none.aborted).toBe(false);
    });
});

describe('McpToolResult.of', () => {
    it('keeps any content blocks, isError, structuredContent and _meta as given', () => {
        const result = McpToolResult.of({
            content: [
                { type: 'image', data: 'aGk=', mimeType: 'image/png' },
                { type: 'resource_link', uri: 'https://example.com/a', name: 'a' },
            ],
            isError: true,
            structuredContent: { a: 1 },
            _meta: { trace: 'x' },
        });
        expect(result.toCallToolResult()).toEqual({
            content: [
                { type: 'image', data: 'aGk=', mimeType: 'image/png' },
                { type: 'resource_link', uri: 'https://example.com/a', name: 'a' },
            ],
            isError: true,
            structuredContent: { a: 1 },
            _meta: { trace: 'x' },
        });
    });

    it('copies what it is given (later changes to the input don\'t change the result)', () => {
        const input = { content: [{ type: 'text', text: 'a' }], structuredContent: { a: 1 } };
        const result = McpToolResult.of(input);
        (input.content[0] as any).text = 'changed';
        (input.structuredContent as any).a = 2;
        expect(result.toCallToolResult()).toEqual({ content: [{ type: 'text', text: 'a' }], structuredContent: { a: 1 } });
    });

    it('refuses what is not a CallToolResult', () => {
        const bad: unknown[] = [
            null,
            [],
            {},
            { content: 'text' },
            { content: [{ text: 'no type' }] },
            { content: [null] },
            { content: [], isError: 'yes' },
            { content: [], structuredContent: [1] },
            { content: [], _meta: 'x' },
        ];
        for (const value of bad) {
            expect(() => McpToolResult.of(value as any)).withContext(JSON.stringify(value)).toThrowError(McpInvalidToolResultError);
        }
    });
});

describe('McpModule.withMaxBodyBytes', () => {
    it('accepts a positive whole number only', () => {
        const builder = McpModule.builder().withServerInfo({ name: 's', version: '1' }).withControllers([ProjectTools]);
        expect(builder.withMaxBodyBytes(10).build().maxBodyBytes).toBe(10);
        for (const bytes of [0, -1, 1.5, NaN]) {
            expect(() => builder.withMaxBodyBytes(bytes)).withContext(String(bytes)).toThrowError(/positive whole number/);
        }
    });

    it('defaults to 1 MiB', () => {
        expect(McpModule.builder().withServerInfo({ name: 's', version: '1' }).withControllers([ProjectTools]).build().maxBodyBytes).toBe(
            1024 * 1024
        );
    });
});

describe('Dynamic tools (module)', () => {
    it('a resolver whose offers throws answers a generic tool error: nothing runs, nothing leaks', async () => {
        const mcp = McpModule.builder()
            .withServerInfo({ name: 's', version: '1' })
            .withControllers([ThrowingOffersController])
            .build();
        await mcp.run();
        try {
            const result = await mcp.callTool('anything', {}, {});
            expect(result.isError).toBe(true);
            expect(result.content).toEqual([{ type: 'text', text: 'The tool anything failed' }]);
            expect(JSON.stringify(result)).not.toContain('secret');
            expect(ThrowingOffersController.calls).toBe(0);
        } finally {
            await mcp.stop();
        }
    });

    it('run() fails when a resolver can\'t be built, naming the route and the resolver', async () => {
        const mcp = McpModule.builder()
            .withServerInfo({ name: 's', version: '1' })
            .withControllers([UnbuildableToolsController])
            .build();
        await expectAsync(mcp.run()).toBeRejectedWithError(/UnbuildableToolsController\.call: its resolver UnbuildableTools could not be resolved/);
    });

    it('a name that is not a valid tool name never reaches a resolver', async () => {
        const mcp = McpModule.builder()
            .withServerInfo({ name: 's', version: '1' })
            .withControllers([ConnectedToolsController])
            .build();
        await mcp.run();
        try {
            const before = ConnectedTools.offerCalls;
            await expectAsync(mcp.callTool('bad name!', {}, { grantedScopes: ['read'] })).toBeRejectedWithError(/Unknown tool/);
            expect(ConnectedTools.offerCalls).toBe(before);
        } finally {
            await mcp.stop();
        }
    });
});

describe('Dynamic tools (more declaration errors)', () => {
    it('a route with only caller filters is refused (it would run next to every tool)', () => {
        expect(
            catalogOf(() => {
                @Controller()
                class ScopeOnly {
                    @Route(McpScope, { scope: 'read' })
                    async everything(): Promise<McpToolResult> {
                        return McpToolResult.text('x');
                    }
                }
                return ScopeOnly;
            })
        ).toThrowError(McpToolDeclarationError, /needs McpTool or McpDynamicTools/);
    });

    it('one McpDynamicTools route per method', () => {
        expect(
            catalogOf(() => {
                @Controller()
                class TwoResolvers {
                    @Route(McpDynamicTools, { resolver: ConnectedTools })
                    @Route(McpDynamicTools, { resolver: PartnerTools })
                    async call(): Promise<McpToolResult> {
                        return McpToolResult.text('x');
                    }
                }
                return TwoResolvers;
            })
        ).toThrowError(McpToolDeclarationError, /one McpDynamicTools route per method/);
    });
});

describe('McpHttpResponse body refusals', () => {
    function fakeResponse() {
        const sent: { status?: number; body?: any; headers: Record<string, string> } = { headers: {} };
        const response: any = {
            status(code: number) {
                sent.status = code;
                return response;
            },
            json(body: unknown) {
                sent.body = body;
                return response;
            },
            setHeader(name: string, value: string) {
                sent.headers[name.toLowerCase()] = value;
            },
            on() {
                return response;
            },
        };
        return { response, sent };
    }
    const headers = { accept: 'application/json, text/event-stream', 'content-type': 'application/json' };
    const module = McpModule.builder().withServerInfo({ name: 's', version: '1' }).withControllers([ProjectTools]).withMaxBodyBytes(32).build();

    async function answer(request: any, body?: unknown) {
        const { response, sent } = fakeResponse();
        await new McpHttpResponse(module, request, body, {}).writeToHttpResponse(response, () => undefined);
        return sent;
    }

    it('a Buffer body over the cap answers 413 and closes the connection', async () => {
        const sent = await answer({ headers }, Buffer.from(JSON.stringify({ pad: 'x'.repeat(64) })));
        expect(sent.status).toBe(413);
        expect(sent.headers.connection).toBe('close');
        expect(sent.body.error.code).toBe(-32600);
    });

    it('a string body that is not JSON answers 400 with -32700', async () => {
        const sent = await answer({ headers }, '{"jsonrpc":');
        expect(sent.status).toBe(400);
        expect(sent.body.error.code).toBe(-32700);
    });

    it('a stream that errors answers 400 (not 413)', async () => {
        const stream = new PassThrough();
        (stream as any).headers = headers;
        const pending = answer(stream);
        stream.destroy(new Error('socket reset'));
        const sent = await pending;
        expect(sent.status).toBe(400);
        expect(sent.body.error.message).toBe('Request body could not be read');
    });

    it('a stream another layer already consumed answers 400 instead of waiting forever', async () => {
        const stream = new PassThrough();
        (stream as any).headers = headers;
        stream.resume();
        stream.end();
        await new Promise((resolve) => stream.on('end', resolve));
        const sent = await answer(stream);
        expect(sent.status).toBe(400);
    });

    it('a declared Content-Length over the cap answers 413 without reading', async () => {
        const stream = new PassThrough();
        (stream as any).headers = { ...headers, 'content-length': '1000' };
        let read = false;
        stream.on('data', () => (read = true));
        const sent = await answer(stream);
        expect(sent.status).toBe(413);
        expect(read).toBe(false);
    });
});
