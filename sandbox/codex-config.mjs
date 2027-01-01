// node codex-config.mjs <host's config.toml> <sandbox's config.toml> [<another sandbox's>...]
//
// Make a sandboxed Codex's config.toml from the host's. Codex saves what the
// user answers there, so a sandboxed one gets a copy that it can write, and
// nothing in the copy ever goes back.
//
// Of the copy that was there, only the answers stay on which folders and hooks
// are trusted: Codex would ask again at every launch, and a handed off agent
// would sit there. Those given in the other sandboxes named, which are of the
// same workspace, count too, the last one given first. The host's own answers
// come before all of them.
//
// sqlite_home is left out: Codex's databases, with the queue of prompts among
// them, are the sandbox's own, and this would go before CODEX_SQLITE_HOME.

import { closeSync, constants, fstatSync, openSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { randomBytes } from 'node:crypto';

const MAX_BYTES = 1 << 20;
const BARE = /[\w-]+/y;
const BASIC = /"(?:[^"\\\x00-\x08\x0a-\x1f\x7f]|\\.)*"/y;
const LITERAL = /'[^'\x00-\x08\x0a-\x1f\x7f]*'/y;
const LONG = /"""(?:[^\\]|\\[^])*?"""(?:"{1,2}(?!"))?|'''[^]*?'''(?:'{1,2}(?!'))?/y;
const SPACE = /[ \t]*/y;
const LINE_END = /[ \t]*(?:#[^\n]*)?(?:\r?\n|$)/y;
const BLANK = /(?:[ \t\r\n]|#[^\n]*)+/y;
const OTHER = /[^\s#,[\]{}"']+(?: \d[\d:.]*[^\s#,[\]{}]*)?/y; // Numbers, dates (which may have a space) and booleans.
const ESCAPES = { b: '\b', t: '\t', n: '\n', f: '\f', r: '\r', e: '\x1b', '"': '"', '\\': '\\' };

/** The text of a basic string, without its quotes. Throws on an escape that TOML doesn't have. */
const unescape = (text) =>
    text.replace(/\\(?:u([\da-fA-F]{4})|U([\da-fA-F]{8})|x([\da-fA-F]{2})|(.))/g, (all, u, U, x, one) => {
        if (one !== undefined && !Object.hasOwn(ESCAPES, one)) throw new Error(`bad escape ${all}`);
        return one !== undefined ? ESCAPES[one] : String.fromCodePoint(parseInt(u ?? U ?? x, 16));
    });

/**
 * The statements of a TOML file, each with where it starts and ends, and with
 * the path of what it sets, which goes on from that of its table:
 * { kind: 'table' | 'tables' | 'value', table, key, value, start, end }. A value
 * is given when it's a plain string or a boolean. `ok` is false when it isn't
 * TOML, and then those before the error are given.
 */
function parse(text) {
    let at = text.startsWith('\uFEFF') ? 1 : 0;
    const found = [];
    const take = (pattern) => {
        pattern.lastIndex = at;
        const match = pattern.exec(text)?.[0];
        if (match !== undefined) at += match.length;
        return match;
    };
    const need = (pattern) => {
        const match = take(pattern);
        if (match === undefined) throw new Error(`not TOML at ${at}`);
        return match;
    };
    const string = () => {
        const basic = take(BASIC);
        return basic === undefined ? take(LITERAL)?.slice(1, -1) : unescape(basic.slice(1, -1));
    };
    const long = () => {
        if (!text.startsWith('"""', at) && !text.startsWith("'''", at)) return false;
        need(LONG);
        return true;
    };
    const key = () => {
        const path = [];
        do {
            take(SPACE);
            path.push(string() ?? need(BARE));
            take(SPACE);
        } while (take(/\./y));
        return path;
    };
    const value = () => {
        if (long()) return undefined;
        const plain = string();
        if (plain !== undefined) return plain;
        if (!/[[{]/.test(text[at] ?? '')) {
            const other = need(OTHER);
            return other === 'true' ? true : other === 'false' ? false : undefined;
        }
        // An array or an inline table: only where it ends matters.
        for (let depth = 0; ;) {
            if (take(/[[{]/y)) depth++;
            else if (take(/[\]}]/y)) {
                if (--depth === 0) return undefined;
            } else if (take(BLANK) === undefined && !long() && take(BASIC) === undefined && take(LITERAL) === undefined) need(/[^"'[\]{}#\s]+/y);
        }
    };
    let table = [];
    try {
        while (at < text.length) {
            const start = at;
            take(SPACE);
            if (/[#\r\n]|^$/.test(text[at] ?? '')) {
                need(LINE_END);
                continue;
            }
            const open = take(/\[\[?/y);
            if (open) {
                table = key();
                need(open === '[' ? /\]/y : /\]\]/y);
                need(LINE_END);
                found.push({ kind: open === '[' ? 'table' : 'tables', table, key: [], start, end: at });
            } else {
                const name = key();
                need(/=[ \t]*/y);
                const set = value();
                need(LINE_END);
                found.push({ kind: 'value', table, key: name, value: set, start, end: at });
            }
        }
        return { ok: true, found };
    } catch {
        return { ok: false, found };
    }
}

// Where the answers are: [projects."<folder>"] and [hooks.state."<hook>"].
const ANSWERS = [['projects'], ['hooks', 'state']];
// An agent can write its copy, so only these are taken from it, and only what
// Codex can read: one that it refuses would stop it in every sandbox.
const isString = (value) => typeof value === 'string';
const FIELDS = {
    projects: { trust_level: (value) => value === 'trusted' || value === 'untrusted' },
    hooks: { trusted_hash: isString, trusted_content_hash: isString, enabled: (value) => typeof value === 'boolean' },
};
const startsWith = (path, start) => start.every((name, i) => path[i] === name);
/** As TOML. A JSON string is one too, but for DEL. */
const quoted = (value) => JSON.stringify(value).replaceAll('\x7f', '\\u007f');

/** The answers in a config.toml: for each, the path of its table, and its fields. */
function answers(text) {
    const found = new Map();
    for (const { kind, table: start, key, value } of parse(text).found) {
        // First, as an agent can have made it long, with many values.
        if (kind !== 'value' || start.length + key.length > 4) continue;
        const table = [...start, ...key];
        const field = table.pop();
        if (!ANSWERS.some((top) => table.length === top.length + 1 && startsWith(table, top))) continue;
        if (!Object.hasOwn(FIELDS[table[0]], field) || !FIELDS[table[0]][field](value)) continue;
        // Half a character, which TOML can't have.
        if (![table.at(-1), String(value)].every((s) => Buffer.from(s).toString() === s)) continue;
        const id = JSON.stringify(table);
        if (!found.has(id)) found.set(id, { table, fields: new Map() });
        found.get(id).fields.set(field, value);
    }
    return found;
}

/**
 * The host's config.toml with the answers in `copies`, of which the first that
 * has one counts. What makes it larger than we read is left out, and last of
 * all what `own`, the sandbox's own copy, has an answer to.
 */
export function refresh(host, copies, own = '') {
    const parsed = parse(host);
    const found = parsed.found.map(({ table, key, ...rest }) => ({ ...rest, path: [...table, ...key] }));
    // To what isn't TOML nothing is added: Codex says what is wrong with it.
    const all = new Map(parsed.ok ? [...answers(own).keys()].map((id) => [id, null]) : []);
    for (const copy of parsed.ok ? copies : []) for (const [id, answer] of answers(copy)) if (!all.get(id)) all.set(id, answer);
    let out = host;
    for (const { kind, path, start, end } of [...found].reverse()) {
        if (kind === 'value' && path.length === 1 && path[0] === 'sqlite_home') out = out.slice(0, start) + out.slice(end);
    }
    out = out.trim();
    let size = Buffer.byteLength(out) + 1;
    for (const { table, fields } of [...all.values()].filter(Boolean)) {
        // The host has it, or has something there that can't get a table added.
        if (found.some(({ kind, path }) => startsWith(path, table) || (kind !== 'table' && startsWith(table, path)))) continue;
        let text = `\n\n[${table.slice(0, -1).join('.')}.${quoted(table.at(-1))}]`;
        for (const [name, value] of fields) text += `\n${name} = ${quoted(value)}`;
        if (size + Buffer.byteLength(text) > MAX_BYTES) continue;
        size += Buffer.byteLength(text);
        out += text;
    }
    return `${out.trimStart()}\n`;
}

/** What is in a copy, and when that was written. Never through a link: an agent can write it. */
function read(file) {
    let fd;
    try {
        fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        const stat = fstatSync(fd);
        return stat.isFile() && stat.size <= MAX_BYTES ? { text: readFileSync(fd, 'utf8'), at: stat.mtimeMs } : { text: '', at: 0 };
    } catch {
        return { text: '', at: 0 };
    } finally {
        if (fd !== undefined) closeSync(fd);
    }
}

function main([hostFile, copyFile, ...others]) {
    let host = '';
    try {
        host = readFileSync(hostFile, 'utf8');
    } catch (e) {
        if (e.code !== 'ENOENT') console.error(`WARNING: can't read ${hostFile} (${e.message}); the sandbox starts without what is in it.`);
    }
    // The last answer counts: a hook that has changed since was asked about again.
    const own = read(copyFile);
    // An agent can set the time too, but not to go before all others for good. It
    // can still forge an answer, which only counts in sandboxes.
    const now = Date.now();
    const at = (copy) => (copy.at > now ? 0 : copy.at);
    const copies = [own, ...others.map(read)].sort((a, b) => at(b) - at(a));
    const text = refresh(
        host,
        copies.map((copy) => copy.text),
        own.text,
    );
    // Beside the directory the agent has, and then in place of what is there.
    const tmp = `${dirname(copyFile)}.config-${randomBytes(6).toString('hex')}`;
    writeFileSync(tmp, text, { mode: 0o600, flag: 'wx' });
    try {
        renameSync(tmp, copyFile);
    } catch {
        // An agent made a directory of it, which may not let itself be removed.
        renameSync(copyFile, `${copyFile}.bad-${randomBytes(6).toString('hex')}`);
        renameSync(tmp, copyFile);
    }
}

if (import.meta.main ?? process.argv[1]?.endsWith('codex-config.mjs')) main(process.argv.slice(2));
