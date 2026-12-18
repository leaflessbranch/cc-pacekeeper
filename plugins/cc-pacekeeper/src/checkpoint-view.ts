export interface RenderResult { text: string; shortened: boolean; notShown: string[] }

const ALWAYS_HEADINGS = [/^goal\b/i, /^next\b/i, /^in flight\b/i, /^in progress\b/i, /^live work\b/i, /^open questions?\b/i];
const SOON_HEADINGS = [/^constraints?\b/i, /^decisions?\b/i, /^references?\b/i];
const TAIL_HEADINGS = [/^status\b/i, /^done\b/i, /^progress\b/i, /^log\b/i];

/**
 * Fit a markdown checkpoint into `budget` characters; `text.length <= budget`
 * always. A body that already fits is returned unchanged, byte for byte. A
 * longer one keeps Goal, Next, In flight and Open questions whole, then
 * Constraints, Decisions and References, then the other sections in their own
 * order while they fit; a Status, Done or log section that does not fit keeps
 * its newest (last) lines.
 */
export function budgetMarkdown(body: string, budget: number): RenderResult {
    if (body.length <= budget) return { text: body, shortened: false, notShown: [] };
    const sections = splitMarkdownSections(body);
    const footerRoom = 240;
    const pick = new Map<number, string>();
    let used = 0;
    const tryAdd = (i: number, text: string): boolean => {
        if (used + text.length + 1 + footerRoom > budget) return false;
        pick.set(i, text);
        used += text.length + 1;
        return true;
    };
    const head = (s: { heading: string }) => s.heading.replace(/^#+\s*/, '').trim();
    const matches = (s: { heading: string }, res: RegExp[]) => res.some(r => r.test(head(s)));
    // Always: preamble (text before the first heading) and the core sections.
    sections.forEach((s, i) => {
        if (s.heading === '' || matches(s, ALWAYS_HEADINGS)) { pick.set(i, s.text); used += s.text.length + 1; }
    });
    const notShown: string[] = [];
    // The always-kept sections alone are over the budget: the largest gives way from its end.
    if (used + footerRoom > budget) {
        const [big] = [...pick.entries()].sort((a, b) => b[1].length - a[1].length);
        const [i, text] = big!;
        const room = Math.max(0, text.length - (used + footerRoom + 60 - budget));
        const lines = text.split('\n');
        const keep: string[] = [lines[0]!];
        let n = lines[0]!.length + 1;
        for (const l of lines.slice(1)) { if (n + l.length + 1 > room) break; keep.push(l); n += l.length + 1; }
        pick.set(i, [...keep, `(${lines.length - keep.length} later lines not shown)`].join('\n') + '\n');
        used -= text.length - pick.get(i)!.length;
        notShown.push(`the end of ${head(sections[i]!) || 'the opening text'}`);
    }
    const order = [
        ...sections.map((s, i) => ({ s, i })).filter(x => x.s.heading !== '' && matches(x.s, SOON_HEADINGS)),
        ...sections.map((s, i) => ({ s, i })).filter(x => x.s.heading !== '' && !matches(x.s, ALWAYS_HEADINGS) && !matches(x.s, SOON_HEADINGS))
    ];
    for (const { s, i } of order) {
        if (tryAdd(i, s.text)) continue;
        if (matches(s, TAIL_HEADINGS)) {
            const lines = s.text.split('\n');
            const keep: string[] = [];
            let size = lines[0]!.length + 60;
            for (let j = lines.length - 1; j >= 1; j--) {
                const l = lines[j]!;
                if (used + size + l.length + 1 + footerRoom > budget) break;
                keep.unshift(l);
                size += l.length + 1;
            }
            if (keep.some(l => l.trim() !== '')) {
                const dropped = lines.length - 1 - keep.length;
                pick.set(i, [lines[0]!, `(${dropped} earlier line${dropped === 1 ? '' : 's'} not shown)`, ...keep].join('\n'));
                used += size;
                notShown.push(`the start of ${head(s)}`);
                continue;
            }
        }
        notShown.push(head(s));
    }
    const parts = sections.map((_, i) => pick.get(i)).filter((t): t is string => t !== undefined);
    let text = parts.join('\n').trimEnd() + '\n';
    // Last resort, for sections that are individually far larger than the budget.
    if (text.length + footerRoom > budget) {
        const kept: string[] = [];
        let n = 0;
        for (const l of text.split('\n')) {
            if (n + l.length + 1 + footerRoom > budget) break;
            kept.push(l); n += l.length + 1;
        }
        text = kept.join('\n').trimEnd() + '\n';
        notShown.push('the end of this view');
    }
    if (notShown.length) {
        const names = notShown.join(', ');
        text += `\nNot shown to keep this view short: ${names.length > 100 ? `${notShown.length} parts` : names}. Read the checkpoint file for those parts; its path is printed with this view.\n`;
    }
    return { text, shortened: notShown.length > 0, notShown };
}

/** Split markdown at `## ` headings (outside fenced code). Section text keeps
 *  its heading line; the first entry may be a preamble with heading ''. */
export function splitMarkdownSections(body: string): { heading: string; text: string }[] {
    const lines = body.replace(/\n+$/, '').split('\n');
    const out: { heading: string; lines: string[] }[] = [{ heading: '', lines: [] }];
    let fence = false;
    for (const l of lines) {
        if (/^\s*(```|~~~)/.test(l)) fence = !fence;
        if (!fence && /^## /.test(l)) out.push({ heading: l, lines: [l] });
        else out[out.length - 1]!.lines.push(l);
    }
    return out
        .filter(s => s.heading !== '' || s.lines.some(l => l.trim() !== ''))
        .map(s => ({ heading: s.heading, text: s.lines.join('\n').replace(/\n+$/, '') + '\n' }));
}
