// The relay: one background process that watches every agent's XMPP account
// and types the messages meant for it into its pane, when Herdr shows the
// agent idle. See relay-rules.js for what counts as meant for it.
//
// It is started on demand, the way converse starts its daemon: every plugin
// hook first starts it if it isn't running. Agent status events fire all the
// time, so a relay that died is back within seconds.

import { spawn } from 'node:child_process';
import { openSync, readFileSync, writeFileSync, rmSync, mkdirSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as herdr from './herdr.js';
import * as converse from './converse.js';
import { allAgents } from './agents.js';
import { stateDir, readState, writeState } from './config.js';
import { relayReason, formatForPane } from './relay-rules.js';
import { enqueue, flush, pending } from './queue.js';

const TICK_MS = 5_000;
const RECONCILE_MS = 15_000;
const OCCUPANTS_TTL_MS = 60_000;
const WATCH_RESTART_MS = 5_000;
const SEEN_IDS_KEPT = 500;

const pidFile = () => join(stateDir(), 'relay.pid');
export const logFile = () => join(stateDir(), 'relay.log');

function alive(pid) {
    try {
        process.kill(pid, 0);
        return true;
    } catch (e) {
        return e.code === 'EPERM';
    }
}

export function relayPid() {
    try {
        const pid = Number(readFileSync(pidFile(), 'utf8'));
        return pid && alive(pid) ? pid : null;
    } catch {
        return null;
    }
}

/** Start the relay in the background unless it's running. Returns its pid. */
export function ensureRelay() {
    const running = relayPid();
    if (running) return running;
    mkdirSync(stateDir(), { recursive: true });
    const out = openSync(logFile(), 'a');
    const bin = join(dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'kronik.js');
    const child = spawn(process.execPath, [bin, 'relay', 'run'], {
        detached: true,
        stdio: ['ignore', out, out],
        env: process.env,
    });
    child.unref();
    return child.pid;
}

export function stopRelay() {
    const pid = relayPid();
    if (pid) process.kill(pid, 'SIGTERM');
    return pid;
}

const log = (msg) => console.log(`${new Date().toISOString()} ${msg}`);

/** Deliver an agent's queued messages, if Herdr shows it idle. */
export function deliverIfIdle(account, paneId) {
    if (!pending(account).length) return 0;
    const status = herdr.getPane(paneId).agent_status;
    if (status !== 'idle' && status !== 'done') return 0;
    return flush(account, (text) => herdr.promptAgent(paneId, text));
}

/** Run the relay in the foreground, until SIGTERM or Herdr goes away. */
export async function runRelay() {
    // One relay at a time: claim the pid file, or leave it to the other.
    // Two hooks can start a relay at the same moment, so the claim is an
    // exclusive create, not a check and a write.
    mkdirSync(stateDir(), { recursive: true });
    for (let tries = 0; ; tries++) {
        try {
            writeFileSync(pidFile(), String(process.pid), { flag: 'wx' });
            break;
        } catch (e) {
            if (e.code !== 'EEXIST' || tries > 0) throw e;
            const other = relayPid();
            if (other) {
                log(`relay already running (pid ${other})`);
                return;
            }
            rmSync(pidFile(), { force: true }); // Left by a relay that died.
        }
    }

    const agents = new Map(); // account -> agent
    const watchers = new Map(); // account -> child
    const occupants = new Map(); // account -> { at, map }
    const ownIds = new Map(); // account -> Set
    let stopping = false;
    let herdrDown = 0;

    const occupantsFor = (agent, nick) => {
        let c = occupants.get(agent.account);
        if (!c || Date.now() - c.at > OCCUPANTS_TTL_MS || (nick && !c.map.has(nick))) {
            try {
                c = { at: Date.now(), map: converse.occupants(agent.account, agent.room) };
                occupants.set(agent.account, c);
            } catch (e) {
                log(`${agent.account}: occupants: ${e.message}`);
                return c?.map ?? new Map();
            }
        }
        return c.map;
    };

    const ownIdsFor = (agent, replyTo) => {
        let ids = ownIds.get(agent.account);
        if (replyTo && !ids?.has(replyTo)) {
            try {
                ids = converse.ownMessageIds(agent.account, agent.room);
                ownIds.set(agent.account, ids);
            } catch (e) {
                log(`${agent.account}: history: ${e.message}`);
            }
        }
        return ids ?? new Set();
    };

    // Ids of the messages already judged, per account. `converse watch` can
    // print a message again after its daemon reconnects, and by then the
    // rules may say otherwise (a new delegate, say), so each message is
    // judged once. Kept in a file, so a restarted relay remembers too.
    const judged = (account, id) => {
        const file = `judged/${account}.json`;
        const ids = readState(file, []);
        if (ids.includes(id)) return true;
        ids.push(id);
        writeState(file, ids.slice(-SEEN_IDS_KEPT));
        return false;
    };

    const onMessage = (account, msg) => {
        const agent = agents.get(account);
        if (!agent || !msg.id || judged(account, msg.id)) return;
        const ctx = {
            nick: agent.nick,
            room: agent.room,
            owner: agent.owner,
            occupants: occupantsFor(agent, msg.nick),
            ownIds: ownIdsFor(agent, msg.reply_to),
            delegates: new Set(readState('handoffs.json', {})[account] ?? []),
        };
        const why = relayReason(msg, ctx);
        if (!why) return;
        enqueue(account, msg.id, formatForPane(msg, ctx));
        log(`${account}: queued ${msg.id} (${why})`);
        tryDeliver(agent);
    };

    const tryDeliver = (agent) => {
        try {
            const n = deliverIfIdle(agent.account, agent.pane.pane_id);
            if (n) log(`${agent.account}: delivered ${n} to ${agent.pane.pane_id}`);
        } catch (e) {
            log(`${agent.account}: delivery failed: ${e.message}`);
        }
    };

    const startWatch = (account) => {
        const child = converse.watch(account);
        watchers.set(account, child);
        createInterface({ input: child.stdout }).on('line', (line) => {
            let ev;
            try {
                ev = JSON.parse(line);
            } catch {
                return;
            }
            if (ev.type === 'message' && ev.message) onMessage(account, ev.message);
        });
        child.stderr.on('data', () => {}); // The "watching ..." notice.
        child.on('exit', (code) => {
            if (watchers.get(account) === child) watchers.delete(account);
            if (stopping || !agents.has(account)) return;
            log(`${account}: watch exited (${code}), restarting`);
            setTimeout(() => agents.has(account) && !watchers.has(account) && startWatch(account), WATCH_RESTART_MS);
        });
        log(`${account}: watching`);
    };

    const reconcile = () => {
        let current;
        try {
            current = allAgents();
            herdrDown = 0;
        } catch (e) {
            log(`reconcile: ${e.message}`);
            if (!herdr.serverUp() && ++herdrDown >= 4) shutdown('Herdr is gone');
            return;
        }
        const seen = new Set();
        for (const agent of current) {
            if (!agent.room) continue;
            seen.add(agent.account);
            agents.set(agent.account, agent);
            if (!watchers.has(agent.account)) startWatch(agent.account);
        }
        for (const account of [...agents.keys()]) {
            if (seen.has(account)) continue;
            agents.delete(account);
            watchers.get(account)?.kill();
            log(`${account}: no agent any more, stopped watching`);
        }
    };

    function shutdown(why) {
        if (stopping) return;
        stopping = true;
        log(`stopping: ${why}`);
        for (const child of watchers.values()) child.kill();
        try {
            if (Number(readFileSync(pidFile(), 'utf8')) === process.pid) rmSync(pidFile());
        } catch {
            // Gone already.
        }
        process.exit(0);
    }
    process.on('SIGTERM', () => shutdown('SIGTERM'));
    process.on('SIGINT', () => shutdown('SIGINT'));

    log(`relay started (pid ${process.pid})`);
    reconcile();
    setInterval(reconcile, RECONCILE_MS);
    setInterval(() => agents.forEach(tryDeliver), TICK_MS);
    await new Promise(() => {});
}
