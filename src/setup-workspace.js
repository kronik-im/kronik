// `kronik setup <workspace> --room <jid> --tabs <n>`: everything a workspace
// needs but its agents' accounts on the server: its entry in Kronik's config,
// a converse config for each account, and the room, created and owned by the
// user's own account.
//
// It can be run again at any time. Everything is read and checked before
// anything is written, and only what is missing is added: a value of the
// user's that differs is reported, and stays.

import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import * as herdr from './herdr.js';
import * as converse from './converse.js';
import { addWorkspace, configFile, loadConfig, notSetUp, workspaceConfig, writeJson } from './config.js';
import { accountNumber, accountsOf } from './naming.js';
import { planNames } from './names.js';
import { paneOfAccount } from './accounts.js';
import { setupSandbox } from './setup.js';

/** The command was given something it can't use. */
export class SetupUsageError extends Error {
    exit = 2;
}

const BARE_JID = /^[^@/\s*]+@[^@/\s*]+$/;
// What converse takes as an account's name, less the "-tab-N".
const PREFIX = /^[a-z0-9][a-z0-9._-]{0,50}$/;

// Members only, with the members' JIDs shown to everyone in it, which is how
// the relay tells who wrote.
const ROOM_SETTINGS = {
    persistentroom: true,
    membersonly: true,
    publicroom: false,
    whois: 'anyone',
    passwordprotectedroom: false,
};

const norm = (jid) => String(jid).trim().toLowerCase();
const isObject = (x) => x !== null && typeof x === 'object' && !Array.isArray(x);
const domainOf = (jid) => jid.slice(jid.lastIndexOf('@') + 1);

function jidOption(name, value) {
    const jid = norm(value);
    if (!BARE_JID.test(jid)) throw new SetupUsageError(`${name} takes a JID such as name@example.org, not "${value}"`);
    return jid;
}

/** The pattern that lets agents into the breakout rooms of a workspace room (see breakout.js). */
const breakoutPattern = (room) => room.replace('@', '-*@');

/** Whether an entry of policy.rooms, a room or a pattern, lets in all that `wanted` does. */
function covers(entry, wanted) {
    const star = entry.indexOf('*@');
    if (star < 0) return entry === wanted;
    return domainOf(entry) === domainOf(wanted) && wanted.split('@')[0].replace(/\*$/, '').startsWith(entry.slice(0, star));
}

/**
 * An agent account's config with what it lacks added. Pure: returns
 * { config, added, conflicts }, the last two as lists of text. `want` is
 * { jid, owner, websocket_url, nick, room }. The config may hold a password,
 * so only the values of the settings checked here are ever quoted.
 */
export function completeAccount(raw, want) {
    const config = structuredClone(raw);
    const added = [];
    const conflicts = [];
    const need = (key, value) => {
        if (value === undefined) return;
        if (config[key] === undefined || (key === 'nick' && !config.nick.trim())) {
            config[key] = value;
            added.push(key);
        } else if (key === 'nick') {
            // The one planned is another only if this one won't do.
            if (config.nick.trim() !== value) {
                conflicts.push(`"nick" is ${JSON.stringify(config.nick)}, which is taken or isn't 3 to 8 letters, a to z; replace it with: kronik names --assign`);
            }
        } else if (norm(config[key]) !== norm(value)) {
            conflicts.push(`"${key}" is ${JSON.stringify(config[key])}, not ${JSON.stringify(value)}`);
        }
    };
    need('jid', want.jid);
    need('owner', want.owner);
    need('websocket_url', want.websocket_url);
    // Without it, an agent's posts are drafts for the owner to send.
    need('mode', 'bot');
    need('nick', want.nick);

    // The daemon is in this room from its start, with no client asking.
    config.rooms ??= {};
    if (!Object.keys(config.rooms).some((r) => norm(r) === want.room)) {
        config.rooms[want.room] = {};
        added.push('rooms');
    }

    config.policy ??= {};
    const listed = (config.policy.rooms ??= []);
    for (const [entry, there] of [
        [want.room, listed.some((r) => norm(r) === want.room)],
        [breakoutPattern(want.room), listed.some((r) => covers(norm(r), breakoutPattern(want.room)))],
    ]) {
        if (there) continue;
        listed.push(entry);
        added.push(`${entry} in policy.rooms`);
    }
    const first = listed.find((r) => !r.includes('*'));
    if (norm(first) !== want.room) conflicts.push(`its workspace room, the first in "policy.rooms", is ${first}, not ${want.room}`);
    if (config.policy.presence === undefined) {
        config.policy.presence = true;
        added.push('policy.presence');
    } else if (config.policy.presence !== true) {
        conflicts.push('"policy.presence" is off, which the status bridge needs');
    }
    return { config, added, conflicts };
}

const settingText = (value) => (value === '1' ? 'true' : value === '0' ? 'false' : String(value));

/** The same for a room's spec, with the JIDs that are to be its members. */
export function completeSpec(raw, members) {
    const spec = structuredClone(raw);
    const added = [];
    const conflicts = [];
    spec.settings ??= {};
    for (const [name, value] of Object.entries(ROOM_SETTINGS)) {
        if (spec.settings[name] === undefined) {
            spec.settings[name] = value;
            added.push(name);
        } else if (settingText(spec.settings[name]) !== String(value)) {
            conflicts.push(`"${name}" is ${JSON.stringify(spec.settings[name])}, not ${JSON.stringify(value)}`);
        }
    }
    spec.affiliations ??= {};
    const has = (list, jid) => (spec.affiliations[list] ?? []).some((j) => norm(j) === jid);
    for (const jid of members) {
        if (has('outcast', jid)) conflicts.push(`${jid} is banned`);
        else if (!['owner', 'admin', 'member'].some((list) => has(list, jid))) {
            (spec.affiliations.member ??= []).push(jid);
            added.push(jid);
        }
    }
    return { spec, added, conflicts };
}

/** A JSON file's object, or null when there is no file. `check` returns what is wrong with its shape, if anything. */
function readObject(file, check) {
    let raw;
    try {
        raw = JSON.parse(readFileSync(file, 'utf8'));
    } catch (e) {
        if (e.code === 'ENOENT') return null;
        // The parser's message quotes the file, which may hold a password.
        throw new Error(e instanceof SyntaxError ? `${file} is not valid JSON; fix it first` : e.message);
    }
    const wrong = isObject(raw) ? check(raw) : 'it must hold an object';
    if (wrong) throw new Error(`${file} can't be used: ${wrong}`);
    return raw;
}

const accountShape = (raw) => {
    for (const key of ['jid', 'owner', 'websocket_url', 'mode', 'nick']) {
        if (raw[key] !== undefined && typeof raw[key] !== 'string') return `"${key}" must be a string`;
    }
    if (raw.jid !== undefined && !BARE_JID.test(norm(raw.jid))) return '"jid" must be a JID such as name@example.org';
    for (const key of ['policy', 'rooms']) if (raw[key] !== undefined && !isObject(raw[key])) return `"${key}" must be an object`;
    const rooms = raw.policy?.rooms;
    if (rooms !== undefined && !(Array.isArray(rooms) && rooms.every((r) => typeof r === 'string'))) return '"policy.rooms" must be a list of rooms';
    return null;
};

const specShape = (raw) => {
    for (const key of ['settings', 'affiliations']) if (raw[key] !== undefined && !isObject(raw[key])) return `"${key}" must be an object`;
    return Object.values(raw.affiliations ?? {}).every(Array.isArray) ? null : 'each of its "affiliations" must be a list of JIDs';
};

/** The user's own account: the one named, else converse's default, else the only one that isn't an agent's. */
function userAccount(name, accounts, prefixes) {
    const example = '~/.config/converse/accounts/<name>.json, with your "jid", "websocket_url" and "mode": "as_user"';
    const isAgents = (a) => prefixes.some((p) => accountNumber(p, a.name) !== null);
    if (name !== undefined) {
        const account = accounts.find((a) => a.name === name);
        if (!account) throw new Error(`there is no converse account "${name}"; set it up in ${example}`);
        if (isAgents(account)) throw new SetupUsageError(`"${name}" is an agent's account; name your own with --as`);
        return account;
    }
    // Agents' accounts beside it leave converse without a default. One of a
    // workspace that is no longer listed isn't in the user's own mode either.
    const own = accounts.filter((a) => !isAgents(a) && readObject(a.config, accountShape)?.mode === 'as_user');
    if (!own.length) throw new Error(`your own converse account isn't set up, and it's to own the room; set it up in ${example}`);
    const account = own.find((a) => a.default) ?? (own.length === 1 ? own[0] : null);
    if (!account) throw new SetupUsageError(`which converse account is yours? Name it with --as: ${own.map((a) => a.name).join(', ')}`);
    return account;
}

function listAccounts() {
    try {
        return converse.listAccounts();
    } catch (e) {
        if (/ENOENT/.test(e.message)) throw new Error('converse is not installed; get it with: npm install -g @converse/cli');
        throw e;
    }
}

/** The workspace's config entry: the one named, else that of this Herdr workspace, which needn't have one yet. */
function workspaceKey(name, config) {
    if (name !== undefined) return name;
    const id = herdr.ownWorkspaceId();
    if (!id) throw new SetupUsageError('not in a Herdr workspace: name the workspace to set up, by its Herdr label');
    const workspace = herdr.getWorkspace(id);
    const ws = workspaceConfig(config, workspace);
    // Listed, but by the label another workspace had when it took the entry.
    if (!ws && Object.hasOwn(config.workspaces, workspace.label)) throw new Error(notSetUp(config, workspace));
    return ws?.label ?? workspace.label;
}

/** The workspace's account prefix. Two workspaces with the same one would share their accounts. */
function prefixFor(key, wanted, config) {
    const prefixOf = (k) => config.workspaces[k]?.account_prefix ?? k.toLowerCase();
    const listed = Object.hasOwn(config.workspaces, key);
    if (listed && wanted !== undefined && wanted !== prefixOf(key)) {
        throw new Error(`"${key}" has the account prefix "${prefixOf(key)}" in ${configFile()}, not "${wanted}"; change it there, or leave out --prefix`);
    }
    const prefix = listed ? prefixOf(key) : (wanted ?? key.toLowerCase());
    if (!PREFIX.test(prefix)) {
        throw new SetupUsageError(`"${prefix}" can't start the names of XMPP accounts; give a --prefix of lowercase letters, digits, ".", "_" and "-"`);
    }
    const other = Object.keys(config.workspaces).find((k) => k !== key && prefixOf(k) === prefix);
    if (other) throw new SetupUsageError(`the workspace "${other}" has the account prefix "${prefix}" already; give another with --prefix`);
    return prefix;
}

/**
 * Whether an account's password is where its daemon looks: in its config, or
 * in the keyring, whose tool's output, the password, is thrown away unread.
 */
function hasPassword({ password }, jid) {
    if (typeof password === 'string' && password) return true;
    const [cmd, args] =
        process.platform === 'darwin'
            ? ['security', ['find-generic-password', '-s', 'converse', '-a', jid]]
            : ['secret-tool', ['lookup', 'service', 'converse', 'account', jid]];
    return spawnSync(cmd, args, { stdio: 'ignore' }).status === 0;
}

/** Read everything and work out what to write. Writes nothing, and throws on what the user has to fix first. */
function plan({ workspace, room, tabs, as, owner, domain, websocketUrl, prefix: wantedPrefix }) {
    if (process.env.KRONIK_SOCKET || process.env.CONVERSE_SOCKET) {
        throw new Error('this sets up the agents and their room, so run it yourself, in a shell outside any sandbox');
    }
    if (!room || !tabs) throw new SetupUsageError('setting up the accounts and the room takes both --room <jid> and --tabs <n>');
    room = jidOption('--room', room);
    if (!/^[1-9]\d{0,2}$/.test(tabs)) throw new SetupUsageError(`--tabs takes a number of accounts, not "${tabs}"`);
    if (domain !== undefined && !/^[^@/\s*]+$/.test(domain)) throw new SetupUsageError(`--domain takes a domain such as example.org, not "${domain}"`);
    if (websocketUrl !== undefined && !/^wss?:\/\/\S+$/.test(websocketUrl)) {
        throw new SetupUsageError(`--websocket-url takes a URL such as wss://example.org/ws, not "${websocketUrl}"`);
    }

    const config = loadConfig();
    const key = workspaceKey(workspace, config);
    const prefix = prefixFor(key, wantedPrefix, config);
    const planned = { ...config, workspaces: { ...config.workspaces, [key]: { ...config.workspaces[key], account_prefix: prefix } } };

    const listed = listAccounts();
    const prefixes = Object.entries(planned.workspaces).map(([k, ws]) => ws?.account_prefix ?? k.toLowerCase());
    const user = userAccount(as, listed, prefixes);
    const userRaw = readObject(user.config, accountShape);
    if (!BARE_JID.test(norm(user.jid ?? ''))) throw new Error(`${user.config} has no valid "jid"; set your own account up first`);
    const userJid = norm(user.jid);

    // Another run needn't repeat whom the agents obey, or where their accounts are.
    const names = Array.from({ length: Number(tabs) }, (_, i) => `${prefix}-tab-${i + 1}`);
    // Those past --tabs are the workspace's too, and a members-only room would shut them out.
    names.push(...accountsOf(prefix, listed.map((a) => a.name)).filter((n) => !names.includes(n)));
    const dir = dirname(user.config);
    const accounts = names.map((name) => {
        const link = join(dir, `${name}.json`);
        const file = existsSync(link) ? realpathSync(link) : link;
        return { name, file, raw: readObject(file, accountShape) };
    });
    owner = owner === undefined ? norm(accounts.find((a) => a.raw?.owner)?.raw.owner ?? userRaw.owner ?? userJid) : jidOption('--owner', owner);
    const known = accounts.find((a) => a.raw?.jid)?.raw;
    domain = norm(domain ?? domainOf(known?.jid ?? userJid));
    if (websocketUrl === undefined) {
        const like = [known, userRaw].find((c) => c?.jid && norm(domainOf(c.jid)) === domain);
        if (!like) throw new SetupUsageError(`the agents' accounts are on ${domain}, and yours isn't; give that server's --websocket-url`);
        websocketUrl = like.websocket_url;
    }

    const missing = names.filter((n) => !listed.some((a) => a.name === n)).map((name) => ({ name, config: null }));
    const named = planNames(planned, [...listed, ...missing], (name) => {
        const own = accounts.find((a) => a.name === name);
        return own ? (own.raw?.nick?.trim() ?? null) : (converse.accountConfig(name, listed)?.nick ?? null);
    });
    for (const a of accounts) {
        const nick = named.find((n) => n.account === a.name).name;
        const want = { jid: `${a.name}@${domain}`, owner, websocket_url: websocketUrl, nick, room };
        Object.assign(a, completeAccount(a.raw ?? {}, want));
        // An account that has another JID joins the room as that one.
        a.jid = norm(a.config.jid);
    }
    if (accounts.some((a) => a.jid === owner)) throw new SetupUsageError(`the owner can't be ${owner}, an agent's own account; give your JID with --owner`);

    const link = join(dirname(dir), 'rooms', `${room}.json`);
    const file = existsSync(link) ? realpathSync(link) : link;
    const raw = readObject(file, specShape);
    const members = [...accounts.map((a) => a.jid), owner].filter((jid) => jid !== userJid);
    return {
        key,
        prefix,
        listed: Object.hasOwn(config.workspaces, key),
        // Only `kronik setup` on its own, which is about the sandbox, turns it back on.
        sandboxOff: config.workspaces[key]?.sandbox === false,
        user,
        room,
        accounts,
        spec: { file, raw, ...completeSpec(raw ?? {}, members) },
    };
}

/** Write a JSON file that may be new, and in a new directory, which only the user can read then. */
function save(file, value) {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    writeJson(file, value);
}

/**
 * A daemon reads its config only when it starts. Of the daemons of these
 * accounts that started before their config was last written, by this run or
 * an earlier one, restart those whose agent Herdr shows idle, and return the
 * others. `changed` has the names of the accounts this run wrote.
 */
function restartDaemons(accounts, changed) {
    let stale = changed;
    let panes = [];
    try {
        const started = converse.runningDaemons();
        stale = accounts.filter((a) => started.has(a.name) && !(statSync(a.file).mtimeMs <= started.get(a.name))).map((a) => a.name);
        if (stale.length) panes = herdr.listPanes();
    } catch {
        // Can't tell: leave them to the user.
    }
    const restarted = [];
    for (const name of stale) {
        const pane = panes.find((p) => p.pane_id === paneOfAccount(name));
        if (!pane?.agent || !['idle', 'done'].includes(pane.agent_status)) continue;
        try {
            converse.stopDaemon(name);
            converse.startDaemon(name);
            restarted.push(name);
        } catch {
            // Among those left.
        }
    }
    return { restarted, left: stale.filter((n) => !restarted.includes(n)) };
}

/** Create the room, or bring one that exists in line with its spec. Returns { lines, problems }. */
function setUpRoom(user, room) {
    let r = converse.createRoomFromSpec(user, room);
    const { created } = r;
    if (!created) r = converse.applyRoomSpec(user, room);
    const lines = [];
    if (created) lines.push(`Created the room ${room}, owned by "${user}", with ${r.affiliations.length} members.`);
    else if (r.affiliations.length) lines.push(`Gave an affiliation in ${room} to ${r.affiliations.map((g) => `${g.jid} (${g.affiliation})`).join(', ')}.`);
    for (const c of r.changes ?? []) lines.push(`Changed ${c.name} of ${room} from ${JSON.stringify(c.from)} to ${JSON.stringify(c.to)}.`);
    const problems = r.kept
        .filter((k) => k.affiliation === 'outcast')
        .map((k) => `${k.jid} is banned from ${room}; lift that with: converse rooms config set ${room} --unban ${k.jid} --account ${user}`);
    return { lines, problems };
}

/**
 * Set a workspace up. Returns { lines, problems, ok }: what was done and what
 * is left to do, what the user should look at, and whether the room is set up.
 */
export async function setupWorkspace(opts) {
    const p = plan(opts);
    await converse.connected(p.user.name);

    const lines = [];
    const problems = [];
    if (!p.listed) {
        addWorkspace(p.key, p.prefix === p.key.toLowerCase() ? {} : { account_prefix: p.prefix });
        lines.push(`Added the workspace "${p.key}" to ${configFile()}.`);
    }
    if (!p.sandboxOff) {
        const sandbox = setupSandbox(p.key);
        if (sandbox.added || sandbox.skillDirs.length) lines.push(...sandboxLines(sandbox));
    }

    const changed = [];
    for (const a of p.accounts) {
        if (a.added.length) save(a.file, a.config);
        if (a.raw && a.added.length) {
            changed.push(a.name);
            lines.push(`Added to ${a.file}: ${a.added.join(', ')}.`);
        }
        problems.push(...a.conflicts.map((c) => `${a.file} was left as it is where it differs: ${c}`));
    }
    const fresh = p.accounts.filter((a) => !a.raw);
    if (fresh.length) lines.push(`Wrote converse configs in ${dirname(fresh[0].file)} for ${fresh.map((a) => `${a.name} (${a.config.nick})`).join(', ')}.`);
    if (p.spec.added.length) {
        save(p.spec.file, p.spec.spec);
        lines.push(p.spec.raw ? `Added to ${p.spec.file}: ${p.spec.added.join(', ')}.` : `Wrote the room's settings and members to ${p.spec.file}.`);
    }
    problems.push(...p.spec.conflicts.map((c) => `${p.spec.file} was left as it is where it differs: ${c}`));

    let ok = true;
    try {
        const r = setUpRoom(p.user.name, p.room);
        lines.push(...r.lines);
        problems.push(...r.problems);
    } catch (e) {
        ok = false;
        const why = e.status === 10 ? `"${p.user.name}" doesn't own it, or may not create it` : e.message;
        problems.push(`the room ${p.room} isn't set up: ${why}. Once that's fixed, run this again`);
    }

    const { restarted, left } = restartDaemons(p.accounts, changed);
    if (restarted.length) lines.push(`Restarted the converse daemons of ${restarted.join(', ')}, to read their configs.`);
    if (!lines.length && ok) lines.push(`${left.length ? 'Nothing to write' : 'Nothing to change'}: "${p.key}", its ${p.accounts.length} accounts and ${p.room} are set up.`);
    const there = p.accounts.filter((a) => a.raw && !a.added.length).length;
    if (there && lines.length && there < p.accounts.length) lines.push(`${there} of the ${p.accounts.length} account configs were there already.`);

    if (left.length) {
        lines.push('', 'Restart these converse daemons when their agents are idle, to read their configs:');
        lines.push(...left.map((n) => `  converse daemon stop --account ${n}`));
    }
    const unregistered = p.accounts.filter((a) => !hasPassword(a.config, a.jid));
    if (unregistered.length) {
        lines.push('', 'These accounts have no password yet. Register each, which makes one up and keeps it in your keyring:');
        lines.push(...unregistered.map((a) => `  converse accounts register --account ${a.name}`));
    }
    return { lines, problems, ok };
}

/** What `kronik setup` says about a sandbox block (see setupSandbox). */
export function sandboxLines(r) {
    const lines = [
        r.added
            ? `Gave "${r.workspace}" a sandbox block in ${r.file}: its handed off agents start with \`kronik sandbox\`. Add its directories and opt-ins there.`
            : `"${r.workspace}" has a sandbox block in ${r.file} already.`,
    ];
    if (r.skillDirs.length) {
        lines.push(`Its skill_dirs are where your skill links lead. Check them, since agents can read all of each:\n${r.skillDirs.map((d) => `  ${d}`).join('\n')}`);
    }
    if (r.launcher) lines.push(`Its launcher, ${r.launcher}, still goes first: remove it from the entry to use the sandbox.`);
    return lines;
}
