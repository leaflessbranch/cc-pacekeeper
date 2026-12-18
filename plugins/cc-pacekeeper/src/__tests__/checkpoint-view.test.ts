import { describe, expect, test } from 'bun:test';

import { budgetMarkdown } from '../checkpoint-view';

const lines = (prefix: string, n: number): string => Array.from({ length: n }, (_, i) => `- ${prefix} ${i} ${'x'.repeat(60)}`).join('\n');

const SMALL = '## Goal\nShip it.\n\n## Next\nRun the tests.\n';

describe('budgetMarkdown', () => {
    test('a body that fits comes back byte for byte', () => {
        const r = budgetMarkdown(SMALL, 25_000);
        expect(r.text).toBe(SMALL);
        expect(r.shortened).toBe(false);
        expect(r.notShown).toEqual([]);
    });

    test('a 40K body keeps the core sections whole and the newest Status lines', () => {
        const body = [
            '## Goal\nShip the thing.\n',
            `## Status\n${lines('status', 560)}\n`,
            `## In flight\n${lines('flight', 5)}\n`,
            '## Next\nRun the migration, then the tests.\n',
            '## Open questions\n- which db?\n'
        ].join('\n');
        expect(body.length).toBeGreaterThan(40_000);
        const r = budgetMarkdown(body, 25_000);
        expect(r.text.length).toBeLessThanOrEqual(25_000);
        expect(r.shortened).toBe(true);
        expect(r.text).toContain('Ship the thing.');
        expect(r.text).toContain(lines('flight', 5));
        expect(r.text).toContain('Run the migration, then the tests.');
        expect(r.text).toContain('- which db?');
        expect(r.text).toContain('- status 559 ');
        expect(r.text).not.toContain('- status 0 ');
        expect(r.text.trimEnd().endsWith('printed with this view.')).toBe(true);
    });

    test('an In flight of 30K gives way from its end; Next and Open questions survive (review I1)', () => {
        const body = `## Goal\nG\n\n## In flight\n${lines('flight', 450)}\n\n## Next\nNEXT-TEXT-HERE\n\n## Open questions\nOQ-TEXT-HERE\n`;
        expect(body.length).toBeGreaterThan(30_000);
        for (const budget of [25_000, 8_000]) {
            const r = budgetMarkdown(body, budget);
            expect(r.text.length).toBeLessThanOrEqual(budget);
            expect(r.text).toContain('## Next\nNEXT-TEXT-HERE');
            expect(r.text).toContain('## Open questions\nOQ-TEXT-HERE');
            expect(r.notShown).toContain('the end of In flight');
        }
    });

    test('one 60K section and nothing else stays within 8,000', () => {
        const body = `## Goal\n${lines('goal', 900)}\n`;
        expect(body.length).toBeGreaterThan(60_000);
        const r = budgetMarkdown(body, 8_000);
        expect(r.text.length).toBeLessThanOrEqual(8_000);
        expect(r.shortened).toBe(true);
    });

    test('several core sections that are each large stay within budget (the last resort)', () => {
        const body = ['Goal', 'In flight', 'Next', 'Open questions'].map(h => `## ${h}\n${lines(h, 70)}\n`).join('\n');
        const r = budgetMarkdown(body, 8_000);
        expect(r.text.length).toBeLessThanOrEqual(8_000);
        for (const h of ['Goal', 'In flight', 'Next', 'Open questions']) expect(r.text).toContain(`## ${h}\n- ${h} 0 `);
    });

    describe('one long line per section keeps the start of its text', () => {
        const words = (tag: string, chars: number): string => `${tag} ` + 'lorem ipsum '.repeat(Math.ceil(chars / 12));
        const cases: [string, string, number][] = [
            ['Goal', 'START-GOAL', 8_500],
            ['Next', 'START-NEXT', 30_000],
            ['In flight', 'START-FLIGHT', 30_000]
        ];
        for (const [heading, tag, chars] of cases) {
            for (const budget of [8_000, 25_000]) {
                test(`${chars} character ${heading} at ${budget}`, () => {
                    const others = ['Goal', 'In flight', 'Next'].filter(h => h !== heading).map(h => `## ${h}\nshort ${h}\n`);
                    const body = [`## ${heading}\n${words(tag, chars)}\n`, ...others].join('\n');
                    const r = budgetMarkdown(body, budget);
                    expect(r.text.length).toBeLessThanOrEqual(budget);
                    expect(r.text).toContain(`${tag} lorem ipsum`);
                    if (body.length > budget) expect(r.text).toContain('[…cut]');
                    else expect(r.text).toBe(body);
                    for (const h of ['Goal', 'In flight', 'Next']) expect(r.text).toContain(`## ${h}`);
                    if (body.length > budget) expect(r.text).toMatch(/(lorem|ipsum) \[…cut\]/); // cut at a word boundary
                });
            }
        }

        test('two 30K one-line sections both keep their start', () => {
            const body = `## Goal\nG\n\n## In flight\n${words('START-FLIGHT', 30_000)}\n\n## Next\n${words('START-NEXT', 30_000)}\n`;
            const r = budgetMarkdown(body, 8_000);
            expect(r.text.length).toBeLessThanOrEqual(8_000);
            expect(r.text).toContain('START-FLIGHT lorem');
            expect(r.text).toContain('START-NEXT lorem');
        });

        test('a 30K one-line Status keeps the start of its line, marked cut', () => {
            const body = `## Goal\nG\n\n## Status\n${words('START-STATUS', 30_000)}\n\n## Next\nN\n`;
            const r = budgetMarkdown(body, 8_000);
            expect(r.text.length).toBeLessThanOrEqual(8_000);
            expect(r.text).toContain('START-STATUS lorem');
            expect(r.text).toContain('[…cut]');
        });

        test('a long opening line and no headings keeps its start', () => {
            const r = budgetMarkdown(words('START-OPEN', 30_000), 8_000);
            expect(r.text.length).toBeLessThanOrEqual(8_000);
            expect(r.text).toContain('START-OPEN lorem');
        });
    });

    describe('the budget is used, not only respected', () => {
        const rows = (tag: string, n: number): string => Array.from({ length: n }, (_, i) => `- ${tag} ${i} ${'x'.repeat(60)}`).join('\n');

        for (const heading of ['Constraints', 'Decisions', 'References', 'Notes']) {
            for (const budget of [8_000, 25_000]) {
                test(`a 40K ${heading} section keeps its start and fills the view at ${budget}`, () => {
                    const body = `## Goal\nG\n\n## Next\nN\n\n## ${heading}\n${rows(heading, 600)}\n`;
                    const r = budgetMarkdown(body, budget);
                    expect(r.text.length).toBeLessThanOrEqual(budget);
                    expect(r.text.length).toBeGreaterThan(budget * 0.85);
                    expect(r.text).toContain(`- ${heading} 0 `);
                    expect(r.notShown).toContain(`the end of ${heading}`);
                });
            }
        }

        test('after the core sections the order is Constraints, Decisions, newest Status lines, then the rest', () => {
            const body = `## Goal\nG\n\n## Status\n${rows('status', 300)}\n\n## Notes\n${rows('notes', 300)}\n\n## Decisions\n${rows('dec', 40)}\n\n## Constraints\n${rows('con', 10)}\n\n## Next\nN\n`;
            const r = budgetMarkdown(body, 8_000);
            expect(r.text).toContain(rows('con', 10));
            expect(r.text).toContain(rows('dec', 40).split('\n').slice(0, 20).join('\n'));
            expect(r.text).toContain('- status 299 ');
            expect(r.text).not.toContain('- notes 0 ');
            expect(r.text.length).toBeGreaterThan(8_000 * 0.85);
        });

        test('a section that cannot get even a few lines is named as not shown', () => {
            const body = `## Goal\n${rows('goal', 125)}\n\n## Decisions\n${rows('dec', 100)}\n`;
            const r = budgetMarkdown(body, 8_000);
            expect(r.text.length).toBeLessThanOrEqual(8_000);
            expect(r.notShown).toContain('Decisions');
            expect(r.text).toContain('Not shown to keep this view short: ');
            expect(r.text).toContain('Decisions');
        });

        test('property: when the body is larger than the budget the view fills most of it', () => {
            let seed = 777;
            const rnd = (n: number): number => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % n; };
            const headings = ['Goal', 'Constraints', 'Status', 'In flight', 'Next', 'Decisions', 'Open questions', 'References', 'Done', 'Notes'];
            for (let k = 0; k < 300; k++) {
                const parts: string[] = [];
                for (const h of headings) {
                    if (rnd(3) === 0) continue;
                    parts.push(`## ${h}\n${Array.from({ length: 1 + rnd(150) }, (_, i) => `line ${i} ${'y'.repeat(rnd(100))}`).join('\n')}\n`);
                }
                const body = parts.join('\n');
                const budget = 3_000 + rnd(25_000);
                if (body.length <= budget * 1.1) continue;
                const r = budgetMarkdown(body, budget);
                expect(r.text.length).toBeLessThanOrEqual(budget);
                expect(r.text.length).toBeGreaterThan(budget * 0.7);
            }
        });
    });

    test('property: 500 random bodies are within budget, and identical when they fit', () => {
        let seed = 12345;
        const rnd = (n: number): number => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % n; };
        const headings = ['Goal', 'Constraints', 'Status', 'In flight', 'Next', 'Decisions', 'Open questions', 'References', 'Done', 'Notes'];
        for (let k = 0; k < 500; k++) {
            const parts: string[] = [];
            if (rnd(4) === 0) parts.push('preamble text\n');
            for (const h of headings) {
                if (rnd(2) === 0) continue;
                const n = rnd(401);
                const ls = Array.from({ length: n }, (_, i) => `line ${i} ${rnd(20) === 0 ? 'word '.repeat(rnd(6000)) : 'y'.repeat(rnd(120))}`);
                parts.push(`## ${h}\n${ls.join('\n')}\n`);
            }
            const body = parts.join('\n');
            const budget = 2_000 + rnd(28_001);
            const r = budgetMarkdown(body, budget);
            expect(r.text.length).toBeLessThanOrEqual(budget);
            if (body.length <= budget) expect(r.text).toBe(body);
        }
    });
});
