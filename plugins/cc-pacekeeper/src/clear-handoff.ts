import * as fs from 'fs';
import * as path from 'path';

import { stateDir } from './state';

/**
 * `SessionStart(source: clear)` names no previous session, so the cleared
 * session leaves a note in `SessionEnd(reason: clear)` and the next start of
 * the same Claude Code process (CLAUDE_PID) takes it. Without a pid there is no
 * hand-off: two sessions clearing in one project could swap checkpoints.
 */
export interface ClearRecord { pid?: string; sessionId: string; at: number }

const FILE = 'clear-handoff.json';
const KEEP = 20;
const MAX_AGE_MS = 60_000;

function file(): string {
    return path.join(stateDir(), FILE);
}

function readAll(): ClearRecord[] {
    try {
        const raw = JSON.parse(fs.readFileSync(file(), 'utf8')) as unknown;
        if (!Array.isArray(raw)) return [];
        return raw.filter((r): r is ClearRecord => !!r && typeof r.sessionId === 'string' && typeof r.at === 'number');
    } catch {
        return [];
    }
}

function writeAll(records: ClearRecord[]): void {
    fs.mkdirSync(stateDir(), { recursive: true });
    const tmp = `${file()}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(records));
    fs.renameSync(tmp, file());
}

export function recordClear(rec: ClearRecord): void {
    if (!rec.pid || !rec.sessionId) return;
    try {
        writeAll([...readAll(), rec].slice(-KEEP));
    } catch { /* hooks never throw */ }
}

export function takeClear(q: { pid?: string; now: number }): ClearRecord | null {
    if (!q.pid) return null;
    try {
        const all = readAll();
        let hit = -1;
        all.forEach((r, i) => {
            if (q.now - r.at > MAX_AGE_MS) return;
            if (r.pid === q.pid && (hit < 0 || r.at >= all[hit]!.at)) hit = i;
        });
        if (hit < 0) return null;
        const found = all[hit]!;
        writeAll(all.filter((_, i) => i !== hit));
        return found;
    } catch {
        return null;
    }
}
