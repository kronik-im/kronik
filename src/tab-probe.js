// Run in a new Herdr tab by new-tab.js, with a Node given by its path since the
// tab may have none: writes what the tab's PATH gives to the file it is named.

import { spawnSync } from 'node:child_process';
import { renameSync, writeFileSync } from 'node:fs';
import { onPath } from './exec.js';

const [out, ...names] = process.argv.slice(2);
const { PATH = '' } = process.env;

/** Where a command is, and the version it gives, or the error it gives instead: { file, version, error }. */
function look(name) {
    const file = onPath(name, PATH);
    if (!file) return { file };
    const r = spawnSync(file, ['--version'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 5000 });
    if (r.status === 0) return { file, version: r.stdout.trim() };
    return { file, error: r.error?.message ?? (r.stderr.trim().split('\n').find((l) => /error/i.test(l)) ?? `exited ${r.status ?? r.signal}`) };
}

const found = { path: PATH, node: look('node'), commands: Object.fromEntries(names.map((n) => [n, look(n)])) };
writeFileSync(`${out}.tmp`, JSON.stringify(found));
renameSync(`${out}.tmp`, out);
