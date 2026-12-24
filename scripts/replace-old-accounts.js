#!/usr/bin/env node
// One-off: replaces the agents' accounts that aren't named after their agents,
// such as kronik-tab-3, with ones that are: worf, as worf@example.org. An XMPP
// account can't be renamed. Not part of the package, and gone once the old
// accounts are replaced (#43).
//
//   node scripts/replace-old-accounts.js [--dry-run] [--only <account>]
//
// The new account is made and finished first, and only then is the old one's
// config moved to replaced-accounts/, beside accounts/. What was begun is
// recorded, replaced/<account>.json, so running it again after a failure goes
// on where it stopped. converse can't take a member off a room's list, nor
// delete an account, so it prints the commands for that.
//
// It acts as the user's own accounts, so the user runs it, outside any sandbox.

import { existsSync, mkdirSync, renameSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { parseArgs } from 'node:util';
import { AccountBusyError, pickAccount, reserveAccount, unfinishedAccounts } from '../src/accounts.js';
import { accountShape, domainOf, norm, readObject, save, specShape } from '../src/account-files.js';
import { loadConfig, noRoom, readRecords, recordFile, workspacesOf, writeState } from '../src/config.js';
import * as converse from '../src/converse.js';
import { planNames } from '../src/names.js';
import { finishAccounts, makersFor, markUnfinished } from '../src/new-accounts.js';

const REPLACED = 'replaced';
// ejabberd's registration_timeout, the wait between two registrations, is 30 s on kronik.im.
const REGISTRATION_WAIT_MS = Number(process.env.REGISTRATION_WAIT_MS ?? 31_000);
const RETRIES = 3;

/** What stops an account from being replaced now, or null. */
function inTheWay(account, ws, accounts) {
    try {
        pickAccount(null, { ws, accounts, only: account });
        return null;
    } catch (e) {
        return e instanceof AccountBusyError ? 'its agent is running, or started in the last two minutes: close it first' : e.message;
    }
}

/**
 * What to replace, by workspace: [{ label, room, inviter, owner, problem,
 * replace }], with `replace` a list of { from, name, fromJid, toJid, config,
 * spec, daemon, renames, problem }: the account `from` becomes `name`, and with
 * `renames` only its config does. A `problem` has to be solved first. `spec` is the room's spec file, if it lists the account.
 * Changes nothing.
 */
function plan({ only } = {}) {
    const config = loadConfig();
    const accounts = converse.listAccounts();
    const { agents } = planNames(config, accounts, (a) => converse.accountConfig(a, accounts).nick);
    const running = converse.runningDaemons();
    const begun = new Map(readRecords(REPLACED));
    return workspacesOf(config).flatMap((ws) => {
        const w = { ...ws, replace: [] };
        if (!ws.room) return [{ ...w, problem: noRoom(ws.label) }];
        for (const { account: from, name, shared } of agents.filter((a) => a.workspace === ws.label)) {
            const file = accounts.find((a) => a.name === from).config;
            const raw = readObject(file, accountShape);
            const fromJid = norm(raw.jid ?? '');
            const toJid = `${name}@${domainOf(fromJid)}`;
            if ((from === name && fromJid === toJid) || (only && only !== from)) continue;
            const r = { from, name, fromJid, toJid, config: file, daemon: running.has(from), renames: fromJid === toJid };
            const spec = join(dirname(dirname(file)), 'rooms', `${ws.room}.json`);
            const listed = Object.values(readObject(spec, specShape)?.affiliations ?? {}).flat();
            if (listed.some((jid) => norm(jid) === fromJid)) r.spec = spec;
            // An earlier run made the new account, or began to.
            const goesOn = begun.get(from)?.toJid === toJid;
            const isNew = (a) => goesOn && a.name === name && norm(a.jid ?? '') === toJid;
            const holder = accounts.find((a) => a.name !== from && !isNew(a) && (a.name === name || (a.jid && norm(a.jid) === toJid)));
            const twins = agents.some((a) => a.name === name && a.account !== from && !isNew(accounts.find((x) => x.name === a.account)));
            if (!fromJid) r.problem = `${file} has no "jid"`;
            // Its config is where the new one's goes.
            else if (from === name) {
                r.problem =
                    inTheWay(from, ws, accounts) ??
                    `its config has the new name already, but its address is ${fromJid}: first run "converse daemon stop --account ${name}", and rename ${file} to old-${name}.json`;
            }
            else if (goesOn ? twins : shared) r.problem = `another account has the name "${name}" too: change the "nick" of one`;
            else if (holder) r.problem = `the converse account "${holder.name}" has that name or address already`;
            else r.problem = inTheWay(from, ws, accounts);
            w.replace.push(r);
        }
        const users = [config.workspaces[ws.label].owner_account, config.workspaces[ws.label].invite_account];
        // Nobody can say what such an account's new name is.
        for (const { name: from, config: file } of accounts) {
            if ((only && only !== from) || users.includes(from) || converse.accountRole(ws, from, accounts) !== 'unset') continue;
            w.replace.push({ from, problem: `it is for ${ws.room}, but no agent's: set "mode" to "bot" and "nick" to a name of 3 to 8 letters, a to z, in ${file}` });
        }
        if (!w.replace.length) return [];
        const first = w.replace.find((r) => registers(r) && !r.problem);
        try {
            if (first) Object.assign(w, makersFor({ config, label: ws.label, accounts, jid: first.toJid }));
        } catch (e) {
            w.problem = e.message;
        }
        return [w];
    });
}

/** Whether a new account has to be registered: not if only the config's name is wrong. */
const registers = (r) => Boolean(r.name) && !r.renames;

const plural = (n, what) => `${n} ${what}${n === 1 ? '' : 's'}`;

function describe({ label, room, inviter, owner, problem, replace }) {
    const lines = [`${label}: ${plural(replace.length, 'account')} to replace`];
    if (problem) lines.push(`  Can't start: ${problem}`);
    else if (replace.some(registers)) lines.push(`  Takes ${plural(replace.filter(registers).length, 'invite')}${inviter ? `, made as "${inviter}"` : ''}`);
    for (const r of replace) {
        lines.push('', `  ${r.from} -> ${r.name ?? '?'}`);
        if (r.problem) {
            lines.push(`    Can't replace it yet: ${r.problem}`);
            continue;
        }
        if (r.daemon) lines.push('    Stop its daemon');
        if (r.renames) {
            lines.push(`    Rename ${r.config} to ${r.name}.json: its address is right already`);
            continue;
        }
        lines.push(
            `    Move ${r.config} away`,
            `    Register ${r.toJid}`,
            `    Make it a member of ${room}${owner ? `, as "${owner}"` : ''}`,
            `    Take ${r.fromJid} off that room's member list${r.spec ? ` and out of ${r.spec}` : ''}`,
            `    Delete ${r.fromJid} from the server`,
        );
    }
    return lines;
}

/** Do all of it for one account, or what is left to do. */
async function replace({ from, name, fromJid, toJid, config: old, spec, renames }, { label, room, owner, inviter }) {
    // No agent gets the old one while this is at work on it.
    const hold = reserveAccount({ ws: { label, room }, accounts: converse.listAccounts(), only: from });
    try {
        const file = join(dirname(old), `${name}.json`);
        if (renames) {
            if (existsSync(file)) throw new Error(`${file} is there already`);
            await converse.stop(from);
            renameSync(old, file);
            return;
        }
        writeState(recordFile(REPLACED, from), { name, room, fromJid, toJid });
        if (!existsSync(file)) {
            markUnfinished([{ name, file }]);
            const { password, ...raw } = readObject(old, accountShape);
            save(file, { ...raw, jid: toJid, nick: name });
        }
        // Both would go by the same nick in the room.
        await converse.stop(from);
        if (unfinishedAccounts().has(name)) {
            const { done, errors } = await finishAccounts([name], { owner, inviter });
            if (!done.length) throw new Error(errors[0] ?? `another process is at work on ${name}`);
        }
        if (spec) {
            const { affiliations, ...rest } = readObject(spec, specShape);
            const renamed = Object.entries(affiliations).map(([as, jids]) => [as, [...new Set(jids.map((jid) => (norm(jid) === fromJid ? toJid : jid)))]]);
            save(spec, { ...rest, affiliations: Object.fromEntries(renamed) });
        }
        const away = join(dirname(dirname(old)), 'replaced-accounts');
        mkdirSync(away, { recursive: true, mode: 0o700 });
        renameSync(old, join(away, `${from}.json`));
    } finally {
        hold.release();
    }
}

/** The same, waiting when the server wants more time between two registrations. */
async function replaceSlowly(r, w) {
    for (let tries = 1; ; tries++) {
        try {
            return await replace(r, w);
        } catch (e) {
            if (tries > RETRIES || !/so quickly/i.test(e.message)) throw e;
        }
        await new Promise((resolve) => setTimeout(resolve, REGISTRATION_WAIT_MS));
    }
}

/** The commands that remove the old accounts replaced so far, by this run and earlier ones. */
function cleanUp() {
    const accounts = converse.listAccounts();
    // Never the address of an account that is still in use, whatever a record says.
    const inUse = (from, r) => accounts.some((a) => a.name === from || norm(a.jid ?? '') === r.fromJid);
    const gone = readRecords(REPLACED).filter(([from, r]) => !inUse(from, r)).map(([, r]) => r);
    if (!gone.length) return [];
    const parts = (jid) => jid.split('@').join(' ');
    return [
        'Remove the old accounts from the server, with these commands there:',
        ...gone.map((r) => `  ejabberdctl set_room_affiliation ${parts(r.room)} ${parts(r.fromJid)} none`),
        ...gone.map((r) => `  ejabberdctl unregister ${parts(r.fromJid)}`),
        ...(process.platform === 'linux' ? ['And their passwords from your keyring, here:', ...gone.map((r) => `  secret-tool clear service converse account ${r.fromJid}`)] : []),
    ];
}

async function run(workspaces) {
    let failed = 0;
    for (const w of workspaces) {
        if (w.problem) {
            console.error(`${w.label}: can't start: ${w.problem}`);
            failed++;
            continue;
        }
        for (const r of w.replace) {
            try {
                if (r.problem) throw new Error(r.problem);
                await replaceSlowly(r, w);
                console.log(`${r.from} -> ${r.name}, as ${r.toJid}`);
            } catch (e) {
                console.error(`${r.from}: not replaced: ${e.message}`);
                failed++;
                // What isn't wrong with this account alone would fail for the others too.
                if (!r.problem && !unfinishedAccounts().get(r.name)?.stuck) return failed;
            }
        }
    }
    return failed;
}

try {
    const { values } = parseArgs({ options: { 'dry-run': { type: 'boolean' }, only: { type: 'string' } } });
    if (process.env.KRONIK_SOCKET || process.env.CONVERSE_SOCKET) throw new Error('run it yourself, in a shell outside any sandbox');
    const workspaces = plan({ only: values.only }).filter((w) => !values.only || w.replace.length);
    if (values.only && !workspaces.length) throw new Error(`there is no account ${values.only} to replace`);
    const problems = workspaces.some((w) => w.problem || w.replace.some((r) => r.problem));
    if (!workspaces.length) console.log("Every agent's account is named after it: there is nothing to replace.");
    else if (values['dry-run']) {
        const total = workspaces.reduce((n, w) => n + w.replace.length, 0);
        const invites = workspaces.reduce((n, w) => n + w.replace.filter(registers).length, 0);
        console.log([
            ...workspaces.flatMap((w) => [...describe(w), '']),
            `In all, ${plural(total, 'account')} to replace, with ${plural(invites, 'invite')}. The server's max_invites must leave room for them: used ones count for good.`,
            'This was a dry run: nothing was changed.',
        ].join('\n'));
    }
    if (values['dry-run']) {
        if (problems) process.exitCode = 1;
    } else {
        if (await run(workspaces)) {
            console.error("Solve that and run this again: it goes on where it stopped. Until then, start no agents and don't run kronik setup: either could take an account that is half replaced.");
            process.exitCode = 1;
        }
        for (const line of cleanUp()) console.log(line);
    }
} catch (e) {
    console.error(`replace-old-accounts: ${e.message}`);
    process.exitCode = 1;
}
