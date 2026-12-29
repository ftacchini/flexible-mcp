import { FlexibleContainer } from 'flexible-core';
import { Controller, Param, Route } from 'flexible-decorators';
import { injectable } from 'tsyringe';
import { McpArgument, McpCallerFilter, McpRequestContext, McpScope, McpTool, McpToolDeclarationError, McpToolResult } from '../../src';
import { McpToolCatalog } from '../../src/tools/tool-catalog';
import { ProjectId, ProjectTools, UtilityTools } from '../fixtures/sample-tools';

const catalog = McpToolCatalog.fromControllers([ProjectTools, UtilityTools]);
const container = new FlexibleContainer();

function controllerWith(build: () => Function): () => McpToolCatalog {
    return () => McpToolCatalog.fromControllers([build() as any]);
}

describe('McpToolCatalog', () => {
    it('reads every @Route(McpTool) method of the controllers, in declaration order', () => {
        expect(catalog.all().map((t) => t.name)).toEqual([
            'get_project',
            'rename_project',
            'delete_project',
            'add',
            'echo_raw',
            'fragile',
            'plain_value',
            'explode',
        ]);
    });

    it('infers the input schema from the parameters: names, types, value objects, descriptions, optional', () => {
        expect(catalog.get('get_project')!.description.inputSchema).toEqual({
            type: 'object',
            properties: {
                projectId: { type: 'string', format: 'uuid', description: 'The project to read' },
                verbose: { type: 'boolean' },
            },
            required: ['projectId'],
            additionalProperties: false,
        });
        expect(catalog.get('add')!.description.inputSchema).toEqual({
            type: 'object',
            properties: { a: { type: 'number' }, b: { type: 'number' } },
            required: ['a', 'b'],
            additionalProperties: false,
        });
    });

    it('uses an explicit schema over the inferred one, and inputSchema for raw tools', () => {
        expect((catalog.get('rename_project')!.description.inputSchema as any).properties.name).toEqual({
            type: 'string',
            minLength: 1,
            maxLength: 64,
        });
        expect(catalog.get('echo_raw')!.description.inputSchema).toEqual({ type: 'object', properties: { anything: {} } });
    });

    it('describes effects as MCP annotations and defaults the name to the method name', () => {
        expect(catalog.get('get_project')!.description.annotations).toEqual({ readOnlyHint: true });
        expect(catalog.get('rename_project')!.description.annotations).toEqual({
            readOnlyHint: false,
            destructiveHint: false,
            idempotentHint: true,
        });
        expect(catalog.get('delete_project')!.description.annotations).toEqual({ readOnlyHint: false, destructiveHint: true });
        expect(catalog.get('add')!.description.description).toBe('Adds two numbers.');
        expect(catalog.get('explode')!.description.annotations).toBeUndefined();
    });

    describe('arguments', () => {
        const getProject = catalog.get('get_project')!;
        const id = '3f1c2d9e-6b1a-4c2e-9a77-0c1d2e3f4a5b';

        it('converts value objects and leaves optional ones out', () => {
            const args = getProject.parseArguments({ projectId: id });
            expect(args.projectId instanceof ProjectId).toBe(true);
            expect((args.projectId as ProjectId).getValue()).toBe(id);
            expect('verbose' in args).toBe(false);
        });

        it('refuses missing, extra, wrongly typed and badly formatted arguments', () => {
            expect(() => getProject.parseArguments({})).toThrowError(/Invalid arguments for get_project/);
            expect(() => getProject.parseArguments({ projectId: id, other: 1 })).toThrowError(/additional properties/);
            expect(() => getProject.parseArguments({ projectId: id, verbose: 'yes' })).toThrowError(/verbose/);
            expect(() => getProject.parseArguments({ projectId: 'not-a-uuid' })).toThrowError(/format/);
            expect(() => getProject.parseArguments('nope')).toThrowError(/Invalid arguments/);
        });

        it('refuses a value the value object refuses, without echoing it', () => {
            const refused = '00000000-0000-4000-8000-000000000000';
            try {
                getProject.parseArguments({ projectId: refused });
                fail('expected a refusal');
            } catch (error: any) {
                expect(error.message).toBe('Invalid arguments for get_project: projectId is not valid');
            }
        });
    });

    describe('visibility (caller filters)', () => {
        async function visible(scopes: string[]): Promise<string[]> {
            return (await catalog.visibleTo({ grantedScopes: scopes }, container)).map((t) => t.name);
        }

        it('lists only the tools whose scopes the caller holds; tools without McpScope are for everyone', async () => {
            expect(await visible([])).toEqual(['add', 'echo_raw', 'fragile', 'plain_value', 'explode']);
            expect(await visible(['read'])).toEqual(['get_project', 'add', 'echo_raw', 'fragile', 'plain_value', 'explode']);
            expect(await visible(['read', 'write'])).toEqual(['get_project', 'rename_project', 'add', 'echo_raw', 'fragile', 'plain_value', 'explode']);
            expect(await visible(['read', 'write', 'admin'])).toEqual([
                'get_project',
                'rename_project',
                'delete_project',
                'add',
                'echo_raw',
                'fragile',
                'plain_value',
                'explode',
            ]);
        });
    });

    it('a custom McpCallerFilter hides tools like McpScope does', async () => {
        @injectable()
        class StaffOnly extends McpCallerFilter {
            allows(context: McpRequestContext): boolean {
                return (context.caller as any)?.staff === true;
            }
        }
        @Controller()
        class StaffTools {
            @Route(McpTool, { name: 'staff_report', description: 'Staff only.' })
            @Route(StaffOnly)
            async report(): Promise<void> {}
        }
        const staffCatalog = McpToolCatalog.fromControllers([StaffTools]);
        expect((await staffCatalog.visibleTo({ caller: { staff: true } }, container)).map((t) => t.name)).toEqual(['staff_report']);
        expect(await staffCatalog.visibleTo({ caller: { staff: false } }, new FlexibleContainer())).toEqual([]);
    });

    it('a controller-level caller filter applies to listing too (same rule as calls)', async () => {
        @Controller({ filter: McpScope, configuration: { scope: 'admin' } })
        class AdminTools {
            @Route(McpTool, { name: 'admin_tool', description: 'Admins only.' })
            async x(): Promise<void> {}
        }
        const adminCatalog = McpToolCatalog.fromControllers([AdminTools]);
        expect(await adminCatalog.visibleTo({ grantedScopes: [] }, container)).toEqual([]);
        expect((await adminCatalog.visibleTo({ grantedScopes: ['admin'] }, container)).map((t) => t.name)).toEqual(['admin_tool']);
    });

    it('ignores classes without @Controller, as flexible-decorators does', () => {
        class NotAController {
            @Route(McpTool, { name: 'ghost', description: 'Never routed.' })
            async ghost(): Promise<void> {}
        }
        expect(McpToolCatalog.fromControllers([NotAController as any]).all()).toEqual([]);
    });

    describe('declaration errors (at build time)', () => {
        it('a non-caller filter on a tools controller, or two @Controller decorators', () => {
            class OtherFilter {
                staticRouting = {};
            }
            expect(
                controllerWith(() => {
                    @Controller({ filter: OtherFilter as any })
                    class Filtered {
                        @Route(McpTool, { name: 'x', description: 'X.' })
                        async x(): Promise<void> {}
                    }
                    return Filtered;
                })
            ).toThrowError(McpToolDeclarationError, /must be a caller filter/);
            expect(
                controllerWith(() => {
                    @Controller()
                    @Controller()
                    class Twice {
                        @Route(McpTool, { name: 'x', description: 'X.' })
                        async x(): Promise<void> {}
                    }
                    return Twice;
                })
            ).toThrowError(McpToolDeclarationError, /one @Controller/);
        });

        it('an inferred argument name that is not an identifier (a default value fooled the parser)', () => {
            expect(
                controllerWith(() => {
                    @Controller()
                    class Defaults {
                        @Route(McpTool, { name: 'x', description: 'X.' })
                        async x(
                            @Param(McpArgument) limit: number = Math.min(1, 2),
                            @Param(McpArgument) other: number
                        ): Promise<void> {}
                    }
                    return Defaults;
                })
            ).toThrowError(McpToolDeclarationError, /needs a name option/);
            // A name the parser got wrong but that looks valid ("y" for "other") is refused too.
            expect(
                controllerWith(() => {
                    @Controller()
                    class Shifted {
                        @Route(McpTool, { name: 'x', description: 'X.' })
                        async x(
                            @Param(McpArgument) limit: number = Math.min(1, 2),
                            @Param(McpArgument) other: number
                        ): Promise<void> {}
                    }
                    return Shifted;
                })
            ).toThrowError(McpToolDeclarationError);
            // Named arguments are fine whatever the source looks like.
            @Controller()
            class Named {
                @Route(McpTool, { name: 'x', description: 'X.' })
                async x(
                    @Param(McpArgument, { name: 'limit' }) limit: number = Math.min(1, 2),
                    @Param(McpArgument, { name: 'other' }) other: number
                ): Promise<void> {}
            }
            expect(Object.keys((McpToolCatalog.fromControllers([Named]).get('x')!.description.inputSchema as any).properties)).toEqual(['limit', 'other']);
        });

        it('a schema ajv refuses in strict mode (unknown keyword)', () => {
            expect(
                controllerWith(() => {
                    @Controller()
                    class Typo {
                        @Route(McpTool, { name: 'x', description: 'X.' })
                        async x(@Param(McpArgument, { schema: { type: 'string', maxLenght: 3 } }) s: string): Promise<void> {}
                    }
                    return Typo;
                })
            ).toThrowError(McpToolDeclarationError, /invalid input schema/);
        });

        it('a tool without a description', () => {
            expect(
                controllerWith(() => {
                    @Controller()
                    class NoDescription {
                        @Route(McpTool, { name: 'x' })
                        async x(): Promise<McpToolResult> {
                            return McpToolResult.text('');
                        }
                    }
                    return NoDescription;
                })
            ).toThrowError(McpToolDeclarationError, /needs a description/);
        });

        it('two tools with the same name', () => {
            expect(
                controllerWith(() => {
                    @Controller()
                    class Twice {
                        @Route(McpTool, { name: 'same', description: 'One.' })
                        async one(): Promise<void> {}
                        @Route(McpTool, { name: 'same', description: 'Two.' })
                        async two(): Promise<void> {}
                    }
                    return Twice;
                })
            ).toThrowError(McpToolDeclarationError, /declared twice/);
        });

        it('an McpScope without a scope', () => {
            expect(
                controllerWith(() => {
                    @Controller()
                    class NoScope {
                        @Route(McpTool, { name: 'x', description: 'X.' })
                        @Route(McpScope, {})
                        async x(): Promise<void> {}
                    }
                    return NoScope;
                })
            ).toThrowError(McpToolDeclarationError, /McpScope needs a scope/);
        });

        it('an argument whose type has no schema (objects, arrays)', () => {
            expect(
                controllerWith(() => {
                    @Controller()
                    class Untyped {
                        @Route(McpTool, { name: 'x', description: 'X.' })
                        async x(@Param(McpArgument) items: string[]): Promise<void> {}
                    }
                    return Untyped;
                })
            ).toThrowError(McpToolDeclarationError, /cannot infer a schema for argument "items" from type Array/);
        });

        it('an invalid tool name', () => {
            expect(
                controllerWith(() => {
                    @Controller()
                    class BadName {
                        @Route(McpTool, { name: 'has spaces', description: 'X.' })
                        async x(): Promise<void> {}
                    }
                    return BadName;
                })
            ).toThrowError(McpToolDeclarationError, /tool name/);
        });
    });
});
