#!/usr/bin/env node
// Runs the CLI (src/cli.ts) as `npm run build` compiled it. This file isn't
// compiled itself, so its path, which Herdr's manifest, npm's link and the
// sandbox go by, is there in every checkout.
import { readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const src = join(root, 'src');
const modified = (file) => statSync(file, { throwIfNoEntry: false })?.mtimeMs;

const built = modified(join(root, 'dist/cli.js'));
if (built === undefined) {
    console.error(`kronik: not built yet. In ${root}, run: npm install --include=dev && npm run build`);
    process.exit(1);
}
// Only a checkout has src/. Its build may be from before a pull or an edit.
// Not an error: a file can be newer and the same, as after switching branches.
try {
    if (modified(src) && readdirSync(src, { recursive: true }).some((f) => /\.[jt]s$/.test(f) && modified(join(src, f)) > built)) {
        console.error(`kronik: running an old build, as src/ has changed since. In ${root}, run: npm install --include=dev && npm run build`);
    }
} catch {
    // It can't be read, or is changing right now: run what is built.
}
await import(new URL('../dist/cli.js', import.meta.url).href);
