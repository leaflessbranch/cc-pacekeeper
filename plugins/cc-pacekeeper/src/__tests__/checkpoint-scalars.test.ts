import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { laneOf, listActive, listArchive, saveCheckpoint } from '../checkpoint';
import { DEFAULT_CONFIG } from '../config';
import { parseArgs, verbList, verbPeek, verbResume } from '../checkpoint-cli';
import { buildSessionStartContext } from '../tick';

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
