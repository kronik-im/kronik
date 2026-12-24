// Every call Kronik makes to Herdr. No formal adapter interface until a second
// multiplexer (tmux) shows what one needs.

import { spawnSync } from 'node:child_process';
import { run } from './exec.js';

const bin = () => process.env.HERDR_BIN_PATH || 'herdr';
const call = (...args) => JSON.parse(run(bin(), args)).result;

export const inHerdr = () => process.env.HERDR_ENV === '1';

export const getWorkspace = (id) => call('workspace', 'get', id).workspace;
export const listWorkspaces = () => call('workspace', 'list').workspaces;
export const getTab = (id) => call('tab', 'get', id).tab;
export const getPane = (id) => call('pane', 'get', id).pane;

/**
 * The workspace this process's pane is in, or null. By the pane, since one
 * moved to another workspace keeps its shell's old HERDR_WORKSPACE_ID.
 */
export function ownWorkspaceId() {
    if (!inHerdr()) return null;
    try {
        if (process.env.HERDR_PANE_ID) return getPane(process.env.HERDR_PANE_ID).workspace_id;
    } catch {
        // The pane closed under this process.
    }
    return process.env.HERDR_WORKSPACE_ID || null;
}

export const listTabs = (workspaceId) =>
    call('tab', 'list').tabs.filter((t) => !workspaceId || t.workspace_id === workspaceId);

export const listPanes = (workspaceId) =>
    call('pane', 'list').panes.filter((p) => !workspaceId || p.workspace_id === workspaceId);

export const renameTab = (id, label) => call('tab', 'rename', id, label).tab;

/** A new tab, not focused. Returns { tab, root_pane }. */
export function createTab({ workspaceId, cwd, label, env = {} }) {
    const args = ['tab', 'create', '--workspace', workspaceId, '--no-focus'];
    if (cwd) args.push('--cwd', cwd);
    if (label) args.push('--label', label);
    for (const [k, v] of Object.entries(env)) args.push('--env', `${k}=${v}`);
    return call(...args);
}

const closeTab = (id) => run(bin(), ['tab', 'close', id]);

/** Type a command line into a new tab of any workspace, not focused. Returns a function that closes the tab. */
function runInNewTab(commandLine, { cwd, label }) {
    const workspaceId = ownWorkspaceId() ?? listWorkspaces()[0]?.workspace_id;
    if (!workspaceId) throw new Error('Herdr has no workspace open');
    const { tab, root_pane: pane } = createTab({ workspaceId, cwd, label });
    const close = () => {
        try {
            closeTab(tab.tab_id);
        } catch {
            // The user closed it.
        }
    };
    try {
        runInPane(pane.pane_id, commandLine);
    } catch (e) {
        close();
        throw e;
    }
    return close;
}

/**
 * What opens a new tab: { kind, open }, with the name to call it by. Null
 * without Herdr. In a Herdr pane it is given even if Herdr doesn't answer, so
 * that opening one says why.
 */
export const newTabOpener = () => (inHerdr() || serverUp() ? { kind: 'Herdr tab', open: runInNewTab } : null);

/** A new pane beside another one ("right" or "down" of it), not focused. Returns it. */
export const splitPane = (paneId, { direction, cwd }) =>
    call('pane', 'split', '--pane', paneId, '--direction', direction, '--cwd', cwd, '--no-focus').pane;

/** Press keys in a pane, such as "ctrl+c". */
export const sendKeys = (paneId, ...keys) => run(bin(), ['pane', 'send-keys', paneId, ...keys]);

/** Type a command line into a pane's shell and press Enter. */
export const runInPane = (paneId, commandLine) => run(bin(), ['pane', 'run', paneId, commandLine]);

/**
 * Is the pane's shell at its prompt, running nothing? With `stopped`, it may
 * also have no stopped job, such as an agent suspended with Ctrl-Z, which
 * leaves the shell in the foreground. `stopped: 'strict'` counts a shell
 * whose jobs can't be seen (no ps, or another PID namespace) as busy.
 */
export function shellIdle(paneId, { stopped = false } = {}) {
    const p = call('pane', 'process-info', '--pane', paneId).process_info;
    if (p.foreground_processes.length !== 1 || p.foreground_processes[0].pid !== p.shell_pid) return false;
    if (!stopped) return true;
    const jobs = stoppedJobs(p.shell_pid);
    return stopped === 'strict' ? jobs === false : jobs !== true;
}

/** The pid of a pane's shell. */
export const shellPid = (paneId) => call('pane', 'process-info', '--pane', paneId).process_info.shell_pid;

/** Whether a process has a stopped child, or null when that can't be seen. */
export function stoppedJobs(pid, ps = () => spawnSync('ps', ['-A', '-o', 'pid=,ppid=,stat='], { encoding: 'utf8' })) {
    const out = ps();
    if (out.error || out.status !== 0) return null;
    const rows = out.stdout.trim().split('\n').map((l) => l.trim().split(/\s+/));
    if (!rows.some(([p]) => p === String(pid))) return null;
    return rows.some(([, ppid, stat]) => ppid === String(pid) && stat?.startsWith('T'));
}

/**
 * The text on a pane's screen, its last `lines` lines. `visible` is what the
 * user sees, scrolled back if they are; `recent` is the bottom of the
 * terminal, wherever they've scrolled.
 */
export const readPane = (paneId, lines = 5, { ansi = false, source = 'visible' } = {}) =>
    run(bin(), ['pane', 'read', paneId, '--source', source, '--lines', String(lines), ...(ansi ? ['--ansi'] : [])]);

/** Send text to the agent in a pane as a prompt, as if the user typed it. */
export const promptAgent = (paneId, text) => run(bin(), ['agent', 'prompt', paneId, text]);

export function notify(title, body) {
    try {
        run(bin(), ['notification', 'show', title, ...(body ? ['--body', body] : [])]);
    } catch {
        // Nothing to show it on, such as with no client attached.
    }
}

/** Is the Herdr server answering? */
export function serverUp() {
    try {
        call('workspace', 'list');
        return true;
    } catch {
        return false;
    }
}
