// The Docker socket a sandboxed agent gets: an HTTP server in front of the
// daemon's own socket, which passes on what policy.js allows.

import { createServer, request, STATUS_CODES } from 'node:http';
import { chmodSync, mkdirSync, rmSync } from 'node:fs';
import { dirname } from 'node:path';
import { MAX_API, Refusal, createPolicy } from './policy.js';

const MAX_JSON = 8 * 1024 * 1024;
// Nothing else a client sends reaches the daemon. It takes a form's fields for
// query parameters, say, going by the content type.
const REQUEST_HEADERS = ['x-registry-auth', 'x-registry-config'];
const HOP_BY_HOP = ['connection', 'keep-alive', 'transfer-encoding', 'upgrade', 'proxy-connection', 'trailer', 'te'];

async function readAll(stream) {
    const chunks = [];
    let size = 0;
    for await (const chunk of stream) {
        size += chunk.length;
        if (size > MAX_JSON) throw new Refusal('the body is too large', 413);
        chunks.push(chunk);
    }
    return Buffer.concat(chunks);
}

function parseBody(buf) {
    if (!buf.length) return {};
    let body;
    try {
        body = JSON.parse(buf.toString('utf8'));
    } catch {
        throw new Refusal("the body isn't JSON", 400);
    }
    if (typeof body !== 'object' || body === null || Array.isArray(body)) throw new Refusal('the body must be a JSON object', 400);
    return body;
}

/** What `ask` a daemon is, see createPolicy(). */
export const askDaemon = (socketPath) => (method, path, body) =>
    new Promise((resolve, reject) => {
        const json = body === undefined ? null : Buffer.from(JSON.stringify(body));
        const req = request({ socketPath, method, path, agent: false, headers: { host: 'docker', ...(json && { 'content-type': 'application/json', 'content-length': json.length }) } });
        req.on('error', reject);
        req.on('response', async (res) => {
            try {
                const text = (await readAll(res)).toString('utf8');
                let parsed = null;
                try {
                    parsed = JSON.parse(text);
                } catch {
                    // Not every answer is.
                }
                resolve({ status: res.statusCode, body: parsed, headers: res.headers });
            } catch (e) {
                reject(e);
            }
        });
        req.end(json ?? undefined);
    });

/** What the daemon says of itself, with no newer API than the policy knows, and no BuildKit. */
function modestHeaders(headers) {
    const out = Object.fromEntries(Object.entries(headers).filter(([k]) => !HOP_BY_HOP.includes(k)));
    if (out['api-version']) out['api-version'] = modestVersion(out['api-version']);
    if (out['builder-version']) out['builder-version'] = '1';
    return out;
}
const modestVersion = (v) => (Number(/^1\.(\d+)$/.exec(v)?.[1]) > MAX_API ? `1.${MAX_API}` : v);

function modestBody(body) {
    const out = { ...body };
    if (out.ApiVersion) out.ApiVersion = modestVersion(out.ApiVersion);
    for (const c of out.Components ?? []) if (c.Details?.ApiVersion) c.Details.ApiVersion = modestVersion(c.Details.ApiVersion);
    return out;
}

/** The status and message for an error: the policy's own, the daemon's socket's, or a fault here. */
function failure(e) {
    if (e instanceof Refusal) return { status: e.status, message: `kronik: ${e.message}` };
    if (e.syscall || e.code === 'ECONNRESET') return { status: 502, message: `kronik: the Docker daemon can't be reached (${e.message})` };
    return { status: 500, message: `kronik: the Docker proxy failed (${e.message})` };
}

/**
 * Let writes to a socket fail without ending it. A command may exit before it
 * has read its input, and what it wrote is still to be read then; Node would
 * throw that away with the socket.
 */
function keepReading(socket) {
    for (const method of ['_write', '_writev', '_final']) {
        const original = socket[method];
        socket[method] = (...args) => {
            const done = args.pop();
            original.call(socket, ...args, () => done());
        };
    }
}

/**
 * Serve an agent's Docker socket at `path`, in a directory of its own that is
 * made if it isn't there. `upstream` is the daemon's socket; `account`,
 * `roots`, `readOnly` and `guards` are createPolicy()'s. `log` gets a line for each refusal. Resolves
 * to the server once it listens.
 */
export async function serveDocker({ path, upstream, account, roots, readOnly, guards, log = () => {} }) {
    const ask = askDaemon(upstream);
    const check = createPolicy({ account, roots, readOnly, guards, ask });

    const failed = (req, e) => {
        const { status, message } = failure(e);
        log(`${status} ${req.method} ${JSON.stringify(req.url)}: ${JSON.stringify(message)}`);
        return { status, message };
    };

    /** The request to the daemon for what check() gave. */
    const forward = (req, { path: to, body, stream, upgrade }) => {
        const headers = { host: 'docker' };
        for (const name of REQUEST_HEADERS) if (req.headers[name] !== undefined) headers[name] = req.headers[name];
        const json = body === undefined ? null : Buffer.from(JSON.stringify(body));
        if (json) Object.assign(headers, { 'content-type': 'application/json', 'content-length': json.length });
        else if (stream) headers['content-type'] = stream;
        else if (req.method === 'POST' || req.method === 'PUT') headers['content-length'] = 0;
        if (upgrade) Object.assign(headers, { connection: 'Upgrade', upgrade: 'tcp' });
        const up = request({ socketPath: upstream, method: req.method, path: to, headers, agent: false });
        if (stream) req.pipe(up);
        else up.end(json ?? undefined);
        return up;
    };

    const onRequest = async (req, res) => {
        const answer = (status, body) => {
            if (res.headersSent) return res.destroy();
            req.resume(); // A client that is still sending would miss the answer.
            if (body === undefined || body === null) return res.writeHead(status).end();
            const text = Buffer.from(`${JSON.stringify(body)}\n`);
            res.writeHead(status, { 'content-type': 'application/json', 'content-length': text.length });
            return res.end(req.method === 'HEAD' ? undefined : text);
        };
        try {
            const go = await check(req.method, req.url, async () => parseBody(await readAll(req)));
            if (res.destroyed) return undefined; // The client has gone.
            if (go.answer) return answer(go.answer.status, go.answer.body);
            if (/^(\/v1\.\d+)?\/version$/.test(go.path)) {
                const { status, body } = await ask('GET', go.path);
                return answer(status, modestBody(body));
            }
            // Its client asked for no stream, as `docker exec -d` doesn't.
            const up = forward(req, { ...go, upgrade: false });
            up.on('error', (e) => {
                if (res.destroyed) return;
                const { status, message } = failed(req, e);
                answer(status, { message });
            });
            up.on('response', (from) => {
                res.writeHead(from.statusCode, modestHeaders(from.headers));
                res.flushHeaders(); // A followed log may have nothing to say for long.
                from.on('error', () => res.destroy());
                from.pipe(res);
            });
            res.on('close', () => up.destroy());
        } catch (e) {
            if (res.destroyed) return undefined;
            const { status, message } = failed(req, e);
            answer(status, { message });
        }
    };

    // Attach and exec: once the daemon agrees, the connection is a plain
    // stream both ways, each of which can end on its own.
    const onUpgrade = async (req, socket, head) => {
        socket.on('error', () => {});
        const answer = (status, type, body) => socket.end(`HTTP/1.1 ${status} ${STATUS_CODES[status] ?? ''}\r\nContent-Type: ${type}\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n${body}`);
        const fail = (e) => {
            if (socket.destroyed) return;
            const { status, message } = failed(req, e);
            answer(status, 'application/json', Buffer.from(JSON.stringify({ message })));
        };
        try {
            const body = await upgradeBody(req, socket, head);
            const go = await check(req.method, req.url, async () => parseBody(body));
            if (socket.destroyed) return;
            if (!go.upgrade) throw new Refusal("this request can't become a stream", 400);
            const up = forward(req, go);
            up.on('error', fail);
            socket.on('close', () => up.destroy());
            up.on('response', async (res) => {
                // It didn't agree: the container isn't running, say.
                try {
                    answer(res.statusCode, res.headers['content-type'] ?? 'text/plain', await readAll(res));
                } catch (e) {
                    fail(e);
                }
            });
            up.on('upgrade', (res, daemon, first) => {
                const type = res.headers['content-type'];
                socket.write(`HTTP/1.1 101 UPGRADED\r\n${type ? `Content-Type: ${type}\r\n` : ''}Connection: Upgrade\r\nUpgrade: tcp\r\n\r\n`);
                if (first.length) socket.write(first);
                keepReading(daemon);
                daemon.on('error', () => {}); // It closes too.
                daemon.on('close', () => {
                    socket.end();
                    socket.resume(); // Until the client ends its side.
                });
                socket.on('close', () => daemon.destroy());
                daemon.pipe(socket);
                socket.pipe(daemon);
            });
        } catch (e) {
            fail(e);
        }
    };

    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    chmodSync(dirname(path), 0o700);
    rmSync(path, { force: true }); // Left by an earlier one.
    // A build may take long to send, and its arguments are all in the URL.
    const server = createServer({ requestTimeout: 0, maxHeaderSize: 1024 * 1024 }, onRequest);
    server.on('upgrade', onUpgrade);
    server.on('clientError', (e, socket) => {
        if (e.code === 'ECONNRESET' || !socket.writable) return socket.destroy();
        const status = e.code === 'HPE_HEADER_OVERFLOW' ? 431 : 400;
        log(`${status} ${JSON.stringify(e.message)}`);
        return socket.end(`HTTP/1.1 ${status} ${STATUS_CODES[status]}\r\nConnection: close\r\n\r\n`);
    });
    await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(path, resolve);
    });
    server.on('error', (e) => log(e.message));
    return server;
}

/**
 * The body of a request to upgrade. Node reads it as any other's since 26;
 * before, it's the start of what comes after the headers. What
 * follows it stays in the socket, for the stream.
 */
async function upgradeBody(req, socket, head) {
    if (req.headers['transfer-encoding']) throw new Refusal('a request to upgrade must say how long its body is', 400);
    const length = Number(req.headers['content-length'] ?? 0);
    if (!Number.isSafeInteger(length) || length < 0 || length > MAX_JSON) throw new Refusal('the body is too large', 413);
    const read = await readAll(req);
    if (head.length) socket.unshift(head);
    if (read.length) return read;
    let body = Buffer.alloc(0);
    while (body.length < length) {
        const chunk = socket.read(Math.min(length - body.length, socket.readableLength || 1));
        if (chunk) body = Buffer.concat([body, chunk]);
        else if (socket.readableEnded || socket.destroyed) throw new Refusal('the body ended early', 400);
        else await new Promise((resolve) => {
            const wake = () => {
                for (const e of ['readable', 'end', 'close']) socket.off(e, wake);
                resolve();
            };
            for (const e of ['readable', 'end', 'close']) socket.on(e, wake);
        });
    }
    return body;
}
