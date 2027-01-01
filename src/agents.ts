// From a seat to the agent in it: its name, XMPP account, room and owner. For
// seats and their hosts, see host.ts.

import * as converse from './converse.js';
import { loadConfig, workspaceSettings, type Config, type WorkspaceSettings } from './config.js';
import type { Host, Seat } from './host.js';
import { hostNamed, requireHost, survey, type Survey } from './hosts.js';
import { agentName } from './naming.js';
import {
    accountAt,
    assignAccount,
    hasAccount,
    hasUnseenAgent,
    holdAccount,
    hostOfAccount,
    noteUnsandboxed,
    type Sandboxed,
    runningIn,
    sandboxedIn,
    seatOfAccount,
    startAt,
} from './accounts.js';
import { repoOf } from './paths.js';
import { processes, type Process } from './processes.js';

type Accounts = readonly converse.Account[];

/** An agent in its seat. */
export interface Agent {
    seat: Seat;
    ws: WorkspaceSettings;
    nick: string | null;
    account: string;
    room: string | null;
    owner: string | null;
}

/** The same with what its own process needs to know. */
export interface SeatedAgent extends Agent {
    restrictedDir: string | null;
    fromEnv: boolean;
}

interface LookupOptions {
    config?: Config;
    accounts?: Accounts;
}

interface SeatOptions extends LookupOptions {
    assign?: boolean;
    start?: { pid: number; name?: string | null };
}

/** An agent of a tab, for `kronik tabs --json`. */
export interface TabAgent {
    name: string | null;
    account: string | null;
    own: boolean;
    title: string | null;
    state: string | null;
    /** Null when that isn't known, or it has exited. */
    sandboxed: Sandboxed;
    repo: string | null;
}

export interface TabDetails {
    tab: string;
    label: string;
    own: boolean;
    agents: TabAgent[];
}

const nameOf = (account: string, cfg: converse.AccountConfig | null) => agentName(account, cfg?.nick);

/** The seat with this key. Throws when it has gone. */
export function seatAt(host: Host, key: string): Seat {
    const seat = host.seat(key);
    if (!seat) throw new Error(`${host.title} has no pane ${key} any more`);
    return seat;
}

/**
 * The agent in a seat, or null when Kronik doesn't apply: the workspace isn't
 * configured, or the seat has no account. With `assign`, for an agent that
 * starts or runs in the seat, a seat that has none gets one, and the one it has
 * is held for the agent as if it just started: only use it for an agent. With
 * `start`, { pid, name }, that process is becoming an agent there now (see
 * startAt), and the seat gets the workspace's agent called `name`, if
 * there is one: throws AccountBusyError when that runs in another seat.
 */
export function agentAt(host: Host, asked: string, { config = loadConfig(), accounts, assign = false, start }: SeatOptions = {}): SeatedAgent | null {
    // A process may know its seat by an old key: from here on, only what the
    // host says counts.
    const seat = seatAt(host, asked);
    const { key } = seat;
    const workspace = host.workspaceOf(config, seat).key;
    if (workspace === null) return null;
    const ws = workspaceSettings(config, workspace);
    if (!hasAccount(key) && !assign && !start) return null;
    accounts ??= converse.visibleAccounts();
    let account = accountAt(key, ws, accounts);
    if (!account && !assign && !start) return null;
    // An agent with only its daemon's socket sees no accounts: it keeps its own.
    if (start && accounts.length) {
        const only = start.name ? accountNamed(start.name, { ws, accounts }) : null;
        account = startAt(key, { host: host.name, ws, accounts, only, pid: start.pid });
    } else if (assign && (!account || accounts.length)) {
        const known = accounts.some((a) => a.name === account);
        if (!account || !known || !stillHeld(key, account)) account = assignAccount(key, { host: host.name, ws, accounts });
    }
    const cfg = account ? converse.accountConfig(account, accounts) : null;
    if (!account || !cfg) return null;
    // An agent in no sandbox may be the one that starts this one.
    if (start) noteOwnProcess(host, key, account);
    return {
        seat,
        ws,
        nick: nameOf(account, cfg),
        account,
        room: cfg.room,
        owner: cfg.owner,
        restrictedDir: cfg.restrictedDir ?? null,
        fromEnv: Boolean(cfg.fromEnv),
    };
}

/**
 * The agent in this process's own seat, or null as above. With `assign`, for
 * a command that an agent runs: one the user typed at a prompt is for the agent
 * the host says it speaks for, and gives that seat no account. Else the agent runs
 * this itself, so it is noted that no sandbox keeps it from Kronik's state.
 */
export function ownAgent({ assign = false, ...opts }: SeatOptions = {}): SeatedAgent | null {
    const host = requireHost();
    if (!assign) return agentAt(host, host.ownKey(), opts);
    const { key, agent } = host.speaker();
    const found = agentAt(host, key, { assign: agent, ...opts });
    if (agent && found) noteOwnProcess(host, found.seat.key, found.account);
    return found;
}

function noteOwnProcess(host: Host, key: string, account: string): void {
    try {
        noteUnsandboxed(key, account, host.rootPid(key));
    } catch {
        // The host can't say, or the state can't be written: it stays unknown.
    }
}

function stillHeld(key: string, account: string): boolean {
    try {
        return holdAccount(key, account);
    } catch {
        return true; // A state dir this agent can't write: it keeps its account.
    }
}

/**
 * The account of a workspace's agent, by its name, or null. Throws when none
 * has it but an account's config can't be read, since it may be that one.
 */
export function accountNamed(name: string, { ws, accounts }: { ws: Pick<WorkspaceSettings, 'room'>; accounts: Accounts }): string | null {
    let unread: unknown = null;
    for (const { name: a } of accounts) {
        try {
            const cfg = converse.accountConfig(a, accounts);
            if (converse.accountRole(ws, a, accounts) === 'agent' && nameOf(a, cfg) === name) return a;
        } catch (e) {
            unread ??= e;
        }
    }
    if (unread) throw unread;
    return null;
}

/**
 * Every agent in the configured workspaces: the seats with an account that
 * their host sees an agent in. Those of a host that can't be reached are left
 * out: `now` tells which.
 */
export function allAgents({ config = loadConfig(), accounts = converse.listAccounts(), now = survey() }: LookupOptions & { now?: Survey } = {}): Agent[] {
    const names = new Set(accounts.map((a) => a.name));
    const out: Agent[] = [];
    for (const { seat, workspace } of runningIn(config, now)) {
        const ws = workspaceSettings(config, workspace);
        const account = accountAt(seat.key, ws, accounts);
        if (!account || !names.has(account)) continue;
        const cfg = converse.accountConfig(account, accounts);
        if (cfg) out.push({ seat, ws, nick: nameOf(account, cfg), account, room: cfg.room, owner: cfg.owner });
    }
    return out;
}

/**
 * Every tab of the workspace that `asker`, the asking agent's seat, is in, for
 * `kronik tabs --json`, with the agents of its seats. A seat keeps its name and
 * account after its agent exits, but then has no `state` (what its host says
 * the agent does, or "unknown" for one the host doesn't show) and no `repo`.
 * `name` is null too when the account's config can't be read. Sandboxed agents
 * see all of this, so add nothing they shouldn't learn of another tab.
 */
export function tabsOf(host: Host, asker: Seat, { config = loadConfig(), accounts }: LookupOptions = {}): TabDetails[] {
    const workspace = host.workspaceOf(config, asker).key;
    const ws = workspace === null ? null : workspaceSettings(config, workspace);
    const known = accounts ?? (ws ? converse.visibleAccounts() : []);
    const seats = host.seats().seats.filter((s) => s.area === asker.area);
    let all: ReadonlyMap<number, Process> = new Map();
    try {
        all = processes();
    } catch {
        // Then it isn't known who is sandboxed.
    }
    const agentOf = (seat: Seat): TabAgent | null => {
        let account = ws && accountAt(seat.key, ws, known);
        // Accounts that can be read and lack this one mean it's gone.
        if (known.length && !known.some((a) => a.name === account)) account = null;
        if (!account && !seat.agent) return null;
        const running = seat.agent || hasUnseenAgent(seat);
        const name = account && nameIfReadable(account, known);
        return {
            name,
            account,
            own: seat.key === asker.key,
            title: host.givenTitle(seat.key, name),
            state: running ? (seat.state ?? 'unknown') : null,
            sandboxed: running ? sandboxedIn(seat.key, { all }) : null,
            repo: running ? repoOf(seat.cwd) : null,
        };
    };
    return host.views(asker.area).map((view) => ({
        tab: view.id,
        label: view.title,
        own: view.id === asker.view,
        agents: seats
            .filter((s) => s.view === view.id)
            .map(agentOf)
            .filter((a) => a !== null),
    }));
}

/** An agent's name, or null when its account's config can't be read: one bad config mustn't hide every tab. */
export function nameIfReadable(account: string, accounts: Accounts): string | null {
    try {
        const cfg = converse.accountConfig(account, accounts);
        // From the environment, an account comes without its name.
        return cfg && !cfg.fromEnv ? nameOf(account, cfg) : null;
    } catch {
        return null;
    }
}

/**
 * The agent running as an account, or null: the asker on its relay socket.
 * Throws when its host can't be reached.
 */
export function agentForAccount(account: string, opts: LookupOptions = {}): Agent | null {
    const now = survey();
    const agent = allAgents({ ...opts, now }).find((a) => a.account === account);
    if (agent) return agent;
    const host = hostOfAccount(account);
    const unreachable = host === null ? null : now.unreachable(host);
    if (unreachable) throw unreachable;
    return null;
}

/**
 * The agent whose seat has an account, whether or not its host shows an agent
 * in it yet, or null.
 */
export function agentWithAccount(account: string, { config = loadConfig(), accounts }: LookupOptions = {}): Omit<Agent, 'room' | 'owner'> | null {
    const seat = seatOfAccount(account);
    if (!seat) return null;
    const workspace = hostNamed(seat.host).workspaceOf(config, seat).key;
    if (workspace === null) return null;
    const ws = workspaceSettings(config, workspace);
    accounts ??= converse.visibleAccounts();
    if (accountAt(seat.key, ws, accounts) !== account) return null;
    return { seat, ws, nick: nameOf(account, converse.accountConfig(account, accounts)), account };
}
