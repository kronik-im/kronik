// From a Herdr pane to the agent in it: its name, XMPP account, room and owner.

import * as herdr from './herdr.js';
import * as converse from './converse.js';
import { loadConfig, workspaceConfig, readState, writeState, recordFile, readRecords, removeRecord } from './config.js';
import { accountNumber, agentName, nameInAccount } from './naming.js';
import { accountOfPane, assignAccount, freePanes, hasUnseenAgent, holdAccount, movedWithAgent, paneOfAccount, panesWithAccounts, startInPane } from './accounts.js';
import { repoOf } from './paths.js';

const nameOf = (ws, account, cfg) => agentName(ws.account_prefix, account, cfg?.nick);

/**
 * The agent for a pane, or null when Kronik doesn't apply: the workspace isn't
 * configured, or the pane has no account. With `assign`, for an agent that
 * starts or runs in the pane, a pane that has none gets one, and the one it has
 * is held for the agent as if it just started: only use it for an agent. With
 * `start`, { pid, name }, that process is becoming an agent there now (see
 * startInPane), and the pane gets the workspace's agent called `name`, if
 * there is one: throws AccountBusyError when that runs in another pane.
 */
export function agentForPane(paneId, { config = loadConfig(), accounts, assign = false, start } = {}) {
    // Herdr finds a pane that moved to another workspace by its old id too,
    // which its shell still has: from here on, only what Herdr says counts.
    const pane = herdr.getPane(paneId);
    const id = pane.pane_id;
    const tab = herdr.getTab(pane.tab_id);
    const workspace = herdr.getWorkspace(tab.workspace_id);
    const ws = workspaceConfig(config, workspace);
    if (!ws) return null;
    let account = accountOfPane(id, ws.account_prefix);
    if (!account && !assign && !start) return null;
    accounts ??= converse.visibleAccounts();
    // An agent with only its daemon's socket sees no accounts: it keeps its own.
    if (start && accounts.length) {
        const only = start.name ? accountNamed(start.name, { ws, accounts }) : null;
        account = startInPane(id, { ws, accounts, only, pid: start.pid });
    } else if (assign && (!account || accounts.length)) {
        const known = accounts.some((a) => a.name === account);
        if (!known || !stillHeld(id, account)) account = assignAccount(id, { ws, accounts });
    }
    const cfg = converse.accountConfig(account, accounts);
    if (!cfg) return null;
    return { tab, workspace, ws, nick: nameOf(ws, account, cfg), account, room: cfg.room, owner: cfg.owner, restrictedDir: cfg.restrictedDir ?? null, fromEnv: Boolean(cfg.fromEnv), pane };
}

/**
 * The agent in this process's own pane, by HERDR_PANE_ID, or null as above.
 * Typed by the user at a shell's prompt there, `assign` gives that pane none:
 * it is for the one agent beside it in the tab, if there is one, else for the
 * one that exited there.
 */
export function ownPaneAgent({ assign = false, ...opts } = {}) {
    const id = ownPaneId();
    if (!assign || !typedInShell(id)) return agentForPane(id, { assign, ...opts });
    const pane = herdr.getPane(id);
    const beside = panesInUse(herdr.getTab(pane.tab_id)).filter((p) => p.pane_id !== pane.pane_id);
    return agentForPane(beside.length === 1 ? beside[0].pane_id : id, opts);
}

/** Whether the pane's own shell started this process: an agent would stand between the two. */
function typedInShell(paneId) {
    try {
        return !herdr.getPane(paneId).agent && herdr.shellPid(paneId) === process.ppid;
    } catch {
        return false; // Herdr can't say.
    }
}

export function ownPaneId() {
    const id = process.env.HERDR_PANE_ID;
    if (!herdr.inHerdr() || !id) throw new Error('not in a Herdr pane');
    return id;
}

function stillHeld(paneId, account) {
    try {
        return holdAccount(paneId, account);
    } catch {
        return true; // A state dir this agent can't write: it keeps its account.
    }
}

/**
 * The account of a workspace's agent, by its name, or null. Throws when none
 * has it but an account's config can't be read, since it may be that one.
 */
export function accountNamed(name, { ws, accounts }) {
    let unread = null;
    const prefix = ws.account_prefix;
    for (const { name: a } of accounts.filter((a) => accountNumber(prefix, a.name) !== null || nameInAccount(prefix, a.name) === name)) {
        try {
            const cfg = converse.accountConfig(a, accounts);
            if (converse.accountRole(prefix, a, accounts) === 'agent' && nameOf(ws, a, cfg) === name) return a;
        } catch (e) {
            unread ??= e;
        }
    }
    if (unread) throw unread;
    return null;
}

/**
 * Every agent in the configured workspaces: the panes with an account that
 * Herdr sees an agent in.
 */
export function allAgents({ config = loadConfig(), accounts = converse.listAccounts() } = {}) {
    const names = new Set(accounts.map((a) => a.name));
    const live = herdr.listWorkspaces();
    const workspaces = live.map((w) => [w, workspaceConfig(config, w, { live })]).filter(([, ws]) => ws);
    const panes = herdr.listPanes().filter((p) => p.agent);
    const tabs = new Map(herdr.listTabs().map((t) => [t.tab_id, t]));
    const out = [];
    for (const [workspace, ws] of workspaces) {
        for (const pane of panes.filter((p) => p.workspace_id === workspace.workspace_id)) {
            const tab = tabs.get(pane.tab_id);
            const account = tab && accountOfPane(pane.pane_id, ws.account_prefix);
            if (!account || !names.has(account)) continue;
            const cfg = converse.accountConfig(account, accounts);
            out.push({ tab, workspace, ws, nick: nameOf(ws, account, cfg), account, room: cfg.room, owner: cfg.owner, pane });
        }
    }
    return out;
}

/** The panes of a tab with a running agent, whether or not Herdr shows it. */
export const panesInUse = (tab) =>
    herdr.listPanes(tab.workspace_id).filter((p) => p.tab_id === tab.tab_id && (p.agent || hasUnseenAgent(p)));

/** The running agents of a tab that have a name, as they stand in it: [{ pane, nick }]. */
export function agentsIn(tab, ws, { accounts = converse.visibleAccounts() } = {}) {
    return panesInUse(tab)
        .map((p) => {
            const account = accountOfPane(p.pane_id, ws.account_prefix);
            return { pane: p, nick: account && nameIfReadable(ws, account, accounts) };
        })
        .filter((a) => a.nick);
}

export const LABELS = 'labels';

/**
 * The title the agent `nick` in a pane last gave its tab, whether or not the
 * tab shows it (see titles.js), or null. Not that of an agent with another
 * name, which was in the pane before.
 */
export function titleOf(paneId, nick) {
    const title = readState(recordFile(LABELS, paneId), null);
    return nick && (title === nick || title?.startsWith(`${nick}: `)) ? title : null;
}

/**
 * Every tab of a workspace, for `kronik tabs --json`: [{ tab, label, own,
 * agents }], with `agents` those of its panes: [{ name, account, own, title,
 * state, repo }]. `asker` is the asking agent's pane. A pane keeps its name and
 * account after its agent exits, but then has no `state` (Herdr's status of
 * the agent, or "unknown" for one Herdr doesn't show) and no `repo`. `name` is
 * null too when the account's config can't be read. Sandboxed agents see all
 * of this, so add nothing they shouldn't learn of another tab.
 */
export function tabsOf(workspace, asker, { config = loadConfig(), accounts } = {}) {
    const ws = workspaceConfig(config, workspace);
    if (ws) accounts ??= converse.visibleAccounts();
    const panes = herdr.listPanes(workspace.workspace_id);
    const agentOf = (pane) => {
        let account = ws && accountOfPane(pane.pane_id, ws.account_prefix);
        // Accounts that can be read and lack this one mean it's gone.
        if (accounts?.length && !accounts.some((a) => a.name === account)) account = null;
        if (!account && !pane.agent) return null;
        const running = pane.agent || hasUnseenAgent(pane);
        const name = account && nameIfReadable(ws, account, accounts);
        return {
            name,
            account,
            own: pane.pane_id === asker.pane_id,
            title: titleOf(pane.pane_id, name),
            state: running ? (pane.agent_status ?? 'unknown') : null,
            // The shell's directory, not the agent's own (`foreground_cwd`).
            repo: running ? repoOf(pane.cwd) : null,
        };
    };
    return herdr.listTabs(workspace.workspace_id).map((tab) => ({
        tab: tab.tab_id,
        label: tab.label,
        own: tab.tab_id === asker.tab_id,
        agents: panes.filter((p) => p.tab_id === tab.tab_id).map(agentOf).filter(Boolean),
    }));
}

/** An agent's name, or null when its account's config can't be read: one bad config mustn't hide every tab. */
function nameIfReadable(ws, account, accounts) {
    try {
        const cfg = converse.accountConfig(account, accounts);
        // From the environment, an account comes without its name.
        return cfg && !cfg.fromEnv ? nameOf(ws, account, cfg) : null;
    } catch {
        return null;
    }
}

/** The labels of a workspace's tabs, for `kronik tabs`. */
export const labelsOf = (workspaceId) => herdr.listTabs(workspaceId).map((t) => t.label);

/** The agent running as an account, or null: the asker on its relay socket. */
export const agentForAccount = (account, opts) => allAgents(opts).find((a) => a.account === account) ?? null;

/**
 * The pane an account belongs to, whether or not Herdr shows an agent in it
 * yet: { tab, workspace, ws, nick, account, pane }, or null.
 */
export function paneForAccount(account, { config = loadConfig(), accounts } = {}) {
    const paneId = paneOfAccount(account);
    const pane = paneId && herdr.listPanes().find((p) => p.pane_id === paneId);
    const tab = pane && herdr.listTabs().find((t) => t.tab_id === pane.tab_id);
    if (!tab) return null;
    const live = herdr.listWorkspaces();
    const workspace = live.find((w) => w.workspace_id === tab.workspace_id);
    const ws = workspaceConfig(config, workspace, { live });
    if (!ws || accountOfPane(paneId, ws.account_prefix) !== account) return null;
    return { tab, workspace, ws, nick: nameOf(ws, account, converse.accountConfig(account, accounts)), account, pane };
}

// The panes `kronik handoff` started an agent in: vacated/<pane id>.json, {}
// and, once that agent exits and leaves its shell, its tab's title then:
// { label }. While the title stays as the agent left it, a handoff may start an
// agent there again; a title the user changed says the tab is theirs. Only
// panes Kronik started an agent in are marked, never one where the user ran
// an agent themselves.
const VACATED = 'vacated';
const vacatedFile = (paneId) => recordFile(VACATED, paneId);

/** `kronik handoff` started an agent in this pane. */
export const noteStarted = (paneId) => writeState(vacatedFile(paneId), {});

/**
 * An agent exited from this pane: free it, if `kronik handoff` started that
 * agent. Only once: an agent the user later runs in that pane themselves
 * doesn't free it again. Without a `label` it isn't freed at all.
 */
export function markVacated(paneId, label) {
    const mark = readState(vacatedFile(paneId), null);
    if (!mark || mark.label !== undefined) return;
    if (label === undefined) removeRecord(VACATED, paneId);
    else writeState(vacatedFile(paneId), { label });
}

/** The agent in a pane has exited: the next one there has no title yet. */
export const forgetTitle = (paneId) => removeRecord(LABELS, paneId);

/** Whether an agent that Kronik started exited from this pane, and its tab's title is still as it was then. */
export function isVacated(paneId, tab) {
    const label = readState(vacatedFile(paneId), null)?.label;
    return typeof label === 'string' && label === tab.label;
}

// The panes `kronik handoff --split` opened: splits/<pane id>.json, {} and,
// once the agent it started there exits, { free: true }. The next --split in
// that tab may then use the pane. Its tab's title says nothing here, since it
// changes with each agent that comes or goes.
const SPLITS = 'splits';
// How long after a failed start its exit hook may still come: it logs the
// agent out before it frees the pane.
const LATE_EXIT_MS = 10_000;

/** `kronik handoff --split` is about to start an agent in this pane, which it opened. */
export const noteSplit = (paneId) => writeState(recordFile(SPLITS, paneId), {});

/** The agent `kronik handoff --split` was to start in this pane never ran, or exited as it started. */
export const noteSplitFailed = (paneId) => writeState(recordFile(SPLITS, paneId), { free: true, failedAt: Date.now() });

/**
 * An agent exited from this pane. Only the first frees it, as in markVacated:
 * a later one was the user's, unless it's the one that just failed to start.
 */
export function freeSplit(paneId) {
    const mark = readState(recordFile(SPLITS, paneId), null);
    if (mark?.failedAt && Date.now() - mark.failedAt < LATE_EXIT_MS) return;
    if (mark?.free) removeRecord(SPLITS, paneId);
    else if (mark) writeState(recordFile(SPLITS, paneId), { free: true });
}

/** Kronik can't tell whether the agent --split was to start in this pane runs, so the pane isn't used again. */
export const forgetSplit = (paneId) => removeRecord(SPLITS, paneId);

/**
 * Whether a pane that --split opened has had no agent since the one Kronik
 * started there exited. Not while the exit hook of a failed start may still
 * come, which would end the run of the next agent there.
 */
export function isFreeSplit(paneId) {
    const mark = readState(recordFile(SPLITS, paneId), null);
    return mark?.free === true && !(mark.failedAt && Date.now() - mark.failedAt < LATE_EXIT_MS);
}

// What Kronik keeps by pane, besides the accounts. For labels, see titles.js.
const BY_PANE = [VACATED, SPLITS, LABELS];

/**
 * The panes Kronik has something noted for that Herdr no longer has, as a set
 * of ids, with those of `tabId`, a tab that closed. When Herdr lists none at
 * all it may not have restored them, so then only those last known in that tab.
 * Not one that moved to another workspace, while its agent runs.
 */
export function closedPanes(tabId) {
    const runs = readRecords('runs').map(([, r]) => r).filter(Boolean);
    // Read before Herdr's list, so that a pane opened meanwhile isn't missed there.
    const known = [...panesWithAccounts().map(([id]) => id), ...BY_PANE.flatMap((d) => readRecords(d).map(([id]) => id)), ...runs.map((r) => r.pane)];
    const panes = herdr.listPanes();
    const live = new Set(panes.filter((p) => p.tab_id !== tabId).map((p) => p.pane_id));
    if (!panes.length) return new Set(tabId ? runs.filter((r) => r.tab === tabId).map((r) => r.pane) : []);
    return new Set([...new Set(known)].filter((id) => !live.has(id) && !movedWithAgent(id)));
}

/** Forget all that is kept of the panes in `gone`, a set of ids, and free their accounts. */
export function forgetPanes(gone) {
    for (const dir of BY_PANE) for (const id of gone) removeRecord(dir, id);
    freePanes(gone);
}
