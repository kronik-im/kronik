// The relay: one background process that watches every agent's XMPP account
// and types the messages meant for it into its pane, when Herdr shows the
// agent idle. See relay-rules.js for what counts as meant for it.
//
// It is started on demand, the way converse starts its daemon: every plugin
// hook first starts it if it isn't running. Agent status events fire all the
// time, so a relay that died is back within seconds.

import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync, writeSync } from 'node:fs';
import { createInterface } from 'node:readline';
import type { Server } from 'node:net';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as herdr from './herdr.js';
import * as converse from './converse.js';
import { allAgents, paneForAccount, tabsOf, labelsOf, type Agent } from './agents.js';
import { assignRunning } from './accounts.js';
import { stateDir, readState, writeState, loadConfig, runtimeDir, socketPath, type Config } from './config.js';
import { codeOf, isObject, messageOf } from './json.js';
import { relayReason, candidate, senderGone, senderNoMember, formatForPane, type RelayContext } from './relay-rules.js';
import { createHold, type Occupants } from './hold.js';
import { ensureRuns, inRun, runSince, delegatesOf } from './runs.js';
import { enqueue, flush, pending } from './queue.js';
import { handoff, fromAgent, exitCodeFor, type HandoffOptions, type HandoffResult, type Origin } from './handoff.js';
import { recordPresence, describe } from './status.js';
import { breakoutsOf, closeBreakouts } from './breakout.js';
import { composeLabel } from './naming.js';
import { giveTitle, refreshShared } from './titles.js';
import {
    RECONCILE_MS,
    parseRequest,
    listen,
    unlisten,
    isUnsure,
    socketAccounts,
    socketDirs,
    failure,
    type Answer,
    type Params,
    type RelayRequest,
    type Results,
} from './relay-socket.js';

const TICK_MS = 5_000;
const WATCH_RESTART_MS = 5_000;
const SEEN_IDS_KEPT = 500;

const pidFile = () => join(stateDir(), 'relay.pid');
export const logFile = (): string => join(stateDir(), 'relay.log');

function alive(pid: number): boolean {
    try {
        process.kill(pid, 0);
        return true;
    } catch (e) {
        return codeOf(e) === 'EPERM';
    }
}

export function relayPid(): number | null {
    try {
        const pid = Number(readFileSync(pidFile(), 'utf8'));
        return pid && alive(pid) ? pid : null;
    } catch {
        return null;
    }
}

/** Start the relay in the background unless it's running. Returns its pid. */
export function ensureRelay(): number | undefined {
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

export function stopRelay(): number | null {
    const pid = relayPid();
    if (pid) process.kill(pid, 'SIGTERM');
    return pid;
}

// Not console.log: on a full disk, that fails in an event nobody handles, which
// would end the relay.
const log = (msg: string): void => {
    try {
        writeSync(1, `${new Date().toISOString()} ${msg}\n`);
    } catch {
        // Nowhere left to say it.
    }
};

/** Deliver an agent's queued messages, if Herdr shows it idle. */
export function deliverIfIdle(account: string, paneId: string): number {
    if (!pending(account).length) return 0;
    const pane = herdr.getPane(paneId);
    if (pane.agent_status !== 'idle' && pane.agent_status !== 'done') return 0;
    // An agent may go idle before anything else noticed it: its run must start
    // first, which drops the room posts left for an earlier agent.
    if (!inRun(account, paneId)) {
        ensureRuns(allAgents());
        if (!pending(account).length) return 0;
    }
    // The user may be halfway through typing a prompt, which the message
    // would be sent with: wait until they send it or clear it. The relay
    // tries again every few seconds. They can still start typing in the
    // moment between this read and the message going in.
    if (pane.agent === 'claude') {
        const rows = herdr.paneRows(pane) ?? 200;
        const draft = claudeDraft(herdr.readPane(paneId, rows, { ansi: true, source: 'recent' }));
        if (draft !== held.has(account)) {
            log(`${account}: ${draft ? 'holding messages while the user has a draft' : 'draft gone, delivering'}`);
            if (draft) held.add(account);
            else held.delete(account);
        }
        if (draft) return 0;
    }
    return flush(account, (text) => herdr.promptAgent(paneId, text));
}

// The accounts whose messages wait on a draft, to log only the changes.
const held = new Set<string>();

// eslint-disable-next-line no-control-regex
const SGR = /\x1b\[([0-9;]*)m/g;

/**
 * A line's text without its SGR escapes, and without the text drawn dim
 * (SGR 2, until 22 or a reset). Colour arguments (38, 48 and 58, with 5;n or
 * 2;r;g;b) aren't parameters of their own, so a 2 in them isn't dim.
 */
export function undimmed(line: string): string {
    let out = '';
    let dim = false;
    let at = 0;
    for (const m of line.matchAll(SGR)) {
        if (!dim) out += line.slice(at, m.index);
        at = m.index + m[0].length;
        const params = m[1] === '' ? [0] : m[1].split(';').map(Number);
        for (let i = 0; i < params.length; i++) {
            const p = params[i];
            if (p === 38 || p === 48 || p === 58) i += params[i + 1] === 5 ? 2 : params[i + 1] === 2 ? 4 : 1;
            else if (p === 2) dim = true;
            else if (p === 0 || p === 22) dim = false;
        }
    }
    return dim ? out : out + line.slice(at);
}

/**
 * Whether Claude Code's input box, on a screen read with its colours, holds
 * text the user typed: the lines between the last two rules of "─" (the top
 * one may carry a label), past the prompt that starts the first of them ("❯",
 * "!" in bash mode, or ">" in older versions). Dim text is the placeholder
 * ("Try ..."), not the user's. False when there is no such box, so that a
 * screen this doesn't know never holds messages back for good.
 */
export function claudeDraft(screen: string): boolean {
    const lines = screen.split('\n').map((l) => l.replace(/\r$/, ''));
    // Rules on the plain text, since a border may be drawn dim.
    const rules = lines.flatMap((l, i) => (/^─.*─{10,}$/.test(l.replace(SGR, '').trim()) ? [i] : []));
    if (rules.length < 2) return false;
    const [top, bottom] = rules.slice(-2);
    const box = lines.slice(top + 1, bottom).map(undimmed);
    if (!/^\s*[❯!>]/.test(box[0] ?? '')) return false;
    const typed = box.join('\n').replace(/^\s*[❯!>]/, '');
    return typed.trim() !== '';
}

type Asker = Omit<Agent, 'room' | 'owner'>;

// What the relay does for each tab request from `agent`, the asker, with its
// own tab and pane. The title always has the asker's own name.
const TAB_REQUESTS: { [M in keyof Results]: (agent: Asker, params: Params<M>) => Results[M] } = {
    rename: (agent, { label = '' }) => ({ label: giveTitle(agent, composeLabel(agent.nick, label)) }),
    tab: (agent) => describe(agent.tab, agent),
    tabs: (agent) => ({ tabs: labelsOf(agent.workspace.workspace_id) }),
    tab_details: (agent) => ({ tabs: tabsOf(agent.workspace, agent.pane) }),
};

/** The relay's answer to a tab request from the agent running as `account`. */
export function answerTabRequest<M extends keyof Results>(
    account: string,
    method: M,
    params: Params<M>,
    paneFor: (account: string) => Asker | null = paneForAccount,
): Results[M] {
    if (!Object.hasOwn(TAB_REQUESTS, method)) throw new Error(`"${method}" is not a tab request`);
    const agent = paneFor(account);
    if (!agent) throw new Error(`no pane has the account ${account}`);
    return TAB_REQUESTS[method](agent, params);
}

/** What answers a request: Kronik itself, unless told otherwise. */
interface Answerers {
    runHandoff?: (opts: HandoffOptions, from: () => Origin, signal?: AbortSignal) => Promise<unknown>;
    from?: (account: string) => Origin;
    record?: typeof recordPresence;
    tabRequest?: (account: string, method: keyof Results, params: Params<keyof Results>) => unknown;
    signal?: AbortSignal;
}

/**
 * The relay's answer to a request on an account's socket. The account is the
 * asker: the request never says who it's from.
 */
export async function answerRequest(
    account: string,
    line: string,
    { runHandoff = handoff, from = fromAgent, record = recordPresence, tabRequest = answerTabRequest, signal }: Answerers = {},
): Promise<Answer> {
    let req: RelayRequest;
    try {
        req = parseRequest(line);
    } catch (e) {
        return failure(2, messageOf(e));
    }
    try {
        if (req.method === 'presence') {
            record(account, req.params.show, req.params.text ?? '');
            return { ok: true, result: {} };
        }
        if (req.method === 'handoff') return { ok: true, result: await runHandoff(req.params, () => from(account), signal) };
        return { ok: true, result: tabRequest(account, req.method, req.params) };
    } catch (e) {
        return failure(exitCodeFor(e), messageOf(e));
    }
}

/**
 * Keep a socket for every account of every configured workspace, whether or
 * not an agent runs as it yet, since a launcher mounts its directory before
 * the agent starts. `sockets` maps accounts to their servers (null while one
 * starts), and is updated; `onRequest(account, line, signal)` answers a
 * request. A socket that goes is removed, but never its directory.
 */
export async function syncSockets(
    sockets: Map<string, Server | null>,
    accounts: readonly converse.Account[],
    onRequest: (account: string, line: string, signal: AbortSignal) => Promise<Answer>,
    { config = loadConfig(), log = () => {} }: { config?: Config; log?: (text: string) => void } = {},
): Promise<void> {
    const wanted = new Set(socketAccounts(config, accounts));
    for (const account of wanted) {
        const server = sockets.get(account);
        // A socket file something else removed, such as a cleaner of the
        // runtime dir: listen again.
        if (server && !existsSync(socketPath(account))) {
            server.close();
            sockets.delete(account);
            log(`${account}: socket file gone, listening again`);
        }
        if (sockets.has(account)) continue;
        sockets.set(account, null);
        try {
            sockets.set(account, await listen(socketPath(account), (line, signal) => onRequest(account, line, signal)));
            log(`${account}: socket at ${socketPath(account)}`);
        } catch (e) {
            sockets.delete(account);
            log(`${account}: socket: ${messageOf(e)}`);
        }
    }
    for (const [account, server] of sockets) {
        if (wanted.has(account) || server === null || isUnsure(config, account, accounts)) continue;
        unlisten(server, socketPath(account));
        sockets.delete(account);
        log(`${account}: no longer configured, socket removed`);
    }
    // Those a relay that stopped left behind.
    for (const dir of socketDirs(runtimeDir())) {
        if (!wanted.has(dir) && !sockets.has(dir)) unlisten(null, socketPath(dir));
    }
}

/** An agent the relay can pass messages on to. */
type Reachable = Agent & { nick: string; room: string };
const isReachable = (agent: Agent): agent is Reachable => Boolean(agent.nick && agent.room);

/** Run the relay in the foreground, until SIGTERM or Herdr goes away. */
export async function runRelay(): Promise<void> {
    // It goes to the log too: a handoff's warnings, for one. See `log`.
    process.stderr.on('error', () => {});
    // One relay at a time: claim the pid file, or leave it to the other.
    // Two hooks can start a relay at the same moment, so the claim is an
    // exclusive create, not a check and a write.
    mkdirSync(stateDir(), { recursive: true });
    for (let tries = 0; ; tries++) {
        try {
            writeFileSync(pidFile(), String(process.pid), { flag: 'wx' });
            break;
        } catch (e) {
            if (codeOf(e) !== 'EEXIST' || tries > 0) throw e;
            const other = relayPid();
            if (other) {
                log(`relay already running (pid ${other})`);
                return;
            }
            rmSync(pidFile(), { force: true }); // Left by a relay that died.
        }
    }

    const agents = new Map<string, Reachable>(); // by account
    const watchers = new Map<string, ReturnType<typeof converse.watch>>(); // by account
    const ownIds = new Map<string, Set<string>>(); // by account
    const sockets = new Map<string, Server | null>(); // by account, null while it starts
    const jids = new Map<string, string>(); // by account
    const refused = new Set<string>(); // ids of the panes told they get no account
    let handoffs: Promise<unknown> = Promise.resolve();
    let syncing = Promise.resolve();
    let stopping = false;
    let herdrDown = 0;

    // Throws when the history can't be read, so that the message is held.
    const ownIdsFor = (agent: Reachable, replyTo: string | null | undefined): Set<string> => {
        let ids = ownIds.get(agent.account);
        if (replyTo && !ids?.has(replyTo)) {
            ids = converse.ownMessageIds(agent.account, agent.room);
            ownIds.set(agent.account, ids);
        }
        return ids ?? new Set<string>();
    };

    // Ids of the messages already judged, per account. `converse watch` can
    // print a message again after its daemon reconnects, and by then the
    // rules may say otherwise (a new delegate, say), so each message is
    // judged once. Kept in a file, so a restarted relay remembers too.
    const judgedFile = (account: string) => `judged/${account}.json`;
    const judged = (account: string, id: string) => readState<string[]>(judgedFile(account), []).includes(id);
    const setJudged = (account: string, id: string) =>
        writeState(judgedFile(account), [...readState<string[]>(judgedFile(account), []), id].slice(-SEEN_IDS_KEPT));

    const baseCtx = (agent: Reachable): RelayContext => ({
        nick: agent.nick,
        room: agent.room,
        owner: agent.owner,
        breakouts: breakoutsOf(agent.account),
        since: runSince(agent.account),
    });

    const judge = (account: string, msg: converse.Message, occupants?: Occupants) => {
        const agent = agents.get(account);
        // Judged, but still held as the relay stopped.
        if (judged(account, msg.id)) return;
        if (!agent) throw new Error('its agent has gone'); // Held until there is one.
        const ctx = baseCtx(agent);
        if (candidate(msg, ctx) === 'room') {
            ctx.occupants = occupants;
            ctx.ownIds = ownIdsFor(agent, msg.reply_to);
            ctx.delegates = new Set([...delegatesOf(account)].map((a) => jids.get(a)).filter((jid) => jid !== undefined));
        }
        const why = relayReason(msg, ctx);
        const stranger = senderNoMember(msg, ctx);
        if (why) enqueue(account, msg.id, formatForPane(msg, ctx), { postedAt: why === 'dm' ? undefined : msg.time });
        setJudged(account, msg.id);
        if (why) {
            log(`${account}: queued ${msg.id} (${why})`);
            tryDeliver(agent);
        } else if (senderGone(msg, ctx)) {
            log(`${account}: dropped ${msg.id} from ${msg.nick ?? msg.from}, who has left ${msg.conversation}: sender not verified`);
        } else if (stranger) {
            const who = `${msg.nick ?? msg.from}${stranger.jid ? ` (${stranger.jid})` : ''}`;
            log(`${account}: dropped ${msg.id} from ${who} in ${msg.conversation}: not a member (affiliation ${stranger.affiliation ?? 'unknown'})`);
        }
    };

    const hold = createHold({
        lookup: converse.occupants,
        judge,
        drop: (account, msg) => setJudged(account, msg.id),
        active: (account) => !stopping && agents.has(account),
        log,
    });

    const onMessage = (account: string, msg: converse.Message) => {
        const agent = agents.get(account);
        if (!agent || !msg.id || judged(account, msg.id) || hold.has(account, msg.id)) return;
        if (candidate(msg, baseCtx(agent)) === 'room') void hold.add(account, msg);
        else {
            try {
                judge(account, msg);
            } catch (e) {
                log(`${account}: failed on ${msg.id} from ${msg.nick ?? msg.from}, which may be lost: ${messageOf(e)}`);
            }
        }
    };

    const tryDeliver = (agent: Reachable) => {
        try {
            const n = deliverIfIdle(agent.account, agent.pane.pane_id);
            if (n) log(`${agent.account}: delivered ${n} to ${agent.pane.pane_id}`);
        } catch (e) {
            log(`${agent.account}: delivery failed: ${messageOf(e)}`);
        }
    };

    const startWatch = (account: string) => {
        const child = converse.watch(account);
        watchers.set(account, child);
        void hold.resume(account);
        createInterface({ input: child.stdout }).on('line', (line) => {
            try {
                const msg = converse.watchedMessage(line);
                if (msg) onMessage(account, msg);
            } catch (e) {
                log(`${account}: ignored a message: ${messageOf(e)}`);
            }
        });
        child.stderr.on('data', () => {}); // The "watching ..." notice.
        child.on('exit', (code) => {
            if (watchers.get(account) === child) watchers.delete(account);
            hold.forget(account);
            if (stopping || !agents.has(account)) return;
            log(`${account}: watch exited (${code})`);
            // Not for an agent that has gone, whose run the hook ended before
            // it stopped the daemon: a watch would log it in again. Should
            // there be an agent after all, reconcile starts its run and watch.
            setTimeout(() => {
                if (agents.has(account) && !watchers.has(account) && runSince(account) !== null) startWatch(account);
            }, WATCH_RESTART_MS);
        });
        log(`${account}: watching`);
    };

    // One handoff at a time, so that two can't take the same tab. One whose
    // client hung up while it waited in the queue is dropped; one already
    // running finishes, which is why a timed-out client is told it may still
    // start.
    // And one waiting per account, so that one agent can't hold up the rest.
    const waiting = new Set<string>();
    const oneAtATime = (opts: HandoffOptions, from: () => Origin, signal: AbortSignal | undefined, account: string): Promise<HandoffResult> => {
        if (waiting.has(account)) {
            return Promise.reject(new Error('this agent has a handoff waiting already; try again when it is done'));
        }
        waiting.add(account);
        const done = handoffs.then(() => {
            waiting.delete(account);
            if (signal?.aborted) throw new Error('the asker hung up before the handoff started, so it was dropped');
            return handoff(opts, from);
        });
        handoffs = done.catch(() => {});
        return done;
    };
    const onRequest = async (account: string, line: string, signal: AbortSignal) => {
        const runHandoff: Answerers['runHandoff'] = (opts, from, s) => oneAtATime(opts, from, s, account);
        const a = await answerRequest(account, line, { runHandoff, signal });
        const output = a.ok && isObject(a.result) && typeof a.result.output === 'string' ? a.result.output : 'answered';
        const said = a.ok ? output.split('\n')[0] : `refused (${a.error.exit}): ${a.error.message}`;
        log(`${account}: ${said}`);
        return a;
    };

    let live: ReadonlySet<string> = new Set(); // The accounts whose agents run.
    let closing = false;
    const reconcile = () => {
        let current: Agent[];
        const unusable: string[] = []; // The accounts of agents that run, but can't be reached.
        try {
            const accounts = converse.listAccounts();
            // Chained, so that a slow sync can't undo a newer one.
            syncing = syncing.then(() => syncSockets(sockets, accounts, onRequest, { log })).catch((e) => log(`sockets: ${messageOf(e)}`));
            for (const a of accounts) if (a.jid) jids.set(a.name, a.jid.toLowerCase());
            for (const { pane, tab, error, account } of assignRunning({ accounts })) {
                if (account) unusable.push(account);
                if (!refused.has(pane.pane_id)) log(`pane ${pane.pane_id} of tab "${tab.label}" has an agent but no account: ${error.message}`);
                refused.add(pane.pane_id);
            }
            current = allAgents({ accounts });
            // Before any watch prints what an account missed.
            ensureRuns(current);
            herdrDown = 0;
        } catch (e) {
            log(`reconcile: ${messageOf(e)}`);
            if (!herdr.serverUp() && ++herdrDown >= 4) shutdown('Herdr is gone');
            return;
        }
        const seen = new Set<string>();
        for (const agent of current) {
            if (!isReachable(agent)) continue;
            seen.add(agent.account);
            agents.set(agent.account, agent);
            if (!watchers.has(agent.account)) startWatch(agent.account);
        }
        for (const account of agents.keys()) {
            if (seen.has(account)) continue;
            agents.delete(account);
            watchers.get(account)?.kill();
            log(`${account}: no agent any more, stopped watching`);
        }
        try {
            refreshShared(); // Herdr says nothing of an agent it doesn't show.
        } catch (e) {
            log(`titles: ${messageOf(e)}`);
        }
        live = new Set([...seen, ...unusable]);
        if (closing) return;
        closing = true;
        void closeBreakouts({ has: (account) => live.has(account) }, { log })
            .catch((e) => log(`breakouts: ${messageOf(e)}`))
            .finally(() => (closing = false));
    };

    function shutdown(why: string): void {
        if (stopping) return;
        stopping = true;
        log(`stopping: ${why}`);
        for (const child of watchers.values()) child.kill();
        for (const [account, server] of sockets) unlisten(server, socketPath(account));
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
