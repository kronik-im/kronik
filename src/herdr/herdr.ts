// Every call Kronik makes to Herdr. Only the modules beside this one use it: the
// rest of Kronik goes through the host interface (see ../host.ts).

import { spawnSync } from 'node:child_process';
import { run } from '../exec.js';
import { fields, isObject, listOf, type Fields, type JsonObject } from '../json.js';

// What Kronik goes by of Herdr's own objects, which have more. `herdr api
// schema` gives all of it.
export type Workspace = Fields<'workspace_id' | 'label'>;
export type Tab = Fields<'tab_id' | 'workspace_id' | 'label'>;
export type Pane = Fields<'pane_id' | 'tab_id' | 'workspace_id', 'agent' | 'agent_status' | 'cwd' | 'foreground_cwd'> & { focused?: unknown; scroll?: unknown };
/** What an event says, as the plugin's hooks get it. */
export type EventData = Fields<never, 'tab_id' | 'pane_id' | 'previous_pane_id' | 'agent_status'> & { released?: unknown; pane?: Pane | null };

const workspaceOf = (x: unknown): Workspace => fields(x, "Herdr's workspace", ['workspace_id', 'label']);
const tabOf = (x: unknown): Tab => fields(x, "Herdr's tab", ['tab_id', 'workspace_id', 'label']);
const paneOf = (x: unknown): Pane => fields(x, "Herdr's pane", ['pane_id', 'tab_id', 'workspace_id'], ['agent', 'agent_status', 'cwd', 'foreground_cwd']);

/** The data of an event, from the JSON that Herdr gives a hook. */
export function eventData(json: string): EventData {
    const event: unknown = JSON.parse(json);
    if (!isObject(event)) throw new Error("Herdr's event is not an object");
    const data: Omit<EventData, 'pane'> & { pane?: unknown } = fields(
        event.data ?? {},
        "Herdr's event",
        [],
        ['tab_id', 'pane_id', 'previous_pane_id', 'agent_status'],
    );
    return { ...data, pane: data.pane ? paneOf(data.pane) : null };
}

/** How many rows of a pane show, if Herdr says. */
export const paneRows = ({ scroll }: Pane): number | null => (isObject(scroll) && typeof scroll.viewport_rows === 'number' ? scroll.viewport_rows : null);

/** Herdr's name as a host, in the records of its agents. */
export const HERDR = 'herdr';

const bin = () => process.env.HERDR_BIN_PATH || 'herdr';

function call(...args: string[]): JsonObject {
    const answer: unknown = JSON.parse(run(bin(), args));
    if (!isObject(answer) || !isObject(answer.result)) throw new Error(`herdr ${args[0]} ${args[1]} gave no result`);
    return answer.result;
}

export const inHerdr = () => process.env.HERDR_ENV === '1';

export const getWorkspace = (id: string): Workspace => workspaceOf(call('workspace', 'get', id).workspace);
export const listWorkspaces = (): Workspace[] => listOf(call('workspace', 'list').workspaces, "Herdr's workspaces").map(workspaceOf);
export const getTab = (id: string): Tab => tabOf(call('tab', 'get', id).tab);
export const getPane = (id: string): Pane => paneOf(call('pane', 'get', id).pane);

/**
 * The workspace this process's pane is in, or null. By the pane, since one
 * moved to another workspace keeps its shell's old HERDR_WORKSPACE_ID.
 */
export function ownWorkspaceId(): string | null {
    if (!inHerdr()) return null;
    try {
        if (process.env.HERDR_PANE_ID) return getPane(process.env.HERDR_PANE_ID).workspace_id;
    } catch {
        // The pane closed under this process.
    }
    return process.env.HERDR_WORKSPACE_ID || null;
}

export const listTabs = (workspaceId?: string): Tab[] =>
    listOf(call('tab', 'list').tabs, "Herdr's tabs")
        .map(tabOf)
        .filter((t) => !workspaceId || t.workspace_id === workspaceId);

export const listPanes = (workspaceId?: string): Pane[] =>
    listOf(call('pane', 'list').panes, "Herdr's panes")
        .map(paneOf)
        .filter((p) => !workspaceId || p.workspace_id === workspaceId);

export const renameTab = (id: string, label: string): void => {
    run(bin(), ['tab', 'rename', id, label]);
};

interface NewTab {
    workspaceId: string;
    cwd?: string;
    label?: string;
    env?: Record<string, string>;
}

/** A new tab, not focused. */
export function createTab({ workspaceId, cwd, label, env = {} }: NewTab): { tab: Tab; root_pane: Pane } {
    const args = ['tab', 'create', '--workspace', workspaceId, '--no-focus'];
    if (cwd) args.push('--cwd', cwd);
    if (label) args.push('--label', label);
    for (const [k, v] of Object.entries(env)) args.push('--env', `${k}=${v}`);
    const made = call(...args);
    return { tab: tabOf(made.tab), root_pane: paneOf(made.root_pane) };
}

const closeTab = (id: string) => run(bin(), ['tab', 'close', id]);

/** Type a command line into a new tab of any workspace, not focused. Returns a function that closes the tab. */
function runInNewTab(commandLine: string, { cwd, label }: Pick<NewTab, 'cwd' | 'label'>): () => void {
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
export const splitPane = (paneId: string, { direction, cwd }: { direction: string; cwd: string }): Pane =>
    paneOf(call('pane', 'split', '--pane', paneId, '--direction', direction, '--cwd', cwd, '--no-focus').pane);

/** Press keys in a pane, such as "ctrl+c". */
export const sendKeys = (paneId: string, ...keys: string[]) => run(bin(), ['pane', 'send-keys', paneId, ...keys]);

/** Type a command line into a pane's shell and press Enter. */
export const runInPane = (paneId: string, commandLine: string) => run(bin(), ['pane', 'run', paneId, commandLine]);

/** A pane's shell, and what runs in front. Herdr gives neither when it can't tell. */
function processInfo(paneId: string): { shell: number | null; foreground: unknown[] } {
    const info = call('pane', 'process-info', '--pane', paneId).process_info;
    if (!isObject(info)) throw new Error("Herdr's process info is not an object");
    return {
        shell: typeof info.shell_pid === 'number' ? info.shell_pid : null,
        foreground: listOf(info.foreground_processes ?? [], "Herdr's foreground processes").map((p) => (isObject(p) ? p.pid : null)),
    };
}

/**
 * Is the pane's shell at its prompt, running nothing? With `stopped`, it may
 * also have no stopped job, such as an agent suspended with Ctrl-Z, which
 * leaves the shell in the foreground. `stopped: 'strict'` counts a shell
 * whose jobs can't be seen (no ps, or another PID namespace) as busy.
 */
export function shellIdle(paneId: string, { stopped = false }: { stopped?: boolean | 'strict' } = {}): boolean {
    const { shell, foreground } = processInfo(paneId);
    if (shell === null || foreground.length !== 1 || foreground[0] !== shell) return false;
    if (!stopped) return true;
    const jobs = stoppedJobs(shell);
    return stopped === 'strict' ? jobs === false : jobs !== true;
}

/** The pid of a pane's shell, or null when Herdr can't tell. */
export const shellPid = (paneId: string): number | null => processInfo(paneId).shell;

/** Whether a process has a stopped child, or null when that can't be seen. */
export function stoppedJobs(
    pid: number,
    ps: () => { error?: Error; status: number | null; stdout: string } = () => spawnSync('ps', ['-A', '-o', 'pid=,ppid=,stat='], { encoding: 'utf8' }),
): boolean | null {
    const out = ps();
    if (out.error || out.status !== 0) return null;
    const rows = out.stdout
        .trim()
        .split('\n')
        .map((l) => l.trim().split(/\s+/));
    if (!rows.some(([p]) => p === String(pid))) return null;
    return rows.some(([, ppid, stat]) => ppid === String(pid) && stat?.startsWith('T'));
}

/**
 * The text on a pane's screen, its last `lines` lines. `visible` is what the
 * user sees, scrolled back if they are; `recent` is the bottom of the
 * terminal, wherever they've scrolled.
 */
export const readPane = (paneId: string, lines = 5, { ansi = false, source = 'visible' }: { ansi?: boolean; source?: 'visible' | 'recent' } = {}): string =>
    run(bin(), ['pane', 'read', paneId, '--source', source, '--lines', String(lines), ...(ansi ? ['--ansi'] : [])]);

/** Send text to the agent in a pane as a prompt, as if the user typed it. */
export const promptAgent = (paneId: string, text: string) => run(bin(), ['agent', 'prompt', paneId, text]);

export function notify(title: string, body?: string): void {
    try {
        run(bin(), ['notification', 'show', title, ...(body ? ['--body', body] : [])]);
    } catch {
        // Nothing to show it on, such as with no client attached.
    }
}

/** Is the Herdr server answering? */
export function serverUp(): boolean {
    try {
        call('workspace', 'list');
        return true;
    } catch {
        return false;
    }
}
