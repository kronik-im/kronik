// The relay's sockets: one per agent account, through which an agent that
// can't reach Kronik's state (a sandboxed one, say) asks the relay to act for
// it. Who asks is the socket's account, never something the request says.
//
// One JSON object per line each way, and one request per connection:
//
//   {"method": "handoff", "params": {"ref": "PR 2", "model": "opus"}}
//   {"ok": true, "result": {"tab": "gizmo: PR 2", "pane": "wJ:p2", "nick": "gizmo", "output": "..."}}
//   {"ok": false, "error": {"exit": 3, "message": "..."}}
//
// `exit` is the code the command would have exited with.
//
// The methods are all an agent may ask of Herdr: hand off, rename its own
// tab, and read its own tab, the labels of its workspace's tabs, and which
// agents are in each, their state and their repo. Then a sandboxed agent needs no
// way to Herdr itself.

import { createConnection, createServer, type Server } from 'node:net';
import { chmodSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import { dirname } from 'node:path';
import { workspacesOf, type Config } from './config.js';
import { accountRole, agentAccounts, type Account } from './converse.js';
import { codeOf, fields, isObject, isStrings, listOf, messageOf, type Fields, type JsonObject } from './json.js';

/** How often the relay looks for accounts that are new, to listen for. */
export const RECONCILE_MS = 15_000;
export const MAX_LINE = 64 * 1024;
// A client gets this long to send its request line, and a socket this many
// connections at once, so that one agent can't use up the relay's files.
export const LINE_TIMEOUT_MS = 10_000;
export const MAX_CONNECTIONS = 4;
// After its answer or refusal, a client gets this long to close its side. A
// socket has at most MAX_OPEN connections, those included: more are closed
// without a word, and their requests aren't read. Their clients can't tell, and
// get a NoAnswerError.
export const LINGER_MS = 2_000;
export const MAX_OPEN = 16;
const SHOWS = ['chat', 'dnd', 'away'] as const;
export type Show = (typeof SHOWS)[number];

/**
 * The relay took the request but gave no answer: it may still act on it, so
 * the request mustn't be made another way. Also when the relay closed the
 * connection unread, past MAX_OPEN: the client can't tell the two apart.
 */
export class NoAnswerError extends Error {}

/** The relay refused a request: `exit` is the code the command exits with. */
export class RelayError extends Error {
    constructor(
        message: string,
        readonly exit = 1,
    ) {
        super(message);
    }
}

/** The relay isn't there: nothing listens on the socket. */
export const unreachable = (e: unknown): boolean => ['ENOENT', 'ECONNREFUSED'].includes(codeOf(e) ?? '');

/** A request the relay won't take: exit 2, like bad usage of the command. */
export class RequestError extends Error {}

// The params each method takes, with their types.
const PARAMS = {
    handoff: {
        ref: 'string',
        note: 'string',
        run: 'string',
        auto: 'boolean',
        harness: 'string',
        model: 'string',
        worktree: 'boolean',
        repo: 'string',
        resume: 'string',
        breakout: 'boolean',
        split: 'string',
        dryRun: 'boolean',
    },
    presence: { show: 'string', text: 'string' },
    rename: { label: 'string' },
    tab: {},
    tabs: {},
    tab_details: {},
} as const satisfies Record<string, Record<string, 'string' | 'boolean'>>;

export type Method = keyof typeof PARAMS;
type ParamTypes = { string: string; boolean: boolean };
type OptionalParams<M extends Method> = { -readonly [K in keyof (typeof PARAMS)[M]]?: ParamTypes[(typeof PARAMS)[M][K] & keyof ParamTypes] };
/** The params of a method, once checked. */
export type Params<M extends Method> = M extends 'presence' ? OptionalParams<M> & { show: Show } : OptionalParams<M>;
export type RelayRequest = { [M in Method]: { method: M; params: Params<M> } }[Method];

export type Failure = { ok: false; error: { exit: number; message: string } };
export type Answer = { ok: true; result: unknown } | Failure;

/** What the methods that {@link viaRelay} asks for give. */
export interface Results {
    rename: Fields<'label'>;
    tab: Fields<'tab' | 'label', 'account' | 'nick' | 'workspace'>;
    tabs: { tabs: string[] };
    tab_details: { tabs: Fields<'tab' | 'label'>[] };
}

// The relay may be of another version of Kronik than the command that asks.
const RESULTS: { [M in keyof Results]: (result: unknown) => Results[M] } = {
    rename: (r) => fields(r, "the relay's result", ['label']),
    tab: (r) => fields(r, "the relay's tab", ['tab', 'label'], ['account', 'nick', 'workspace']),
    tabs: (r) => {
        const tabs = isObject(r) ? r.tabs : null;
        if (!isStrings(tabs)) throw new Error("the relay's tabs are not a list of strings");
        return { tabs };
    },
    tab_details: (r) => ({
        tabs: listOf(isObject(r) ? r.tabs : null, "the relay's tabs").map((t) => fields(t, "the relay's tab", ['tab', 'label'])),
    }),
};

const isMethod = (x: unknown): x is Method => typeof x === 'string' && Object.hasOwn(PARAMS, x);

/** Parse and check one request line. Throws RequestError. */
export function parseRequest(line: string): RelayRequest {
    let req: unknown;
    try {
        req = JSON.parse(line);
    } catch {
        throw new RequestError('the request is not JSON');
    }
    if (!isObject(req)) throw new RequestError('the request is not an object');
    const { method, params = {}, ...rest } = req;
    if (Object.keys(rest).length) throw new RequestError(`unknown fields: ${Object.keys(rest).join(', ')}`);
    if (!isMethod(method)) throw new RequestError(`unknown method "${method}"`);
    if (!isObject(params)) throw new RequestError('params must be an object');
    const request = { method, params };
    checkRequest(request);
    return request;
}

/** Check the params of a request, and drop those that are null. */
function checkRequest(request: { method: Method; params: JsonObject }): asserts request is RelayRequest {
    const { method, params } = request;
    const types: Record<string, string> = PARAMS[method];
    for (const [k, v] of Object.entries(params)) {
        if (!Object.hasOwn(types, k)) throw new RequestError(`${method} takes no param "${k}"`);
        if (v !== undefined && v !== null && typeof v !== types[k]) {
            throw new RequestError(`${method}'s param "${k}" must be a ${types[k]}`);
        }
    }
    request.params = Object.fromEntries(Object.entries(params).filter(([, v]) => v !== undefined && v !== null));
    if (method === 'presence' && !SHOWS.some((s) => s === params.show)) {
        throw new RequestError(`presence's show must be ${SHOWS.join(', ')}`);
    }
}

/**
 * Listen on a socket for one account. `onRequest(line, signal)` answers a
 * line with an object to send back; `signal` aborts when the client hangs up
 * before the answer, so work that hasn't started yet can be dropped. The directory is made 0700 if it's missing (a
 * launcher may have made it already); the socket keeps the mode umask gives it.
 */
export function listen(path: string, onRequest: (line: string, signal: AbortSignal) => Answer | Promise<Answer>): Promise<Server> {
    const dir = dirname(path);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700); // A launcher may have made it.
    rmSync(path, { force: true }); // Left by a relay that died.
    // The socket keeps the mode umask gives it: the 0700 directory is what
    // keeps other users out. A chmod of the path could follow a symlink an agent
    // put in its place.
    let open = 0;
    // Not half-open: a client that shuts its side has gone, and its queued
    // handoff is dropped. Clients keep their side open until the answer.
    const server = createServer((conn) => {
        conn.setEncoding('utf8');
        conn.on('error', () => {}); // The client went away.
        let timer: NodeJS.Timeout | undefined;
        // Not conn.setTimeout(), which a client that keeps sending puts off.
        const dropAfter = (ms: number) => {
            clearTimeout(timer);
            timer = setTimeout(() => conn.destroy(), ms);
        };
        conn.on('close', () => clearTimeout(timer));
        // Not destroyed at once: closing a Unix socket with unread data can
        // reset it, and lose the answer before the client reads it.
        const finish = (answer: Answer) => {
            if (conn.destroyed) return;
            conn.end(`${JSON.stringify(answer)}\n`);
            dropAfter(LINGER_MS);
        };
        if (open >= MAX_CONNECTIONS) {
            conn.resume(); // Unread, the client's end would never be seen.
            finish(failure(1, 'the relay is busy with this agent\'s other requests'));
            return;
        }
        open++;
        let counted = true;
        const done = () => {
            if (counted) open--;
            counted = false;
        };
        let buf = '';
        let answered = false;
        const gone = new AbortController();
        conn.on('close', () => {
            done();
            gone.abort();
        });
        dropAfter(LINE_TIMEOUT_MS);
        conn.on('data', async (chunk: string) => {
            if (answered) return;
            buf += chunk;
            const nl = buf.indexOf('\n');
            if (nl === -1) {
                if (buf.length > MAX_LINE) conn.destroy();
                return;
            }
            if (nl > MAX_LINE) {
                conn.destroy();
                return;
            }
            answered = true;
            clearTimeout(timer); // A handoff takes a while.
            let answer: Answer;
            try {
                answer = await onRequest(buf.slice(0, nl), gone.signal);
            } catch (e) {
                answer = failure(1, messageOf(e));
            }
            done();
            finish(answer);
        });
    });
    server.maxConnections = MAX_OPEN;
    // Such as EMFILE on accept: the relay carries on, and the client retries.
    server.on('error', () => {});
    return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(path, () => {
            server.off('error', reject);
            resolve(server);
        });
    });
}

/**
 * Stop serving a socket and remove it. Its directory stays: a sandbox may
 * have it mounted, and would never see a socket in a new one made in its
 * place.
 */
export function unlisten(server: Server | null | undefined, path: string): void {
    server?.close();
    try {
        rmSync(path, { force: true });
    } catch {
        // Not a socket any more, such as a directory an agent put there.
    }
}

/** The directories under a runtime dir, each named after an agent account. */
export function socketDirs(root: string): string[] {
    try {
        return readdirSync(root, { withFileTypes: true })
            .filter((d) => d.isDirectory())
            .map((d) => d.name);
    } catch {
        return [];
    }
}

/** The accounts that get a socket: every agent account of the configured workspaces. */
export const socketAccounts = (config: Config, accounts: readonly Account[]): string[] => workspacesOf(config).flatMap((ws) => agentAccounts(ws, accounts));

/** Whether an account may be an agent's, but its config can't be read now, as while it is edited. */
export const isUnsure = (config: Config, name: string, accounts: readonly Account[]): boolean => workspacesOf(config).some((ws) => accountRole(ws, name, accounts) === 'unreadable');

/** The answer for a request that failed, with the command's exit code. */
export const failure = (exit: number, message: string): Failure => ({ ok: false, error: { exit, message } });

/** Read the relay's answer to `method`. Throws when it isn't one. */
function parseAnswer(line: string, method: Method): Answer {
    const answer: unknown = JSON.parse(line);
    if (!isObject(answer) || typeof answer.ok !== 'boolean') throw new Error('not an answer');
    if (answer.ok) return { ok: true, result: answer.result };
    const error = isObject(answer.error) ? answer.error : {};
    return failure(typeof error.exit === 'number' ? error.exit : 1, typeof error.message === 'string' ? error.message : `the relay refused the ${method} request`);
}

/**
 * Send one request to the relay on `path`, and return its answer. Rejects
 * when the relay can't be reached or answers nothing.
 */
export function request<M extends Method>(path: string, method: M, params: Params<M>, { timeout = 120_000 }: { timeout?: number } = {}): Promise<Answer> {
    return new Promise((resolve, reject) => {
        const conn = createConnection(path);
        let buf = '';
        let sent = false;
        conn.setEncoding('utf8');
        conn.setTimeout(timeout, () =>
            conn.destroy(
                sent
                    ? new NoAnswerError(`the relay gave no answer within ${timeout / 1000}s`)
                    : new Error(`no connection within ${timeout / 1000}s`),
            ),
        );
        conn.on('connect', () => {
            sent = true;
            conn.write(`${JSON.stringify({ method, params })}\n`);
        });
        conn.on('data', (chunk: string) => {
            buf += chunk;
        });
        // Once the request is out, any failure leaves it unknown whether the
        // relay acts on it.
        conn.on('error', (e) => reject(sent && !(e instanceof NoAnswerError) ? new NoAnswerError(`the relay gave no answer (${e.message})`) : e));
        conn.on('close', () => {
            const line = buf.split('\n', 1)[0] ?? '';
            try {
                resolve(parseAnswer(line, method));
            } catch {
                reject(new NoAnswerError('the relay closed the connection without an answer'));
            }
        });
    });
}

/**
 * Ask the relay on KRONIK_SOCKET, and return its result. With no socket, or
 * no relay listening on it, `local()` does it here instead, which works where
 * Herdr and Kronik's state can be reached. Throws RelayError when the relay
 * refuses, and NoAnswerError when it took the request and gave no answer.
 */
export async function viaRelay<M extends keyof Results>(
    method: M,
    params: Params<M>,
    local: () => Results[M] | Promise<Results[M]>,
    { timeout }: { timeout?: number } = {},
): Promise<Results[M]> {
    const socket = process.env.KRONIK_SOCKET;
    if (!socket) return local();
    let answer: Answer;
    try {
        answer = await request(socket, method, params, { timeout });
    } catch (e) {
        if (e instanceof NoAnswerError) throw e;
        const why = `Kronik's relay can't be reached at ${socket} (${messageOf(e)})`;
        if (!unreachable(e)) throw new Error(why);
        try {
            return await local();
        } catch (here) {
            if (here instanceof Error) here.message = `${why}, and doing it here failed: ${here.message}`;
            throw here;
        }
    }
    if (!answer.ok) throw new RelayError(answer.error.message, answer.error.exit);
    return RESULTS[method](answer.result);
}
