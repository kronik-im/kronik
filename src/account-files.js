// The files converse reads for a workspace: a config per account, and the
// room's spec. What Kronik adds to them, for `kronik setup` and for an account
// made when none is free (see new-accounts.js).

import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { configFile, workspacesOf, writeJson } from './config.js';
import { agentAccounts } from './converse.js';

/** The command was given something it can't use. */
export class SetupUsageError extends Error {
    exit = 2;
}

export const BARE_JID = /^[^@/\s*]+@[^@/\s*]+$/;
// Members only, with the members' JIDs shown to everyone in it, which is how
// the relay tells who wrote.
const ROOM_SETTINGS = {
    persistentroom: true,
    membersonly: true,
    publicroom: false,
    whois: 'anyone',
    passwordprotectedroom: false,
};

export const norm = (jid) => String(jid).trim().toLowerCase();
const isObject = (x) => x !== null && typeof x === 'object' && !Array.isArray(x);
export const domainOf = (jid) => jid.slice(jid.lastIndexOf('@') + 1);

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
                conflicts.push(`"nick" is ${JSON.stringify(config.nick)}, which is taken or isn't 3 to 8 letters, a to z; change it there to one that's free, such as ${JSON.stringify(value)}`);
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
export function readObject(file, check) {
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

export const accountShape = (raw) => {
    for (const key of ['jid', 'owner', 'websocket_url', 'mode', 'nick']) {
        if (raw[key] !== undefined && typeof raw[key] !== 'string') return `"${key}" must be a string`;
    }
    if (raw.jid !== undefined && !BARE_JID.test(norm(raw.jid))) return '"jid" must be a JID such as name@example.org';
    for (const key of ['policy', 'rooms']) if (raw[key] !== undefined && !isObject(raw[key])) return `"${key}" must be an object`;
    const rooms = raw.policy?.rooms;
    if (rooms !== undefined && !(Array.isArray(rooms) && rooms.every((r) => typeof r === 'string'))) return '"policy.rooms" must be a list of rooms';
    return null;
};

export const specShape = (raw) => {
    for (const key of ['settings', 'affiliations']) if (raw[key] !== undefined && !isObject(raw[key])) return `"${key}" must be an object`;
    return Object.values(raw.affiliations ?? {}).every(Array.isArray) ? null : 'each of its "affiliations" must be a list of JIDs';
};

/** The user's own account: the one named, else converse's default, else the only one that isn't an agent's. */
export function userAccount(name, accounts, config) {
    const example = '~/.config/converse/accounts/<name>.json, with your "jid", "websocket_url" and "mode": "as_user"';
    const agents = new Set(workspacesOf(config).flatMap((ws) => agentAccounts(ws, accounts)));
    const isAgents = (a) => agents.has(a.name);
    if (name !== undefined) {
        const account = accounts.find((a) => a.name === name);
        if (!account) throw new Error(`there is no converse account "${name}"; set it up in ${example}`);
        if (isAgents(account)) throw new SetupUsageError(`"${name}" is an agent's account; name your own there: with kronik setup's --as or --invites-as, or as the workspace's "owner_account" or "invite_account" in ${configFile()}`);
        return account;
    }
    // Agents' accounts beside it leave converse without a default. One of a
    // workspace that is no longer listed isn't in the user's own mode either.
    const own = accounts.filter((a) => !isAgents(a) && readObject(a.config, accountShape)?.mode === 'as_user');
    if (!own.length) throw new Error(`your own converse account isn't set up, and it's to own the room; set it up in ${example}`);
    const account = own.find((a) => a.default) ?? (own.length === 1 ? own[0] : null);
    if (!account) throw new SetupUsageError(`which converse account is yours? Name it with --as: ${own.map((a) => a.name).join(', ')}. That is an option of kronik setup, which keeps it as the workspace's "owner_account" in ${configFile()}`);
    return account;
}

/**
 * Whether an account's password is where its daemon looks: in its config, or
 * in the keyring, whose tool's output, the password, is thrown away unread.
 */
export function hasPassword({ password }, jid) {
    if (typeof password === 'string' && password) return true;
    const [cmd, args] =
        process.platform === 'darwin'
            ? ['security', ['find-generic-password', '-s', 'converse', '-a', jid]]
            : ['secret-tool', ['lookup', 'service', 'converse', 'account', jid]];
    return spawnSync(cmd, args, { stdio: 'ignore' }).status === 0;
}

/** Write a JSON file that may be new, and in a new directory, which only the user can read then. */
export function save(file, value) {
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    writeJson(file, value);
}
