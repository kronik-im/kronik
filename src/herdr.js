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

/** Type a command line into a pane's shell and press Enter. */
export const runInPane = (paneId, commandLine) => run(bin(), ['pane', 'run', paneId, commandLine]);

/**
 * Is the pane's shell at its prompt, running nothing? With `noJobs`, it may
 * also have no child at all, such as an agent stopped with Ctrl-Z, which
 * leaves the shell in the foreground.
 */
export function shellIdle(paneId, { noJobs = false } = {}) {
    const p = call('pane', 'process-info', '--pane', paneId).process_info;
    if (p.foreground_processes.length !== 1 || p.foreground_processes[0].pid !== p.shell_pid) return false;
    // pgrep exits 1 when the shell has no children.
    return !noJobs || spawnSync('pgrep', ['-P', String(p.shell_pid)], { stdio: 'ignore' }).status === 1;
}

export const readPane = (paneId, lines = 5) =>
    run(bin(), ['pane', 'read', paneId, '--source', 'visible', '--lines', String(lines)]);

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

/** The pane in a tab that runs an agent, or undefined. */
export const agentPane = (panes, tabId) => panes.find((p) => p.tab_id === tabId && p.agent);
