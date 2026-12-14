// The relay's sockets: one per agent account, through which an agent that
// can't reach Kronik's state (a sandboxed one, say) asks the relay to act for
// it. Who asks is the socket's account, never something the request says.
//
// One JSON object per line each way, and one request per connection:
//
//   {"method": "handoff", "params": {"ref": "PR 2", "model": "opus"}}
//   {"ok": true, "result": {"tab": "2.", "pane": "wJ:p2", "nick": "tab-2", "output": "..."}}
//   {"ok": false, "error": {"exit": 3, "message": "..."}}
//
// `exit` is the code the command would have exited with.
//
// The methods are all an agent may ask of Herdr: hand off, rename its own
// tab, and read its own tab and the labels of its workspace's tabs. Then a
// sandboxed agent needs no way to Herdr itself.

import { createConnection, createServer } from 'node:net';
import { chmodSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import { dirname } from 'node:path';

export const MAX_LINE = 64 * 1024;
// A client gets this long to send its request line, and a socket this many
// connections at once, so that one agent can't use up the relay's files.
export const LINE_TIMEOUT_MS = 10_000;
export const MAX_CONNECTIONS = 4;
const SHOWS = ['chat', 'dnd', 'away'];

/**
 * The relay took the request but gave no answer: it may still act on it, so
 * the request mustn't be made another way.
 */
export class NoAnswerError extends Error {}

/** The relay refused a request: `exit` is the code the command exits with. */
export class RelayError extends Error {
    constructor(message, exit = 1) {
        super(message);
        this.exit = exit;
    }
}

/** The relay isn't there: nothing listens on the socket. */
export const unreachable = (e) => ['ENOENT', 'ECONNREFUSED'].includes(e.code);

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
        breakout: 'boolean',
        dryRun: 'boolean',
    },
    presence: { show: 'string', text: 'string' },
    rename: { label: 'string' },
    tab: {},
    tabs: {},
};

/** Parse and check one request line: { method, params }. Throws RequestError. */
export function parseRequest(line) {
    let req;
    try {
        req = JSON.parse(line);
    } catch {
        throw new RequestError('the request is not JSON');
    }
    if (!req || typeof req !== 'object' || Array.isArray(req)) throw new RequestError('the request is not an object');
    const { method, params = {}, ...rest } = req;
    if (Object.keys(rest).length) throw new RequestError(`unknown fields: ${Object.keys(rest).join(', ')}`);
    if (typeof method !== 'string' || !Object.hasOwn(PARAMS, method)) throw new RequestError(`unknown method "${method}"`);
    if (!params || typeof params !== 'object' || Array.isArray(params)) throw new RequestError('params must be an object');
    for (const [k, v] of Object.entries(params)) {
        if (!Object.hasOwn(PARAMS[method], k)) throw new RequestError(`${method} takes no param "${k}"`);
        if (v !== undefined && v !== null && typeof v !== PARAMS[method][k]) {
            throw new RequestError(`${method}'s param "${k}" must be a ${PARAMS[method][k]}`);
        }
    }
    const clean = Object.fromEntries(Object.entries(params).filter(([, v]) => v !== undefined && v !== null));
    if (method === 'presence' && !SHOWS.includes(clean.show)) {
        throw new RequestError(`presence's show must be ${SHOWS.join(', ')}`);
    }
    return { method, params: clean };
}

/**
 * Listen on a socket for one account. `onRequest(line, signal)` answers a
 * line with an object to send back; `signal` aborts when the client hangs up
 * before the answer, so work that hasn't started yet can be dropped. The directory is made 0700 if it's missing (a
 * launcher may have made it already); the socket keeps the mode umask gives it.
 */
export function listen(path, onRequest) {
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
        if (open >= MAX_CONNECTIONS) {
            conn.end(`${JSON.stringify(failure(1, 'the relay is busy with this agent\'s other requests'))}\n`);
            return;
        }
        open++;
        let counted = true;
        const done = () => counted && ((counted = false), open--);
        let buf = '';
        let answered = false;
        const gone = new AbortController();
        conn.on('close', () => {
            done();
            gone.abort();
        });
        conn.setTimeout(LINE_TIMEOUT_MS, () => answered || conn.destroy());
        conn.on('data', async (chunk) => {
            if (answered) return;
            buf += chunk;
            const nl = buf.indexOf('\n');
            if (nl === -1) {
                if (buf.length > MAX_LINE) conn.destroy();
                return;
            }
            if (nl > MAX_LINE) return conn.destroy();
            answered = true;
            conn.setTimeout(0); // A handoff takes a while.
            let answer;
            try {
                answer = await onRequest(buf.slice(0, nl), gone.signal);
            } catch (e) {
                answer = failure(1, e.message);
            }
            done();
            if (!conn.destroyed) conn.end(`${JSON.stringify(answer)}\n`);
        });
    });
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
export function unlisten(server, path) {
    server?.close();
    try {
        rmSync(path, { force: true });
    } catch {
        // Not a socket any more, such as a directory an agent put there.
    }
}

/** The directories under a runtime dir that are named like an agent account. */
export function socketDirs(root) {
    try {
        return readdirSync(root, { withFileTypes: true })
            .filter((d) => d.isDirectory() && /^.+-tab-\d+$/.test(d.name))
            .map((d) => d.name);
    } catch {
        return [];
    }
}

/**
 * The accounts that get a socket: those named <prefix>-tab-<n>, for each
 * configured workspace's prefix and n from 1 to max_tabs.
 */
export function socketAccounts(config, accountNames) {
    const prefixes = new Set(Object.entries(config.workspaces).map(([k, ws]) => ws?.account_prefix ?? k.toLowerCase()));
    return accountNames.filter((name) => {
        const m = name.match(/^(.+)-tab-(\d+)$/);
        return m && prefixes.has(m[1]) && Number(m[2]) >= 1 && Number(m[2]) <= config.max_tabs;
    });
}

/** The answer for a request that failed, with the command's exit code. */
export const failure = (exit, message) => ({ ok: false, error: { exit, message } });

/**
 * Send one request to the relay on `path`, and return its answer. Rejects
 * when the relay can't be reached or answers nothing.
 */
export function request(path, method, params, { timeout = 120_000 } = {}) {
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
        conn.on('data', (chunk) => (buf += chunk));
        // Once the request is out, any failure leaves it unknown whether the
        // relay acts on it.
        conn.on('error', (e) => reject(sent && !(e instanceof NoAnswerError) ? new NoAnswerError(`the relay gave no answer (${e.message})`) : e));
        conn.on('close', () => {
            const line = buf.split('\n')[0];
            try {
                resolve(JSON.parse(line));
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
export async function viaRelay(method, params, local, { timeout } = {}) {
    const socket = process.env.KRONIK_SOCKET;
    if (!socket) return local();
    let answer;
    try {
        answer = await request(socket, method, params, { timeout });
    } catch (e) {
        if (e instanceof NoAnswerError) throw e;
        const why = `Kronik's relay can't be reached at ${socket} (${e.message})`;
        if (!unreachable(e)) throw new Error(why);
        try {
            return await local();
        } catch (here) {
            here.message = `${why}, and doing it here failed: ${here.message}`;
            throw here;
        }
    }
    if (!answer?.ok) {
        const message = answer?.error?.message ?? `the relay refused the ${method} request`;
        // A relay started before Kronik was upgraded, still running the old code.
        if (message.startsWith('unknown method')) {
            throw new RelayError(`Kronik's relay runs an older version that can't do this (${message}): ask the user to run \`kronik relay stop\`, and it starts again by itself`);
        }
        throw new RelayError(message, answer?.error?.exit ?? 1);
    }
    return answer.result;
}
