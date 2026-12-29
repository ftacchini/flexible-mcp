import { ToolEffect, toolAnnotations } from '../../src/tool-effect';

describe('toolAnnotations', () => {
    it('maps each effect to the MCP hints', () => {
        expect(toolAnnotations({ effect: ToolEffect.READ_ONLY })).toEqual({ readOnlyHint: true });
        expect(toolAnnotations({ effect: ToolEffect.ADDITIVE })).toEqual({ readOnlyHint: false, destructiveHint: false });
        expect(toolAnnotations({ effect: ToolEffect.DESTRUCTIVE })).toEqual({ readOnlyHint: false, destructiveHint: true });
    });

    it('adds idempotent, open world and title, and answers nothing when nothing is declared', () => {
        expect(toolAnnotations({ effect: ToolEffect.ADDITIVE, idempotent: true, openWorld: false, title: 'Rename' })).toEqual({
            title: 'Rename',
            readOnlyHint: false,
            destructiveHint: false,
            idempotentHint: true,
            openWorldHint: false,
        });
        expect(toolAnnotations({})).toBeUndefined();
    });

    it('refuses an unknown effect', () => {
        expect(() => toolAnnotations({ effect: 'sometimes' as ToolEffect })).toThrowError(/Unknown tool effect/);
    });
});
