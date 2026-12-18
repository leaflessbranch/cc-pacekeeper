export interface RenderResult { text: string; shortened: boolean; notShown: string[] }

const ALWAYS_HEADINGS = [/^goal\b/i, /^next\b/i, /^in flight\b/i, /^in progress\b/i, /^live work\b/i, /^open questions?\b/i];
const DECISION_HEADINGS = [/^constraints?\b/i, /^decisions?\b/i];
const TAIL_HEADINGS = [/^status\b/i, /^done\b/i, /^progress\b/i, /^log\b/i];

const CUT_MARK = ' […cut]';

/** The start of `line`, at most `room` characters, cut at a word boundary and marked; null when too little fits to be worth keeping. */
function cutLine(line: string, room: number): string | null {
    const keep = room - CUT_MARK.length;
    if (keep < 20) return null;
    let head = line.slice(0, keep);
    const sp = head.lastIndexOf(' ');
    if (sp > keep / 2) head = head.slice(0, sp);
    return head.trimEnd() + CUT_MARK;
}

/** `text` shortened to at most `cap` characters from its end, by lines; a line that does not fit is cut, not dropped. */
function trimSection(text: string, cap: number): string {
    const lines = text.replace(/\n+$/, '').split('\n');
    const room = cap - 40; // the "later lines" note
    const keep: string[] = [lines[0]!];
    let n = lines[0]!.length + 1;
    let i = 1;
    for (; i < lines.length; i++) {
        const l = lines[i]!;
        if (n + l.length + 1 > room) {
            const c = cutLine(l, room - n - 1);
            if (c) { keep.push(c); i++; }
            break;
        }
        keep.push(l); n += l.length + 1;
    }
    const rest = lines.length - i;
    return (rest > 0 ? [...keep, `(${rest} later line${rest === 1 ? '' : 's'} not shown)`] : keep).join('\n') + '\n';
}

/**
 * Fit a markdown checkpoint into `budget` characters; `text.length <= budget`
 * always. A body that already fits is returned unchanged, byte for byte. A
 * longer one keeps Goal, Next, In flight and Open questions (each cut from its
 * end only when they alone exceed the budget), then Constraints and Decisions,
 * then the newest Status, Done or log lines, then the other sections; a section
 * that does not fit keeps its start.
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
    // The always-kept sections alone are over the budget: every section above a
    // common cap gives way from its end (the cap is the largest that fits).
    if (used + footerRoom > budget) {
        const lens = [...pick.values()].map(t => t.length + 41);
        const fits = (cap: number) => lens.reduce((a, l) => a + Math.min(l, cap), 0) + footerRoom <= budget;
        let lo = 0, hi = Math.max(...lens);
        while (lo < hi) { const mid = Math.ceil((lo + hi) / 2); if (fits(mid)) lo = mid; else hi = mid - 1; }
        for (const [i, text] of pick) {
            if (text.length + 41 <= lo) continue;
            const trimmed = trimSection(text, lo);
            used -= text.length - trimmed.length;
            pick.set(i, trimmed);
            notShown.push(`the end of ${head(sections[i]!) || 'the opening text'}`);
        }
    }
    // After the core sections: Constraints and Decisions, then the newest
    // Status/Done/log lines, then the rest. Each takes what is left of the
    // budget: whole when it fits, else its start (Status: its newest lines).
    const rank = (s: { heading: string }) => matches(s, DECISION_HEADINGS) ? 0 : matches(s, TAIL_HEADINGS) ? 1 : 2;
    const order = sections.map((s, i) => ({ s, i }))
        .filter(x => x.s.heading !== '' && !matches(x.s, ALWAYS_HEADINGS))
        .sort((a, b) => rank(a.s) - rank(b.s) || a.i - b.i);
    for (const { s, i } of order) {
        if (tryAdd(i, s.text)) continue;
        const room = budget - footerRoom - used;
        if (rank(s) === 1) {
            const lines = s.text.split('\n');
            const keep: string[] = [];
            let size = lines[0]!.length + 60;
            for (let j = lines.length - 1; j >= 1; j--) {
                const l = lines[j]!;
                if (used + size + l.length + 1 + footerRoom > budget) {
                    const c = keep.every(k => k.trim() === '') ? cutLine(l, budget - footerRoom - used - size - 1) : null;
                    if (c) { keep.unshift(c); size += c.length + 1; }
                    break;
                }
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
        } else if (room >= 150) {
            const t = trimSection(s.text, room - 1);
            pick.set(i, t);
            used += t.length + 1;
            notShown.push(`the end of ${head(s)}`);
            continue;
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
            if (n + l.length + 1 + footerRoom > budget) {
                const c = cutLine(l, budget - footerRoom - n - 1);
                if (c) kept.push(c);
                break;
            }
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
