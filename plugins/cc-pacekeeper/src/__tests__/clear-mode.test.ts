import { describe, expect, test } from 'bun:test';

import { formatCtxAutoSaveDirective } from '../tick';
import { formatStatusLine, type Snapshot } from '../thresholds';

const snap: Snapshot = { readings: [], maxLevel: 'critical' };

describe('formatCtxAutoSaveDirective', () => {
    const compactMain = formatCtxAutoSaveDirective(snap, { mainThread: true, autoCompact: true });

    test('compact mode, and a call without the new options, give the text main always gave', () => {
        expect(compactMain).toBe([
            formatStatusLine(snap),
            '',
            '🛑 Context window at critical — save now, do not ask: run /cc-pacekeeper:checkpoint save immediately, then continue on small steps until compaction runs. Do not start a new session for this: when Claude Code compacts, pacekeeper re-injects this checkpoint.'
        ].join('\n'));
        expect(formatCtxAutoSaveDirective(snap, { mainThread: true, autoCompact: true, resumeMode: 'compact', resumeAfterClear: true })).toBe(compactMain);
    });

    test('clear mode asks for a second save and hands the user a /clear', () => {
        const out = formatCtxAutoSaveDirective(snap, { mainThread: true, autoCompact: true, resumeMode: 'clear', resumeAfterClear: true });
        expect(out).toBe([
            formatStatusLine(snap),
            '',
            '🛑 Context window at critical — save now, do not ask: run /cc-pacekeeper:checkpoint save immediately.',
            'Then finish only the step already in progress (start nothing new, dispatch no subagents), save again with what changed, and tell the user the checkpoint is ready and they can run /clear for a fresh session: the fresh session is told to resume it.',
            'If the user keeps working instead, keep to small steps; Claude Code compacts at the limit as usual.'
        ].join('\n'));
        expect(out).toContain('save again');
        expect(out).toContain('/clear');
    });

    test('without the /clear hand-off the user is told to resume by hand', () => {
        const out = formatCtxAutoSaveDirective(snap, { mainThread: true, autoCompact: true, resumeMode: 'clear', resumeAfterClear: false });
        expect(out).toContain('then they run /cc-pacekeeper:checkpoint resume in the fresh session.');
        expect(out).not.toContain('the fresh session is told to resume it');
    });

    test('a subagent, or auto-compaction off, gets today\'s text in clear mode too', () => {
        for (const opts of [{ mainThread: false, autoCompact: true }, { mainThread: true, autoCompact: false }]) {
            expect(formatCtxAutoSaveDirective(snap, { ...opts, resumeMode: 'clear', resumeAfterClear: true }))
                .toBe(formatCtxAutoSaveDirective(snap, opts));
            expect(formatCtxAutoSaveDirective(snap, { ...opts, resumeMode: 'clear', resumeAfterClear: true })).not.toContain('save again');
        }
    });
});
