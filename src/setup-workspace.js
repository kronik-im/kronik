// `kronik setup <workspace> --room <jid> --agents <n>`: everything a workspace
// needs: its entry in Kronik's config, a converse config for each agent's
// account, the room, created and owned by the user's own account, and the
// accounts themselves, registered on the server (see new-accounts.js).
//
// It can be run again at any time. Everything is read and checked before
// anything is written, and only what is missing is added: a value of the
// user's that differs is reported, and stays.

import { existsSync, realpathSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import * as herdr from './herdr.js';
import * as converse from './converse.js';
import { addToWorkspace, addWorkspace, checkWorkspaces, configFile, loadConfig, notSetUp, workspaceConfig, workspacesOf } from './config.js';
import { BARE_JID, SetupUsageError, accountShape, completeAccount, completeSpec, domainOf, hasPassword, norm, readObject, save, specShape, userAccount } from './account-files.js';
import { planNames, takeName } from './names.js';
import { paneOfAccount, unfinishedAccounts } from './accounts.js';
import { finishAccounts, makersFor, markUnfinished } from './new-accounts.js';
import { setupSandbox } from './setup.js';

function jidOption(name, value) {
    const jid = norm(value);
    if (!BARE_JID.test(jid)) throw new SetupUsageError(`${name} takes a JID such as name@example.org, not "${value}"`);
    return jid;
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

/** Read everything and work out what to write. Writes nothing, and throws on what the user has to fix first. */
function plan({ workspace, room, agents: count, as, invitesAs, owner, domain, websocketUrl }) {
    if (process.env.KRONIK_SOCKET || process.env.CONVERSE_SOCKET) {
        throw new Error('this sets up the agents and their room, so run it yourself, in a shell outside any sandbox');
    }
    if (!room || !count) throw new SetupUsageError('setting up the accounts and the room takes both --room <jid> and --agents <n>');
    room = jidOption('--room', room);
    if (!/^[1-9]\d{0,2}$/.test(count)) throw new SetupUsageError(`--agents takes a number of accounts, not "${count}"`);
    if (domain !== undefined && !/^[^@/\s*]+$/.test(domain)) throw new SetupUsageError(`--domain takes a domain such as example.org, not "${domain}"`);
    if (websocketUrl !== undefined && !/^wss?:\/\/\S+$/.test(websocketUrl)) {
        throw new SetupUsageError(`--websocket-url takes a URL such as wss://example.org/ws, not "${websocketUrl}"`);
    }

    const config = loadConfig();
    const key = workspaceKey(workspace, config);
    const has = workspacesOf(config).find((w) => w.label === key)?.room;
    if (has && has !== room) throw new Error(`the room of "${key}" is ${has} in ${configFile()}, not ${room}; change it there, or give that one`);
    // An account's room says whose it is, so two workspaces with one would share their accounts.
    const other = workspacesOf(config).find((w) => w.label !== key && w.room === room);
    if (other) throw new SetupUsageError(`the workspace "${other.label}" has the room ${room} already; give another with --room`);
    const planned = { ...config, workspaces: { ...config.workspaces, [key]: { ...config.workspaces[key], room } } };
    checkWorkspaces(planned);
    const ws = { label: key, room };

    const listed = listAccounts();
    if (Object.hasOwn(config.workspaces, key) && !has) checkRoom(key, ws, listed, planned);
    // An option is kept in the config, for the accounts made later.
    const kept = has ? {} : { room };
    for (const [option, setting, value] of [['--as', 'owner_account', as], ['--invites-as', 'invite_account', invitesAs]]) {
        const has = config.workspaces[key]?.[setting];
        if (value === undefined || value === has) continue;
        if (has !== undefined) throw new Error(`"${key}" has the "${setting}" "${has}" in ${configFile()}, not "${value}"; change it there, or leave out ${option}`);
        userAccount(value, listed, planned);
        kept[setting] = value;
    }
    const user = userAccount(as ?? config.workspaces[key]?.owner_account, listed, planned);
    const userRaw = readObject(user.config, accountShape);
    if (!BARE_JID.test(norm(user.jid ?? ''))) throw new Error(`${user.config} has no valid "jid"; set your own account up first`);
    const userJid = norm(user.jid);

    // Another run needn't repeat whom the agents obey, or where their accounts are.
    const users = [user.name, invitesAs, config.workspaces[key]?.owner_account, config.workspaces[key]?.invite_account];
    const notes = [];
    for (const a of listed) {
        const role = converse.accountRole(ws, a.name, listed);
        if (role) readObject(a.config, accountShape); // Or say what is wrong with it.
        if (users.includes(a.name) || role !== 'unset') continue;
        notes.push(`no agent uses ${a.name}, though it is for ${room}; if it is meant for one, set "mode" to "bot" and "nick" to a name of 3 to 8 letters, a to z, in ${a.config}`);
    }
    const { agents, free } = planNames(planned, listed, (name) => converse.accountConfig(name, listed).nick);
    notes.push(...agents.filter((a) => a.shared).map((a) => `${a.account} shares the name "${a.name}" with another account, so messages may reach the wrong one`));
    const named = new Map(agents.map((a) => [a.account, a.name]));
    // All there are, also past --agents: a members-only room would shut them out.
    const names = converse.agentAccounts(ws, listed);
    while (names.length < Number(count)) {
        const name = takeName(free);
        names.push(name);
        named.set(name, name);
    }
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

    for (const a of accounts) {
        const want = { jid: `${a.name}@${domain}`, owner, websocket_url: websocketUrl, nick: named.get(a.name), room };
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
        listed: Object.hasOwn(config.workspaces, key),
        // Only `kronik setup` on its own, which is about the sandbox, turns it back on.
        sandboxOff: config.workspaces[key]?.sandbox === false,
        kept,
        user,
        // What makes the accounts, or why nothing can.
        makers: (jid) => makersFor({ config: planned, label: key, accounts: listed, jid, as: user.name, invitesAs }),
        room,
        accounts,
        notes,
        spec: { file, raw, ...completeSpec(raw ?? {}, members) },
    };
}

/**
 * Throw when a workspace from before entries had a room is given one that no
 * account is in, while agents' accounts are in a room of no workspace: one of
 * those is likely its own, and it would get new accounts for nothing.
 */
function checkRoom(key, ws, listed, config) {
    if (converse.agentAccounts(ws, listed).length) return;
    const rooms = new Set(workspacesOf(config).map((w) => w.room));
    const left = listed.flatMap(({ name }) => {
        const room = norm(converse.accountConfig(name, listed).room ?? '');
        return room && !rooms.has(room) && converse.accountRole({ room }, name, listed) === 'agent' ? [`${name} (${room})`] : [];
    });
    if (!left.length) return;
    throw new Error(
        `no account is in ${ws.room}, but these are in a room of no workspace: ${left.join(', ')}. If they are for "${key}", give their room; ` +
            `if not, add "room": "${ws.room}" to "${key}" in ${configFile()} and run this again`,
    );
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

function daemonsUp() {
    try {
        return converse.runningDaemons();
    } catch {
        return new Map(); // Can't tell.
    }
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
    const problems = [...p.notes];
    if (!p.listed) {
        addWorkspace(p.key, { room: p.room });
        lines.push(`Added the workspace "${p.key}" to ${configFile()}.`);
    }
    if (Object.keys(p.kept).length) addToWorkspace(p.key, p.kept);
    if (p.listed && p.kept.room) lines.push(`Added the room of "${p.key}" to ${configFile()}.`);
    if (!p.sandboxOff) {
        const sandbox = setupSandbox(p.key);
        if (sandbox.added || sandbox.skillDirs.length) lines.push(...sandboxLines(sandbox));
    }

    // Before their configs are there for an agent to be given.
    const marked = unfinishedAccounts();
    const running = daemonsUp();
    // One whose daemon runs has a password, though the keyring may be locked now.
    const lacks = (a) => !running.has(a.name) && !hasPassword(a.config, a.jid);
    // One that was there and lacks it is most likely registered, and stays in use.
    const create = p.accounts.filter((a) => !a.raw && !marked.has(a.name) && lacks(a));
    const unregistered = p.accounts.filter((a) => marked.has(a.name) || create.includes(a)).map((a) => a.name);
    const unsure = p.accounts.filter((a) => a.raw && !marked.has(a.name) && lacks(a)).map((a) => a.name);
    markUnfinished(create);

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

    let byHand = unregistered;
    if (ok && unregistered.length) {
        try {
            const r = await finishAccounts(unregistered, p.makers(p.accounts.find((a) => a.name === unregistered[0]).jid));
            byHand = r.left;
            if (r.done.length) lines.push(`Registered ${r.done.join(', ')}. Each password is in your keyring.`);
            problems.push(...r.errors.map((e) => `not every account could be registered: ${e}`));
        } catch (e) {
            problems.push(`the accounts couldn't be registered: ${e.message}`);
        }
    }

    if (unsure.length) {
        problems.push(`found no password for ${unsure.join(', ')}, which is fine if your keyring is locked. One that isn't registered yet needs: converse accounts register --account <name>`);
    }

    const { restarted, left } = restartDaemons(p.accounts, changed);
    if (restarted.length) lines.push(`Restarted the converse daemons of ${restarted.join(', ')}, to read their configs.`);
    if (!lines.length && ok && !byHand.length && !unsure.length) lines.push(`${left.length ? 'Nothing to write' : 'Nothing to change'}: "${p.key}", its ${p.accounts.length} accounts and ${p.room} are set up.`);
    const there = p.accounts.filter((a) => a.raw && !a.added.length).length;
    if (there && lines.length && there < p.accounts.length) lines.push(`${there} of the ${p.accounts.length} account configs were there already.`);

    if (left.length) {
        lines.push('', 'Restart these converse daemons when their agents are idle, to read their configs:');
        lines.push(...left.map((n) => `  converse daemon stop --account ${n}`));
    }
    if (byHand.length) {
        lines.push('', 'No agent gets these accounts until they are registered. Fix what is wrong and run this again, or register each by hand, with an invite if the server wants one, and then run this again:');
        lines.push(...byHand.map((n) => `  converse accounts register --account ${n}`));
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
