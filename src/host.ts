// The place Kronik's agents run in: the host. This says what Kronik needs of
// one, in Kronik's terms, and each kind of host implements it (see hosts.ts,
// which picks between them, and herdr/host.ts). The rest of Kronik uses only
// this, and doesn't know which host it is in.
//
//   - A host's own words stay inside it. Callers get seats: a seat is where one
//     agent runs or may run, and has a key that they don't look into. The ids
//     of its view and area are as opaque.
//   - "Gone" and "can't tell" are different answers: asked for its agents, a
//     host that can't be reached throws a HostUnreachableError, and never says
//     that a seat isn't there. What acts on one agent, such as giving a title,
//     may throw any error. No agent loses its account over one.
//   - What a host can't do is an answer too: see ToDo.
//   - How a message is delivered isn't a host's matter (see delivery.ts). It
//     only offers what a way to deliver may need, such as a Terminal.

import type { Config } from './config.js';

/** The host can't be asked now, so nothing is known of the agents in it. */
export class HostUnreachableError extends Error {}

/** What an agent does: `blocked` waits on the user, and `done` is idle with an answer the user hasn't seen. */
export type AgentState = 'working' | 'blocked' | 'idle' | 'done' | 'unknown';

/** Whether an agent waits for a prompt. */
export const isIdle = (state: AgentState | null): boolean => state === 'idle' || state === 'done';

/** Where an agent runs, or may run. */
export interface Seat {
    /** The name of its host. */
    readonly host: string;
    /** Which seat it is. No other seat has it, in any host, nor gets it later. */
    readonly key: string;
    /** The view that shows it. */
    readonly view: string;
    /** The host's own workspace, or what comes closest, that it is in. */
    readonly area: string;
    /** The harness the host sees running there, or null. It may miss one: see `busy`. */
    readonly agent: string | null;
    /** What that agent does, or null if the host doesn't say. */
    readonly state: AgentState | null;
    /** The directory of its shell, not the agent's own, which the agent could change. */
    readonly cwd: string | null;
}

/** All the seats of a host. */
export interface Seats {
    readonly seats: readonly Seat[];
    /** Whether that is all of them, so that one that isn't there has gone. Not so in a host that is still restoring them, say. */
    readonly complete: boolean;
}

/** What the user sees as one thing with one title, which may hold several seats. */
export interface View {
    readonly id: string;
    readonly title: string;
}

/** Which of the config's workspaces something in the host is in. */
export interface HostWorkspace {
    /** What the host calls it. */
    readonly name: string;
    /** The key of its entry in the config, or null when it has none. */
    readonly key: string | null;
    /** Why it has none, for an error message. */
    readonly problem: string | null;
}

/** An agent that asks for a title. */
export interface Titled {
    readonly seat: Pick<Seat, 'key' | 'view' | 'area'>;
    readonly nick: string | null;
    readonly ws: { readonly label: string; readonly room: string | null };
}

export type Direction = 'right' | 'down';

/** What a new agent needs of a place to start in. */
export interface PlaceRequest {
    /** The area to start in. */
    readonly area: string;
    /** With this, in the view of that seat, on that side of it. Else in a view of its own. */
    readonly beside: { readonly key: string; readonly direction: Direction } | null;
    /** Whether a seat that is free again may be used, by its key. */
    readonly usable: (key: string) => boolean;
}

/** The host can't start an agent: this is what has to be done, by the user or the agent that asked. Nothing has started. */
export interface ToDo {
    readonly todo: string;
}

/** A place for a new agent, in which nothing has changed yet. */
export interface Place {
    /** The seat that is used again, or null for a new one. */
    readonly key: string | null;
    /** The view it is in, or null for a new one. */
    readonly view: View | null;
    /** What `start` would do, after "Would": "open ...". */
    would(title: string): string;
    /** Start the agent. Throws if it doesn't start, or can't be seen to. */
    start(launch: Launch): Promise<Started>;
}

export interface Launch {
    /** The title the agent has until it gives another. */
    readonly title: string;
    readonly nick: string;
    readonly ws: Titled['ws'];
    readonly cwd: string;
    /** The command line that becomes the agent. */
    readonly command: string;
    /** The harness that it starts. */
    readonly harness: string;
    /** The harness the host must see running, or undefined when a launcher may hide it. */
    readonly expect?: string;
    /** What to add to the error when the agent doesn't start. */
    readonly hint?: string;
    /** There is a seat, in which nothing runs yet. What this throws ends the start. */
    readonly seated: (key: string) => void;
    /** The command is about to run there. */
    readonly launching: (seat: Pick<Seat, 'host' | 'key' | 'view'>) => void;
    /** No agent runs there after all. */
    readonly failed: (key: string) => void;
}

export interface Started {
    readonly key: string;
    readonly view: View;
    /** Where, for the user: 'tab "x" ...'. */
    readonly where: string;
}

/** What a host with terminals offers those who type into them. */
export interface Terminal {
    /** What is at the bottom of the terminal, with its colours, wherever the user has scrolled. */
    screen(key: string): string;
    /** Send text to the agent as a prompt, as if the user typed it. */
    prompt(key: string, text: string): void;
}

/** What opens a new terminal for the user. */
export interface Opener {
    /** What the user calls one. */
    readonly kind: string;
    /** Type a command line into a new one. Returns what closes it. */
    open(commandLine: string, opts: { cwd?: string; label?: string }): () => void;
}

export interface Host {
    /** Its name in the records of agents, which must never change. */
    readonly name: string;
    /** Its name for the user. */
    readonly title: string;
    /**
     * Whether `ownWorkspace` settles which workspace this process is in. Else
     * that goes by its directory (see workspace.ts).
     */
    readonly hasWorkspaces: boolean;

    // This process.

    /** Whether this process runs in it. Asks only the environment. */
    here(): boolean;
    /** The key of this process's seat. Throws when it has none. */
    ownKey(): string;
    /**
     * The seat of the agent this process speaks for: its own, or that of an agent
     * beside it when the user typed the command at a prompt. `agent` is false
     * then, as there may be no agent that starts or runs in it.
     */
    speaker(): { key: string; agent: boolean };
    /** The area this process is in, or null when the host can't say. */
    ownArea(): string | null;
    /** The workspace this process is in, which may have no seat, and its area, or null when the host can't say. */
    ownWorkspace(config: Config): (HostWorkspace & { readonly area: string }) | null;

    // Its agents. Each of these throws a HostUnreachableError when the host can't be asked.

    /** Whether it can be reached. Never throws. */
    up(): boolean;
    /** A seat, or null when there is none with that key. The seat may have another key by now. */
    seat(key: string): Seat | null;
    seats(): Seats;
    /** Whether something runs in a seat, of which the host need not know that it is an agent. */
    busy(key: string): boolean;
    /** The process that all that runs in a seat descends from, such as its shell, or null when there is none or the host can't say. */
    rootPid(key: string): number | null;
    /** The workspace a seat is in. How the host tells is its own matter: seats in one area may be in different ones. */
    workspaceOf(config: Config, seat: Seat): HostWorkspace;
    /** The same for many of its seats, asked at once: the keys in the config, by seat. One that is in none isn't there. */
    workspacesOf(config: Config, seats: readonly Seat[]): ReadonlyMap<string, string>;

    // Titles.

    /** The views of an area, in the user's order. */
    views(area: string): View[];
    viewOf(seat: Pick<Seat, 'view'>): View;
    /** Give the view of an agent its title. Returns what it got: one that several agents share has their names. */
    setTitle(agent: Titled, title: string): string;
    /** The same for this process's own seat, when no agent there has a name. */
    setOwnTitle(title: string): void;
    /** The title that the agent called `nick` last gave its view, whether or not that shows it, or null. */
    givenTitle(key: string, nick: string | null): string | null;
    /** Bring the titles that agents share up to date, where the host doesn't say that one has gone. */
    refreshTitles(): void;

    /** Find a place to start an agent in. */
    place(request: PlaceRequest): Place | ToDo;

    /** Show the user a notification. Does nothing when it can't. */
    notify(title: string, body: string): void;

    /** For the seats that are terminals, or null when they aren't. */
    readonly terminal: Terminal | null;
    /** What opens a new terminal in it, or null when that can't be done from here. */
    opener(): Opener | null;
}
