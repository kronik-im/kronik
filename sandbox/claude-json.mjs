// node claude-json.mjs <host's .claude.json> <sandbox's copy> [<trusted dir>...]
//
// Bring the sandbox's own .claude.json up to date with the host's. Claude
// writes its state there as it runs, and reads from it which MCP servers to
// start and which folders to trust, so a sandboxed one gets a copy, and
// nothing in the copy ever goes back.
//
// The host's values win, except in a project's entry, where the sandbox keeps
// its own (a folder trusted there, say). MCP servers and the login are the
// host's alone: one that is gone there goes here too. The dirs named, which
// the launcher gives Claude with --add-dir, are trusted in the copy: Claude
// would ask about each at every launch, and a handed off agent would sit there.

import { closeSync, constants, ftruncateSync, openSync, readFileSync, rmSync, writeSync } from 'node:fs';

const HOST_ONLY = ['mcpServers', 'oauthAccount', 'primaryApiKey'];
const PROJECT_HOST_ONLY = ['mcpServers', 'mcpContextUris', 'enabledMcpjsonServers', 'disabledMcpjsonServers', 'enableAllProjectMcpServers'];

const object = (x) => (x && typeof x === 'object' && !Array.isArray(x) ? x : {});

/** `over` on top of `under`, with `keys` as `host` has them, or not at all. */
function combine(under, over, host, keys) {
    const out = { ...object(under), ...object(over) };
    for (const k of keys) {
        if (Object.hasOwn(object(host), k)) out[k] = host[k];
        else delete out[k];
    }
    return out;
}

export function refresh(host, copy, trusted = []) {
    const out = combine(copy, host, host, HOST_ONLY);
    const [theirs, ours] = [object(object(host).projects), object(object(copy).projects)];
    const paths = new Set([...Object.keys(theirs), ...Object.keys(ours)]);
    const project = (p, from) => (Object.hasOwn(from, p) ? from[p] : {});
    out.projects = Object.fromEntries(
        [...paths].map((p) => [p, combine(project(p, theirs), project(p, ours), project(p, theirs), PROJECT_HOST_ONLY)]),
    );
    for (const dir of trusted) out.projects[dir] = { ...out.projects[dir], hasTrustDialogAccepted: true };
    return out;
}

function main([hostFile, copyFile, ...trusted]) {
    let host = {};
    try {
        host = JSON.parse(readFileSync(hostFile, 'utf8'));
    } catch (e) {
        if (e.code !== 'ENOENT') console.error(`WARNING: can't read ${hostFile} (${e.message.split('\n')[0]}); the sandbox starts without what is in it.`);
    }
    // Written in place: without flock, a running agent of the same workspace
    // may have this very file mounted. Never through a link.
    const open = () => openSync(copyFile, constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW, 0o600);
    let fd;
    try {
        fd = open();
    } catch (e) {
        if (e.code !== 'ELOOP') throw e;
        rmSync(copyFile);
        fd = open();
    }
    const old = readFileSync(fd, 'utf8');
    let copy = {};
    try {
        copy = JSON.parse(old);
    } catch {
        // New, or an agent's doing.
    }
    const text = `${JSON.stringify(refresh(host, copy, trusted), null, 2)}\n`;
    if (text !== old) {
        ftruncateSync(fd);
        writeSync(fd, text, 0);
    }
    closeSync(fd);
}

if (import.meta.main ?? process.argv[1]?.endsWith('claude-json.mjs')) main(process.argv.slice(2));
