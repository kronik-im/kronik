// Whether an agent in a new tab finds the commands it needs. npm puts them in
// the bin directory of one Node version, and a version manager may give new
// tabs another.
//
// Only a new tab can tell. Its shell gets the environment and startup files
// that the terminal or multiplexer gives it, not those of the shell `kronik
// setup` runs in. A shell started from here would pass on this one's PATH, and
// nvm keeps the Node it finds there.

import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as herdr from './herdr.js';
import { shq } from './handoff.js';
import { codeOf, messageOf } from './json.js';

const PACKAGES: Record<string, string> = { kronik: 'kronik', converse: '@converse/cli' };
const PROBE = fileURLToPath(new URL('tab-probe.js', import.meta.url));
const NEEDS: string = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).engines.node.replace('>=', '');

/** A command, as the probe found it: where, and its version, or the error it gives instead. */
export interface Look {
    file: string | null;
    version?: string;
    error?: string;
}

/** What tab-probe.js writes. */
export interface Found {
    path: string;
    node: Look;
    commands: Record<string, Look>;
}

type Opener = NonNullable<ReturnType<typeof herdr.newTabOpener>>;

/** Run the probe in a new tab, which `open` types a command line into. Returns what tab-probe.js found. */
async function probe(open: Opener['open'], timeout: number): Promise<Found> {
    const dir = mkdtempSync(join(tmpdir(), 'kronik-tab-'));
    let close: (() => void) | undefined;
    const cleanUp = () => {
        close?.();
        rmSync(dir, { recursive: true, force: true });
    };
    // Ctrl-C while it waits must not leave the tab open.
    const signals = new Map<NodeJS.Signals, number>([
        ['SIGINT', 130],
        ['SIGTERM', 143],
    ]);
    const stop = (signal: NodeJS.Signals) => {
        cleanUp();
        process.exit(signals.get(signal));
    };
    for (const signal of signals.keys()) process.on(signal, stop);
    try {
        const out = join(dir, 'found.json');
        // The space keeps it out of the history of most shells.
        close = open(` ${[process.execPath, PROBE, out, ...Object.keys(PACKAGES)].map(shq).join(' ')}`, { cwd: process.cwd(), label: 'kronik setup' });
        for (const end = performance.now() + timeout; performance.now() < end;) {
            await new Promise((r) => setTimeout(r, 100));
            try {
                return JSON.parse(readFileSync(out, 'utf8'));
            } catch (e) {
                if (codeOf(e) !== 'ENOENT') throw e;
            }
        }
        throw new Error(`its shell gave no answer in ${timeout / 1000}s`);
    } finally {
        // A signal that came while `open` blocked gets its turn first. Node
        // reads it as it polls, which only the second is sure to come after.
        for (let i = 0; i < 2; i++) await new Promise(setImmediate);
        for (const signal of signals.keys()) process.off(signal, stop);
        cleanUp();
    }
}

const older = (version: string, than: string) => {
    const [a, b] = [version.replace(/^v/, ''), than].map((v) => v.split('.').map(Number));
    return a[0] !== b[0] ? a[0] < b[0] : a[1] < (b[1] ?? 0);
};

/** What is wrong with what the probe found in a new tab, which the user knows as a `kind`, each with its fix. */
export function tabProblems({ path, node, commands }: Found, kind: string, home = homedir()): string[] {
    const problems: string[] = [];
    // First, since the npm that installs the commands comes with it.
    const badNode = !node.version || older(node.version, NEEDS);
    if (badNode) {
        const has = node.version
            ? `has Node ${node.version.replace(/^v/, '')}`
            : node.file
              ? `finds ${node.file}, which doesn't run there (${node.error})`
              : 'finds no Node';
        problems.push(`a new ${kind} ${has}, and Kronik needs ${NEEDS} or later. Make such a version your default (with nvm: nvm alias default <version>)`);
    }
    const missing = Object.keys(commands).filter((c) => !commands[c].file);
    if (missing.length) {
        const pkgs = missing.map((c) => PACKAGES[c]).join(' ');
        // In ~/.local they belong to no one Node version, so they outlast a
        // change of the default one, and its removal.
        const fix = path.split(delimiter).includes(join(home, '.local/bin'))
            ? `Run: npm install -g --prefix ~/.local ${pkgs}`
            : `Run this in a new ${kind}, and again if you change your default Node version: npm install -g ${pkgs}`;
        problems.push(`a new ${kind} doesn't find ${missing.join(' or ')}, so agents there won't either. ${fix}`);
    }
    // Without a good Node, that is why.
    if (!badNode) {
        for (const { file, error } of Object.values(commands)) {
            if (error) problems.push(`a new ${kind} finds ${file}, but it doesn't run there: ${error}`);
        }
    }
    return problems;
}

/**
 * Check a new tab, if there is something to open one with: only Herdr for now.
 * Returns { problems, hint, ok }, where the hint is how the user can check it
 * without that, which is no problem, and `ok` whether it was checked and is good.
 */
export async function checkNewTab({ timeout = 20_000 } = {}): Promise<{ problems: string[]; hint?: string; ok: boolean }> {
    const names = Object.keys(PACKAGES);
    const opener = herdr.newTabOpener();
    const hint =
        `To check that agents will find ${names.join(' and ')}, run this in a new ${opener?.kind ?? 'terminal'}: ` +
        `${['node', ...names].map((n) => `${n} --version`).join(' && ')}. Node must be ${NEEDS} or later.`;
    if (!opener) return { problems: [], hint, ok: false };
    try {
        const problems = tabProblems(await probe(opener.open, timeout), opener.kind);
        return { problems, ok: !problems.length };
    } catch (e) {
        return { problems: [`couldn't check a new ${opener.kind}: ${messageOf(e)}`], hint, ok: false };
    }
}
