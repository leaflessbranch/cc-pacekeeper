import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { laneOf, listActive, listArchive, saveCheckpoint } from '../checkpoint';
import { DEFAULT_CONFIG } from '../config';
import { parseArgs, verbDiscard, verbList, verbPeek, verbResume } from '../checkpoint-cli';
import { buildClearContext, buildSessionStartContext } from '../tick';

const DIR = '.claude-checkpoints';
let CWD = '';

beforeEach(() => { CWD = fs.mkdtempSync(path.join(os.tmpdir(), 'pace-scalar-')); });
afterEach(() => { fs.rmSync(CWD, { recursive: true, force: true }); });

function capture(fn: () => void): string {
    const chunks: string[] = [];
    const original = process.stdout.write.bind(process.stdout);
    process.stdout.write = ((c: string) => { chunks.push(String(c)); return true; }) as typeof process.stdout.write;
    try { fn(); } finally { process.stdout.write = original; }
    return chunks.join('');
}

/** A checkpoint file as older versions wrote it: the name unquoted. */
function writeRaw(name: string): string {
    const dir = path.join(CWD, DIR);
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `lane-${name}.md`);
    fs.writeFileSync(file, `---\nstatus: active\ncreated_at: 2026-12-18T10:00:00.000Z\nname: ${name}\nsession_id: ${name}\ngit_branch: ${name}\n---\n\n## Goal\nGoal for ${name}\n\n## Next\nNEXT-${name}\n`);
    return file;
}

describe('branch names that read as another YAML type', () => {
    for (const name of ['4821', '1.5', 'true', 'false', 'null']) {
        test(`${name}, already on disk unquoted, works everywhere`, () => {
            writeRaw(name);
            const [ckpt] = listActive(CWD, DIR);
            expect(ckpt).toBeDefined();
            expect(typeof ckpt!.frontmatter.name).toBe('string');
            expect(typeof ckpt!.frontmatter.git_branch).toBe('string');
            expect(laneOf(ckpt!.frontmatter)).toBe(name.replace(/[^a-z0-9]+/g, '-'));

            expect(buildSessionStartContext(CWD, DIR)).toContain(`Goal for ${name}`);
            expect(capture(() => verbList(parseArgs(['list']), CWD, DEFAULT_CONFIG))).toContain('Goal for');
            expect(capture(() => verbPeek(parseArgs(['peek', '1']), CWD, DEFAULT_CONFIG))).toContain(`NEXT-${name}`);

            // A save into the same lane supersedes the old file instead of crashing.
            const saved = saveCheckpoint({ cwd: CWD, checkpointDirName: DIR, frontmatter: { name }, body: '## Goal\nnew\n' });
            expect(saved.supersededPaths).toHaveLength(1);
            const onDisk = fs.readFileSync(saved.path, 'utf8');
            if (name !== '1.5') expect(onDisk).toContain(`name: "${name}"`);
            expect(laneOf(listActive(CWD, DIR)[0]!.frontmatter)).toBe(name.replace(/[^a-z0-9]+/g, '-'));

            expect(capture(() => verbResume(parseArgs(['resume', '1']), CWD, DEFAULT_CONFIG))).toContain('new');
            expect(listArchive(CWD, DIR).length).toBeGreaterThan(0);
        });
    }
});

describe('an exact lane name wins over a list index', () => {
    /** Lanes saved oldest first, with mtimes set so the list order is the reverse. */
    function lanes(names: string[]): void {
        names.forEach((name, i) => {
            const saved = saveCheckpoint({ cwd: CWD, checkpointDirName: DIR, frontmatter: { name, session_id: `sid-${name}` }, body: `## Goal\nGoal ${name}\n\n## Next\nNEXT-${name}\n` });
            const t = new Date(Date.now() - (names.length - i) * 60_000);
            fs.utimesSync(saved.path, t, t);
        });
    }
    const active = () => listActive(CWD, DIR).map(c => laneOf(c.frontmatter));

    test('resume 2 resumes lane "2", not the second in the list', () => {
        lanes(['2', 'hotfix', 'main']);
        expect(active()).toEqual(['main', 'hotfix', '2']);
        const out = capture(() => verbResume(parseArgs(['resume', '2']), CWD, DEFAULT_CONFIG));
        expect(out).toContain('NEXT-2');
        expect(active().sort()).toEqual(['hotfix', 'main']);
    });

    test('peek 2 shows lane "2" and archives nothing', () => {
        lanes(['2', 'hotfix', 'main']);
        expect(capture(() => verbPeek(parseArgs(['peek', '2']), CWD, DEFAULT_CONFIG))).toContain('NEXT-2');
        expect(active()).toHaveLength(3);
    });

    test('discard 2 discards lane "2"; bare discard still takes the newest', () => {
        lanes(['2', 'hotfix', 'main']);
        capture(() => verbDiscard(parseArgs(['discard', '2']), CWD, DEFAULT_CONFIG));
        expect(active().sort()).toEqual(['hotfix', 'main']);
        capture(() => verbDiscard(parseArgs(['discard']), CWD, DEFAULT_CONFIG));
        expect(active()).toEqual(['hotfix']);
    });

    test('bare discard takes the newest even when a lane is named "1"', () => {
        lanes(['1', 'hotfix', 'main']);
        capture(() => verbDiscard(parseArgs(['discard']), CWD, DEFAULT_CONFIG));
        expect(active().sort()).toEqual(['1', 'hotfix']);
    });

    test('lane "4821" is found, not reported as an index out of range', () => {
        lanes(['4821', 'main']);
        const out = capture(() => verbPeek(parseArgs(['peek', '4821']), CWD, DEFAULT_CONFIG));
        expect(out).toContain('NEXT-4821');
        expect(out).not.toContain('out of range');
    });

    test('a plain index still works when no lane has that name', () => {
        lanes(['alpha', 'beta', 'gamma']);
        expect(active()).toEqual(['gamma', 'beta', 'alpha']);
        expect(capture(() => verbPeek(parseArgs(['peek', '2']), CWD, DEFAULT_CONFIG))).toContain('NEXT-beta');
        expect(capture(() => verbPeek(parseArgs(['peek', '9']), CWD, DEFAULT_CONFIG))).toContain('out of range');
    });

    test('the command in the /clear directive resumes the cleared session\'s numeric lane', () => {
        lanes(['2', 'hotfix', 'main']);
        const directive = buildClearContext(CWD, DIR, 'sid-2', Date.now());
        const cmd = /`pacekeeper-checkpoint (resume [^`]*)`/.exec(directive)![1]!;
        expect(cmd).toStartWith('resume 2 ');
        const out = capture(() => verbResume(parseArgs(cmd.split(' ').map(a => a.replace(/^"\$CLAUDE_CODE_SESSION_ID"$/, 'sid-2'))), CWD, DEFAULT_CONFIG));
        expect(out).toContain('NEXT-2');
        expect(active().sort()).toEqual(['hotfix', 'main']);
    });
});

describe('resume when the checkpoint cannot be archived', () => {
    test('prints the view with the original path, says it is still active, exits non-zero', () => {
        saveCheckpoint({ cwd: CWD, checkpointDirName: DIR, frontmatter: { name: 'lane' }, body: '## Goal\nG\n\n## Next\nNEXT-X\n' });
        const original = listActive(CWD, DIR)[0]!.path;
        // A file where the archive directory should be: creating it fails.
        fs.writeFileSync(path.join(CWD, DIR, 'archive'), 'not a directory');
        process.exitCode = 0;
        const out = capture(() => verbResume(parseArgs(['resume', 'lane']), CWD, DEFAULT_CONFIG));
        const code = process.exitCode as number;
        process.exitCode = 0;
        expect(out).toContain('NEXT-X');
        expect(out).toContain(`File: ${original}`);
        expect(out).toContain('could not be archived and is still active');
        expect(code).toBe(1);
        expect(fs.existsSync(original)).toBe(true);
    });

    test('a read-only checkpoint directory (archive dir cannot be created) is reported the same way', () => {
        if (process.getuid?.() === 0) return; // root ignores directory modes
        saveCheckpoint({ cwd: CWD, checkpointDirName: DIR, frontmatter: { name: 'lane' }, body: '## Goal\nG\n\n## Next\nNEXT-X\n' });
        const dir = path.join(CWD, DIR);
        fs.chmodSync(dir, 0o555);
        try {
            process.exitCode = 0;
            const out = capture(() => verbResume(parseArgs(['resume', 'lane']), CWD, DEFAULT_CONFIG));
            const code = process.exitCode as number;
            process.exitCode = 0;
            expect(out).toContain('NEXT-X');
            expect(out).toContain('could not be archived and is still active');
            expect(code).toBe(1);
        } finally {
            fs.chmodSync(dir, 0o755);
        }
    });
});
