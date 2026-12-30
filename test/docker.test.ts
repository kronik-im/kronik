// The Docker proxy, in front of a daemon that records what reaches it.

import { after, test as nodeTest } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, request, type IncomingHttpHeaders, type OutgoingHttpHeaders } from 'node:http';
import { connect } from 'node:net';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { serveDocker } from '../dist/docker/proxy.js';
import { BUILDER, ENDPOINTS, OWNER, createPolicy, outermost, type Policy } from '../dist/docker/policy.js';
import { containerOf, containersOf, execOf, imageOf, networkOf, pathStatOf, volumeOf, type Ask, type DaemonAnswer } from '../dist/docker/daemon.js';
import type { Refusal } from '../dist/docker/refusal.js';
import { idAt, makeDirsIn } from '../dist/paths.js';

// The proxy is part of the sandbox, and tells by /proc what a path leads to.
const test = (name: string, fn: () => void | Promise<void>) => void nodeTest(name, { skip: process.platform !== 'linux' && 'Linux only' }, fn);
const root = realpathSync(mkdtempSync(join(tmpdir(), 'kronik-docker-')));
const work = join(root, 'src/work');
mkdirSync(join(work, 'conf'), { recursive: true });
mkdirSync(join(root, 'secret'));
writeFileSync(join(work, 'conf/a.yml'), 'a');
symlinkSync(join(root, 'secret'), join(work, 'out'));
symlinkSync('conf', join(work, 'in'));

/** What the daemon says of a container, as far as the tests go by it. */
interface Said {
    Id?: string;
    Name?: string;
    State?: object;
    Config?: object;
    HostConfig?: Record<string, any>;
    Mounts?: object[];
    NetworkSettings?: object;
    Labels?: object;
}
/** A request that reached the daemon. */
interface Seen {
    method?: string;
    url: string;
    path: string;
    body: any;
    headers: IncomingHttpHeaders;
}
const ID = { mine: 'a'.repeat(64), theirs: 'b'.repeat(64), other: 'c'.repeat(64), net: 'd'.repeat(64), theirNet: 'e'.repeat(64) };
const byRef = (all: Said[]) => (ref: string) => all.find((o) => o.Id === ref || o.Name === ref || o.Id?.startsWith(ref));
const annotated = (account: string | null) => ({ HostConfig: { Annotations: account ? { [OWNER]: account } : null } });
const mine: Said & { HostConfig: object } = { Id: ID.mine, Name: 'mine', HostConfig: { ...annotated('test-gizmo').HostConfig, CapDrop: ['CAP_MKNOD'] } };
const containers = byRef([
    mine,
    // Run by the user, from an image an agent put the label in.
    { Id: ID.theirs, Name: 'theirs', ...annotated(null), Config: { Labels: { [OWNER]: 'test-gizmo' } } },
    { Id: ID.other, Name: 'other', ...annotated('test-bender') },
]);
const networks = byRef([
    { Id: ID.net, Name: 'net', Labels: { [OWNER]: 'test-gizmo' } },
    { Id: ID.theirNet, Name: 'their_net', Labels: {} },
]);
const ANONYMOUS = 'f'.repeat(64);
const images: Record<string, object> = {
    'reg.io/a/mine:1': { Config: { Labels: { [BUILDER]: 'test-gizmo' } } },
    'postgres:17': { Config: {}, RepoDigests: ['postgres@sha256:1'] },
    'local/only:latest': { Config: {}, RepoDigests: [] },
    'localhost:5000/x:1': { Config: {}, RepoDigests: ['localhost:5000/x@sha256:1'] },
};
const execs = { ['1'.repeat(64)]: ID.mine, ['2'.repeat(64)]: ID.theirs };

const seen: Seen[] = [];
let gate: Promise<void> | null = null; // While set, the daemon's answers wait for it.
let open = () => {};
let listed: object[] | null = []; // What the daemon lists as containers with the agent's label.
const volumes = new Map();
const upstream = join(root, 'daemon.sock');
const daemon = createServer({ maxHeaderSize: 1024 * 1024 }, async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const text = Buffer.concat(chunks).toString();
    const { url = '' } = req;
    if (gate) {
        seen.push({ path: url.replace(/^\/v1\.\d+/, '') } as Seen);
        await gate;
        seen.pop();
    }
    const [path] = url.replace(/^\/v1\.\d+/, '').split('?');
    const body = req.headers['content-type'] === 'application/json' && text ? JSON.parse(text) : text;
    seen.push({ method: req.method, url, path, body, headers: req.headers });
    const say = (status: number, value: unknown, headers = {}) => {
        res.writeHead(status, { 'content-type': 'application/json', ...headers });
        res.end(JSON.stringify(value));
    };
    const found = (o: unknown) => (o ? say(200, o) : say(404, { message: 'no such object' }));
    let m;
    if (path === '/_ping') return say(200, 'OK', { 'api-version': '1.99', 'builder-version': '2' });
    if (path === '/version') return say(200, { ApiVersion: '1.99', Components: [{ Details: { ApiVersion: '1.99' } }] });
    if (path === '/containers/json') return say(200, listed);
    if (path === '/volumes/create') {
        if (!volumes.has(body.Name)) volumes.set(body.Name, { Name: body.Name, Driver: body.Driver, Labels: body.Labels, Options: body.DriverOpts ?? null });
        return say(201, volumes.get(body.Name));
    }
    if (req.method === 'GET' && (m = /^\/containers\/([^/]+)\/json$/.exec(path)) && m[1] !== 'json') return found(containers(m[1]));
    if (req.method === 'GET' && (m = /^\/networks\/([^/]+)$/.exec(path))) return found(networks(m[1]));
    if (req.method === 'GET' && (m = /^\/volumes\/([^/]+)$/.exec(path))) return found(volumes.get(m[1]));
    if (req.method === 'GET' && (m = /^\/images\/(.+)\/json$/.exec(path))) return found(images[m[1]]);
    if ((m = /^\/exec\/([^/]+)\/json$/.exec(path))) return found(execs[m[1]] && { ContainerID: execs[m[1]] });
    if (path.endsWith('/logs')) {
        res.writeHead(200, { 'content-type': 'application/vnd.docker.raw-stream' });
        res.write('first');
        return setTimeout(() => res.end('second'), 50);
    }
    return say(200, { Id: 'new' });
});
const streams: string[] = [];
let openStreams = 0;
daemon.on('upgrade', ({ url = '' }, socket) => {
    // It isn't running: no stream.
    if (url.includes('stream=0')) return socket.end('HTTP/1.1 409 Conflict\r\nContent-Length: 11\r\n\r\n{"message"}');
    streams.push(url);
    openStreams++;
    socket.on('close', () => openStreams--);
    socket.on('error', () => {});
    socket.write('HTTP/1.1 101 UPGRADED\r\nContent-Type: application/vnd.docker.raw-stream\r\nConnection: Upgrade\r\nUpgrade: tcp\r\n\r\nhello ');
    let got = '';
    socket.on('data', (d) => (got += d));
    // The client's end says it is done sending; the answer still has to get back.
    return socket.on('end', () => socket.end(`got ${got.slice(-5)}`));
});
volumes.set('their_data', { Name: 'their_data', Driver: 'local', Labels: null, Options: null });
await new Promise<void>((r) => daemon.listen(upstream, r));
const path = join(root, 'run/docker.sock');
const refusals: string[] = [];
const server = await serveDocker({ path, upstream, account: 'test-gizmo', roots: [{ path: work, id: idAt(work) }], log: (l) => refusals.push(l) });
after(() => [server, daemon].forEach((s) => (s.closeAllConnections(), s.close())));

type Asked = [method: string, url: string, body?: unknown, headers?: OutgoingHttpHeaders];
/** Ask the proxy: { status, body, headers, sent }, `sent` being what reached the daemon for it. */
const ask = (...[method, url, body, headers = {}]: Asked) =>
    new Promise<{ status: number; body: any; headers: IncomingHttpHeaders; sent: Seen; all: Seen[] }>((resolve, reject) => {
        seen.length = 0;
        const text = body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body);
        const req = request(
            {
                socketPath: path,
                agent: false,
                method,
                path: url.startsWith('!') ? url.slice(1) : `/v1.50${url}`,
                headers: { ...(text && { 'content-type': 'application/json' }), ...headers },
            },
            async (res) => {
                let out = '';
                for await (const c of res) out += c;
                let parsed = out;
                try {
                    parsed = JSON.parse(out);
                } catch {
                    // Text.
                }
                resolve({ status: res.statusCode!, body: parsed, headers: res.headers, sent: seen.at(-1)!, all: [...seen] });
            },
        );
        req.on('error', reject);
        req.end(text);
    });
const refused = async (why: RegExp, ...args: Asked) => {
    const r = await ask(...args);
    assert.ok([400, 403].includes(r.status), `${args[1]} ${JSON.stringify(args[2])} gave ${r.status}`);
    assert.match(r.body.message, why);
    // Looking an object up is all that may have reached the daemon, nor may volumes be left behind.
    for (const s of r.all) assert.ok(s.method === 'GET', `${s.method} ${s.url} was passed on`);
    return r;
};
const create = (HostConfig: object, more = {}): Asked => ['POST', '/containers/create', { Image: 'alpine', HostConfig, ...more }];
const created = async (...args: Parameters<typeof create>) => {
    const r = await ask(...create(...args));
    assert.equal(r.status, 200, r.body.message);
    return r.sent.body;
};

test('only listed endpoints pass', async () => {
    for (const p of [
        '/swarm/init',
        '/services/create',
        '/secrets/create',
        '/configs/create',
        '/plugins/pull',
        '/commit',
        '/auth',
        '/images/load',
        '/containers/mine/attach/ws',
    ])
        await refused(/isn't allowed/, 'POST', p, {});
    for (const p of ['/nodes', '/tasks', '/system/df', '/images/get', '/images/postgres:17/get', '/images/postgres:17/history'])
        await refused(/isn't allowed/, 'GET', p);
    for (const p of ['containers', 'images', 'networks', 'volumes', 'build']) await refused(/pruning isn't allowed/, 'POST', `/${p}/prune`);
    for (const p of ['/session', '/grpc', '!/grpc']) await refused(/DOCKER_BUILDKIT=0/, 'POST', p);
    assert.equal((await ask('GET', '/info')).status, 200);
});

test("a path can't be spelled so that the daemon reads another", async () => {
    for (const p of ['/containers/mine/../theirs/json', '/containers//theirs/json', '/containers/%74heirs/json', '/./info', '/images/a/../../info/json'])
        await refused(/isn't allowed/, 'GET', p);
    await refused(/must name the API version/, 'GET', '!/info');
    for (const v of ['1.44', '1.53', '1.24']) await refused(/API version/, 'GET', `!/v${v}/info`);
    await refused(/must name the API version/, 'GET', '!/v2.0/info');
});

test('clients are told of no newer API than the rules cover, and no BuildKit', async () => {
    const ping = await ask('GET', '!/_ping');
    assert.equal(ping.headers['api-version'], '1.52');
    assert.equal(ping.headers['builder-version'], '1');
    const { body } = await ask('GET', '/version');
    assert.deepEqual([body.ApiVersion, body.Components[0].Details.ApiVersion], ['1.52', '1.52']);
});

test('query parameters: only those listed, once, and none from a form', async () => {
    await refused(/ps_args isn't allowed/, 'GET', '/containers/mine/top?ps_args=aux');
    await refused(/checkpoint isn't allowed/, 'POST', '/containers/mine/start?checkpoint=x');
    await refused(/there twice/, 'GET', '/containers/json?all=1&all=0');
    await refused(/fromSrc isn't allowed/, 'POST', '/images/create?fromSrc=http://x/');
    const r = await ask('POST', '/containers/mine/start', 'checkpoint=x', { 'content-type': 'application/x-www-form-urlencoded', 'x-other': '1' });
    assert.equal(r.sent.body, '');
    assert.deepEqual([r.sent.headers['content-type'], r.sent.headers['x-other']], [undefined, undefined]);
});

test('a container gets its owner, which the agent can neither set nor forge', async () => {
    const body = await created({}, { Labels: { a: 'b' } });
    assert.deepEqual(body.HostConfig.Annotations, { [OWNER]: 'test-gizmo' });
    assert.deepEqual(body.Labels, { a: 'b', [OWNER]: 'test-gizmo' });
    assert.ok((await ask('POST', '/containers/create', { Image: 'x' })).sent.body.HostConfig.Annotations, 'without a HostConfig too');
    await refused(/Kronik's to set/, ...create({}, { Labels: { [OWNER]: 'test-bender' } }));
    await refused(/Annotations isn't allowed/, ...create({ Annotations: { [OWNER]: 'test-bender' } }));
    // It has the label, from its image, and not the annotation.
    await refused(/isn't yours/, 'POST', '/containers/theirs/start');
});

test('options that reach into the host are refused', async () => {
    const options = {
        Privileged: true,
        CapAdd: ['SYS_ADMIN'],
        Devices: [{ PathOnHost: '/dev/sda' }],
        DeviceRequests: [{ Count: -1 }],
        DeviceCgroupRules: ['a *:* rwm'],
        SecurityOpt: ['seccomp=unconfined'],
        Sysctls: { a: '1' },
        PidMode: 'host',
        IpcMode: 'host',
        UTSMode: 'host',
        UsernsMode: 'host',
        CgroupnsMode: 'host',
        CgroupParent: '/x',
        NetworkMode: 'host',
        Runtime: 'other',
        VolumeDriver: 'other',
        StorageOpt: { size: '1' },
        MaskedPaths: [],
        ReadonlyPaths: [],
        LogConfig: { Type: 'syslog' },
        OomScoreAdj: -1000,
        Links: ['theirs:x'],
        SomethingNew: 1,
    };
    for (const [k, v] of Object.entries(options)) await refused(k === 'NetworkMode' ? /host's network/ : new RegExp(k), ...create({ [k]: v }));
    await refused(/without a Type/, ...create({ LogConfig: { Type: '', Config: { 'syslog-address': 'x' } } }));
    // Clients send all fields, empty.
    const empty = await created({
        Privileged: false,
        CapAdd: null,
        Devices: [],
        SecurityOpt: null,
        PidMode: '',
        MaskedPaths: null,
        SomethingNew: '',
        NetworkMode: 'default',
        Memory: 5,
    });
    assert.deepEqual(Object.keys(empty.HostConfig).sort(), ['Annotations', 'CapDrop', 'Memory', 'Mounts', 'NetworkMode', 'PidMode']);
});

test("fields in another case, or there twice, don't get past the check", async () => {
    await refused(/hostconfig isn't allowed/, 'POST', '/containers/create', { Image: 'x', hostconfig: { Privileged: true } });
    await refused(/HostConfig.privileged isn't allowed/, ...create({ privileged: true }));
    const r = await ask('POST', '/containers/create', '{"HostConfig":{"Privileged":true},"HostConfig":{"Memory":1}}');
    assert.equal(r.sent.body.HostConfig.Privileged, undefined);
    await refused(/isn't JSON/, 'POST', '/containers/create', '{');
    await refused(/must be a JSON object/, 'POST', '/containers/create', '[]');
});

test('a bind becomes a subpath of a read-only volume of the directory it is in', async () => {
    const bind = (Source: string, ReadOnly = true) => ({ Type: 'bind', Source, Target: '/m', ReadOnly });
    const mounted = async (host: object) => (await created(host)).HostConfig.Mounts[0];
    const mount = await mounted({ Binds: [`${work}/conf/a.yml:/m:ro`] });
    assert.match(mount.Source, /^kronik-bind-/);
    assert.deepEqual(mount, { Type: 'volume', Source: mount.Source, Target: '/m', ReadOnly: true, VolumeOptions: { NoCopy: true, Subpath: 'conf/a.yml' } });
    assert.deepEqual(volumes.get(mount.Source).Options, { type: 'none', o: 'bind,ro', device: work });
    assert.deepEqual(await mounted({ Mounts: [bind(join(work, 'conf/a.yml'))] }), mount);
    assert.equal((await mounted({ Mounts: [bind(join(work, 'in/a.yml'))] })).VolumeOptions.Subpath, 'conf/a.yml');
    assert.equal((await mounted({ Mounts: [bind(work)] })).VolumeOptions.Subpath, undefined);

    for (const mode of ['', ':rw', ':z,ro', ':ro,shared'])
        await refused(/is read-only for this agent|isn't allowed/, ...create({ Binds: [`${work}/conf:/m${mode}`] }));
    await refused(/is read-only for this agent.*rw_dirs/, ...create({ Mounts: [bind(work, false)] }));
    await refused(/is read-only for this agent.*rw_dirs/, ...create({ Binds: [`${work}:/m`] }));
    for (const p of ['/', '/etc', join(root, 'secret'), root, `${work}2`, `${work}/../../secret`])
        await refused(/isn't in one of this agent's directories.*ref_dirs.*rw_dirs/, ...create({ Mounts: [bind(p)] }));
    // The same answer, or it would tell which files there are on the host.
    const answers = [];
    for (const name of ['out', 'nothing']) answers.push(await refused(/doesn't exist, or leads out of/, ...create({ Mounts: [bind(join(work, name))] })));
    assert.equal(answers[0].body.message.replace('/out ', '/nothing '), answers[1].body.message);
    assert.equal(answers[0].status, answers[1].status);
    await refused(/type "image"/, ...create({ Mounts: [{ Type: 'image', Source: 'x', Target: '/m' }] }));
    await refused(/Propagation/, ...create({ Mounts: [{ ...bind(work), BindOptions: { Propagation: 'rshared' } }] }));

    // Another volume in the place of Kronik's.
    const { Options } = volumes.get(mount.Source);
    volumes.get(mount.Source).Options = { ...Options, device: '/' };
    const other = await ask(...create({ Mounts: [bind(work)] }));
    assert.match(other.body.message, /isn't the one Kronik makes/);
    assert.equal(other.sent.path, '/volumes/create');
    volumes.get(mount.Source).Options = Options;
    // The directory itself, swapped for a link.
    mine.Mounts = [{ Name: mount.Source }];
    assert.equal((await ask('POST', '/containers/mine/start')).status, 200);
    renameSync(work, `${work}.old`);
    symlinkSync(join(root, 'secret'), work);
    try {
        await refused(/has moved since/, ...create({ Mounts: [bind(work)] }));
        // Nor another directory, to which no link leads.
        renameSync(work, `${work}.first`);
        mkdirSync(work);
        await refused(/has moved since/, ...create({ Mounts: [bind(work)] }));
        await refused(/isn't a directory this agent binds from now/, 'POST', '/containers/mine/start');
        renameSync(work, `${work}.new`);
        renameSync(`${work}.first`, work);
    } finally {
        renameSync(work, `${work}.link`);
        renameSync(`${work}.old`, work);
    }
    volumes.get(mount.Source).Options = { ...Options, device: '/elsewhere' };
    for (const [method, what] of [
        ['POST', 'restart'],
        ['HEAD', 'archive?path=/'],
        ['GET', 'archive?path=/'],
        ['PUT', 'archive?path=/'],
    ]) {
        const r = await ask(method, `/containers/mine/${what}`);
        assert.equal(r.status, 403, `${method} ${what}`);
        assert.ok(r.all.every((s) => s.method === 'GET' && s.path.endsWith(s.path.startsWith('/volumes') ? mount.Source : '/json')));
    }
    // It's in a container of the agent's, and still not the agent's.
    listed = [{ Id: ID.mine, Mounts: [{ Type: 'volume', Name: mount.Source }] }];
    await refused(/isn't yours/, 'DELETE', `/volumes/${mount.Source}`);
    await refused(/is Kronik's/, ...create({ Binds: [`${mount.Source}:/m`] }));
    listed = [];
    volumes.get(mount.Source).Options = Options;
    delete mine.Mounts;
});

test('links are followed only as long as they stay inside', async () => {
    const at = async (name: string) => ask(...create({ Binds: [`${join(work, name)}:/m:ro`] }));
    const link = (target: string, name: string) => symlinkSync(target, join(work, name));
    link(join(work, 'conf'), 'absolute');
    link('absolute/../in/a.yml', 'chain');
    link('loop', 'loop');
    // Both lead back in, by way of a directory outside that is there, and one that isn't.
    link(`${root}/secret/../src/work/conf`, 'by-secret');
    link(`${root}/nothing/../src/work/conf`, 'by-nothing');
    link('../../secret/../src/work/conf', 'up-and-back');
    assert.equal((await at('absolute')).sent.body.HostConfig.Mounts[0].VolumeOptions.Subpath, 'conf');
    assert.equal((await at('chain')).sent.body.HostConfig.Mounts[0].VolumeOptions.Subpath, 'conf/a.yml');
    for (const name of ['by-secret', 'by-nothing', 'up-and-back', 'loop', 'conf/a.yml/x']) {
        const r = await at(name);
        assert.deepEqual([r.status, /doesn't exist, or leads out/.test(r.body.message)], [403, true], name);
    }
});

interface Mount {
    Type?: string;
    Source: string;
    Target: string;
    ReadOnly?: boolean;
    VolumeOptions?: { Subpath?: string };
}
interface WriterSpec {
    roots: { path: string; writable?: boolean; base?: string }[];
    readOnly?: string[];
    guards?: string[];
}
/** A policy of its own, on directories made for the test: `bind()` gives a container's mounts, `start()` checks one with them. */
function writer(name: string, dirs: string[], spec: WriterSpec) {
    const top = join(root, name);
    for (const d of dirs) mkdirSync(join(top, d), { recursive: true });
    const at = (p: string) => (p ? join(top, p) : top);
    const made = new Map();
    let mounts: Mount[] = [];
    const asked: string[] = []; // Of the daemon, but for lookups.
    const container: Said & { on?: ((act: string) => unknown) | null } = {}; // What else it says of the container.
    const inside: Record<string, string | null> = {}; // Its links, and what isn't there, by path.
    const image: { Volumes?: object } = {};
    const ask = async (method: string, path: string, body?: any): Promise<Partial<DaemonAnswer>> => {
        if (path.includes('/images/')) return { status: 200, body: { Config: image } };
        if (method === 'HEAD') {
            const at = new URLSearchParams(path.split('?')[1]).get('path')!;
            if (inside[at] === null) return { status: 404, headers: {} };
            return {
                status: 200,
                headers: {
                    'x-docker-container-path-stat': Buffer.from(
                        JSON.stringify({ name: at, mode: inside[at] ? 2 ** 27 + 0o777 : 2 ** 31 + 0o755, linkTarget: inside[at] ?? '' }),
                    ).toString('base64'),
                },
            };
        }
        const act = /\/containers\/(?:\w+\/)?(start|stop|create)\b/.exec(path)?.[1];
        if (act) {
            asked.push(act);
            await container.on?.(act);
            return act === 'create' ? { status: 201, body: { Id: ID.mine, Warnings: null, given: body } } : { status: 204, body: null };
        }
        if (path.endsWith('/volumes/create')) {
            if (!made.has(body.Name)) made.set(body.Name, { Name: body.Name, Driver: 'local', Labels: body.Labels, Options: body.DriverOpts });
            return { status: 201, body: made.get(body.Name) };
        }
        const volume = /\/volumes\/([^/]+)$/.exec(path);
        if (volume) return made.has(volume[1]) ? { status: 200, body: made.get(volume[1]) } : { status: 404 };
        return {
            status: 200,
            body: {
                Id: ID.mine,
                State: container.State,
                Config: container.Config,
                HostConfig: { CapDrop: ['CAP_MKNOD'], ...annotated('me').HostConfig, Mounts: mounts, ...container.HostConfig },
                Mounts: mounts.map((m) => ({ Name: m.Source, Destination: m.Target })),
            },
        };
    };
    const policyFor = ({ roots, readOnly = [], guards = [] }: WriterSpec) =>
        createPolicy({
            account: 'me',
            roots: roots.map(({ path, base, ...r }) => ({
                ...r,
                path: at(path),
                id: idAt(at(path)),
                ...(base !== undefined && { base: { path: at(base), id: idAt(at(base)) } }),
            })),
            readOnly: readOnly.map(at),
            guards: guards.map(at),
            ask: ask as Ask,
        });
    let check = policyFor(spec);
    const post = (path: string, body = {}) => check('POST', `/v1.50/containers/${path}`, async () => body);
    const host = async (HostConfig: object) => ((await post('create', { Image: 'x', HostConfig })).body as { HostConfig: any }).HostConfig;
    return {
        at,
        asked,
        container,
        image,
        inside,
        check: (...args: Parameters<Policy>) => check(...args),
        host,
        post: (...args: Parameters<typeof post>) => post(...args),
        bind: async (...binds: string[]): Promise<Mount[]> => (await host({ Binds: binds.map((b) => at(b)) })).Mounts,
        // As [target, path on the host, whether it is read-only].
        seen: (list: Mount[]) =>
            list.map((m) => [m.Target, relative(top, join(made.get(m.Source).Options.device, m.VolumeOptions?.Subpath ?? '')), m.ReadOnly]),
        start: (list: Mount[], how = 'mine/start') => ((mounts = list), post(how)),
        copyInto: (list: Mount[]) => ((mounts = list), check('PUT', '/v1.50/containers/mine/archive?path=/', async () => ({}))),
        reset: (other: WriterSpec) => (check = policyFor(other)),
        volume: (m: Mount) => made.get(m.Source).Options,
    };
}

test('a bind is writable where the agent can write, and only there', async () => {
    const w = writer('rw', ['ref/work/src', 'other/kept', 'other/free'], {
        roots: [{ path: 'ref' }, { path: 'ref/work', writable: true }, { path: 'other', writable: true }],
        readOnly: ['other/kept'],
    });
    const [m] = await w.bind('ref/work/src:/m');
    assert.deepEqual(m, { Type: 'volume', Source: m.Source, Target: '/m', ReadOnly: false, VolumeOptions: { NoCopy: true, Subpath: 'src' } });
    // Not of the read-only directory around it, which a swapped link could lead into.
    assert.deepEqual(w.volume(m), { type: 'none', o: 'bind', device: w.at('ref/work') });
    assert.equal((await w.host({ Mounts: [{ Type: 'bind', Source: w.at('ref/work'), Target: '/m' }] })).Mounts[0].ReadOnly, false);
    await assert.rejects(w.bind('ref:/m'), /is read-only for this agent, so it can only be bound read-only.*rw_dirs/);
    assert.deepEqual(w.seen(await w.bind('ref:/m:ro')), [['/m', 'ref', true]]);
    // One with a read-only directory in it has none, wherever the bind is.
    await assert.rejects(w.bind('other/kept:/m'), /is read-only for this agent/);
    for (const p of ['other', 'other/free']) await assert.rejects(w.bind(`${p}:/m`), /can't be bound writable: .*other\/kept/);
    assert.deepEqual(w.seen(await w.bind('other/free:/m:ro')), [['/m', 'other/free', true]]);
    // Nor through a link.
    symlinkSync(w.at('ref'), w.at('ref/work/up'));
    await assert.rejects(w.bind('ref/work/up:/m'), /is read-only for this agent/);
});

test("git's hooks stay read-only in a writable bind, and nothing around them can be moved", async () => {
    const guards = ['w/repo/.git/hooks', 'w/repo/trees/a/.git'];
    const w = writer('git', ['w/repo/.git/hooks', 'w/repo/.git/refs', 'w/repo/trees/a/src'], { roots: [{ path: 'w', writable: true }], guards });
    writeFileSync(w.at('w/repo/trees/a/.git'), 'gitdir: x');
    const sorted = async (...b: string[]) => w.seen(await w.bind(...b)).sort();
    assert.deepEqual(await sorted('w:/m/'), [
        ['/m', 'w', false],
        ['/m/repo', 'w/repo', false],
        ['/m/repo/.git', 'w/repo/.git', false],
        ['/m/repo/.git/hooks', 'w/repo/.git/hooks', true],
        ['/m/repo/trees', 'w/repo/trees', false],
        ['/m/repo/trees/a', 'w/repo/trees/a', false],
        ['/m/repo/trees/a/.git', 'w/repo/trees/a/.git', true],
    ]);
    assert.deepEqual(await sorted('w/repo/.git:/g'), [
        ['/g', 'w/repo/.git', false],
        ['/g/hooks', 'w/repo/.git/hooks', true],
    ]);
    assert.deepEqual(await sorted('w/repo/.git/refs:/g'), [['/g', 'w/repo/.git/refs', false]]);
    assert.equal((await sorted('w:/m:ro')).length, 1);
    for (const p of ['w/repo/.git/hooks', 'w/repo/trees/a/.git', 'w/repo/.git/hooks/new'])
        await assert.rejects(w.bind(`${p}:/h`), /read-only for this agent|can't write there/);
    // What the agent mounts there itself takes the place of a pin, not of the others.
    assert.deepEqual(await sorted('w/repo:/m', 'w/repo/.git:/m/.git', 'w/repo/trees/a:/m/trees'), [
        ['/m', 'w/repo', false],
        ['/m/.git', 'w/repo/.git', false],
        ['/m/.git/hooks', 'w/repo/.git/hooks', true],
        ['/m/trees', 'w/repo/trees/a', false],
        ['/m/trees/.git', 'w/repo/trees/a/.git', true],
    ]);
    // So does an anonymous volume, which keeps a container from the repo's own.
    const body = async (...paths: string[]) =>
        (
            (await w.post('create', { Image: 'x', HostConfig: { Binds: [`${w.at('w/repo')}:/m`] }, Volumes: Object.fromEntries(paths.map((p) => [p, {}])) }))
                .body as { HostConfig: { Mounts: Mount[] } }
        ).HostConfig.Mounts;
    assert.deepEqual(
        w
            .seen(await body('/m/.git/'))
            .map(([t]) => t)
            .sort(),
        ['/m', '/m/trees', '/m/trees/a', '/m/trees/a/.git'],
    );
    assert.equal((await body('/m', '/elsewhere')).length, 6);
    // And so do a volume of the image's, a tmpfs, and what comes from another container.
    const masked = ['/m', '/m/trees', '/m/trees/a', '/m/trees/a/.git'];
    const Binds = [`${w.at('w/repo')}:/m`];
    const targets = async (more: object) =>
        w
            .seen((await w.host({ Binds, ...more })).Mounts)
            .map(([t]) => t)
            .sort();
    assert.deepEqual(await targets({ Tmpfs: { '/m/.git/': '' } }), masked);
    for (const t of ['/m', '/m/', '/x/../m']) await assert.rejects(targets({ Tmpfs: { [t]: '' } }), /both a tmpfs and another mount/);
    await w.start([{ Source: 'data', Target: '/m/.git' }]);
    assert.deepEqual(await targets({ VolumesFrom: ['mine'] }), masked);
    const unmasked = await w.bind('w/repo:/m');
    w.image.Volumes = { '/m/.git': {} };
    assert.deepEqual(await targets({}), masked);
    const { Mounts: hidden } = await w.host({ Binds });
    delete w.image.Volumes;
    // As the daemon has them then: the image's volume is there, or lost to a pin.
    w.container.Config = { Volumes: { '/m/.git': {} } };
    await w.start(hidden);
    await assert.rejects(w.start(unmasked), /repo's own files/);
    w.container.Config = {};
    await assert.rejects(w.start(hidden), /hooks writable/);
    // Each start looks again.
    const mounts = await w.bind('w/repo:/m');
    await w.start(mounts);
    for (const m of mounts.slice(1)) await assert.rejects(w.start(mounts.filter((x) => x !== m)), /hooks writable/);
    const src = await w.bind('w/repo/trees/a/src:/m');
    await w.start(src);
    renameSync(w.at('w/repo/trees/a/src'), w.at('w/old'));
    symlinkSync(w.at('w/repo/.git/hooks'), w.at('w/repo/trees/a/src'));
    for (const how of ['mine/start', 'mine/restart']) await assert.rejects(w.start(src, how), /leads elsewhere now/);
    await assert.rejects(w.bind('w/repo/trees/a/src:/m'), /is read-only for this agent/);
    w.reset({ roots: [{ path: 'w' }], guards });
    await assert.rejects(w.start(mounts), /isn't a directory this agent binds from now/);
});

test('a worktree is bound from the checkout around it, where another agent can move it', async () => {
    const roots = [{ path: 'repo/trees/a', base: 'repo', writable: true }];
    const w = writer('base', ['repo/trees/a/src', 'repo/lib'], { roots });
    const [m] = await w.bind('repo/trees/a/src:/m');
    assert.deepEqual([w.volume(m).device, m.VolumeOptions?.Subpath], [w.at('repo'), 'trees/a/src']);
    await w.start([m]);
    await assert.rejects(w.bind('repo/lib:/m'), /isn't in one of/);
    w.reset({ roots, readOnly: ['repo/lib'] });
    assert.equal(w.volume((await w.bind('repo/trees/a/src:/m'))[0]).device, w.at('repo/trees/a'));
});

test('a container starts only when nothing is mounted through a link of its own', async () => {
    const w = writer('through', ['w/repo/.git/hooks', 'w/repo/src'], { roots: [{ path: 'w', writable: true }], guards: ['w/repo/.git/hooks'] });
    const mounts = await w.bind('w/repo:/srv/app');
    assert.equal((await w.start(mounts)).answer?.status, 204);
    // Nor when it is another mount that goes through one, which could cover the first.
    const both = [...mounts, { Type: 'volume', Source: 'data', Target: '/a/b/c' }];
    for (const [list, link] of [
        [mounts, '/srv'],
        [mounts, '/srv/app'],
        [mounts, '/srv/app/.git'],
        [both, '/a/b'],
        [mounts, '/dev/shm'],
    ] as [Mount[], string][]) {
        w.inside[link] = '/elsewhere';
        w.asked.length = 0;
        await assert.rejects(w.start(list), /is a link in this container/, link);
        assert.deepEqual(w.asked, []);
        delete w.inside[link];
    }
    w.container.HostConfig = { Tmpfs: { '/t/x': '' } };
    w.inside['/t'] = '/srv';
    await assert.rejects(w.start(mounts), /\/t is a link/);
    w.container.HostConfig = {};
    // What isn't there is made by the daemon.
    w.inside['/srv'] = null;
    await w.start(mounts);
    await assert.rejects(w.start([...mounts, { Type: 'volume', Source: 'data', Target: '/proc/x' }]), /nothing can be mounted at \/proc/);
    // With nothing read-only in the bind it doesn't matter.
    w.inside['/srv'] = '/elsewhere';
    await w.start(await w.bind('w/repo/src:/srv/app'));
});

test('a container with a writable bind near a git repo starts only through Kronik, and is checked while stopped', async () => {
    const w = writer('held', ['w/repo/.git/hooks', 'w/repo/src', 'plain'], {
        roots: [
            { path: 'w', writable: true },
            { path: 'plain', writable: true },
        ],
        guards: ['w/repo/.git/hooks'],
    });
    const RestartPolicy = { Name: 'unless-stopped' };
    const { answer } = (await w.post('create', { HostConfig: { Binds: [`${w.at('w/repo/src')}:/m`], RestartPolicy } })) as {
        answer: { status: number; body: any };
    };
    assert.deepEqual([answer.status, answer.body.given.HostConfig.RestartPolicy, answer.body.Warnings.length], [201, { Name: 'no' }, 1]);
    assert.match(answer.body.Warnings[0], /"unless-stopped" is left out/);
    assert.deepEqual((await w.host({ Binds: [`${w.at('plain')}:/m`], RestartPolicy })).RestartPolicy, RestartPolicy);
    assert.deepEqual((await w.host({ Binds: [`${w.at('w/repo/src')}:/m:ro`], RestartPolicy })).RestartPolicy, RestartPolicy);
    // The daemon reads a name in any case.
    for (const other of [{ name: 'always' }, { NAME: 'always' }, { Name: 'no', name: 'always' }])
        await assert.rejects(w.host({ Binds: [`${w.at('w/repo/src')}:/m`], RestartPolicy: other }), /RestartPolicy\.name isn't allowed/i);
    assert.deepEqual((await w.host({ RestartPolicy: { Name: 'on-failure', MaximumRetryCount: 3 } })).RestartPolicy, {
        Name: 'on-failure',
        MaximumRetryCount: 3,
    });
    const src = await w.bind('w/repo/src:/m');
    w.container.HostConfig = { RestartPolicy };
    await assert.rejects(w.start(src), /may start this container by itself/);
    w.container.HostConfig = { AutoRemove: true };
    await assert.rejects(w.start(src, 'mine/restart'), /would remove this one/);
    w.container.HostConfig = {};
    // Swapped while it stops.
    w.asked.length = 0;
    w.container.on = (act: string) => {
        if (act !== 'stop') return;
        renameSync(w.at('w/repo/src'), w.at('w/src'));
        symlinkSync(w.at('w/repo/.git/hooks'), w.at('w/repo/src'));
    };
    await assert.rejects(w.start(src, 'mine/restart?t=1'), /leads elsewhere now/);
    assert.deepEqual(w.asked, ['stop']);
    w.container.on = null;
    rmSync(w.at('w/repo/src'));
    renameSync(w.at('w/src'), w.at('w/repo/src'));
    // Two at once: the second is checked when the first is through.
    w.asked.length = 0;
    w.container.on = () => new Promise((r) => setTimeout(() => r((w.container.State = { Running: true })), 20));
    const two = await Promise.all([w.start(src), w.start(src)]);
    assert.deepEqual([two.map((r) => r.answer?.status), w.asked], [[204, 304], ['start']]);
});

test('a container is used only while the agent may have what it binds', async () => {
    const w = writer('use', ['w'], { roots: [{ path: 'w', writable: true }] });
    const mounts = await w.bind('w:/m');
    await w.start(mounts, 'mine/exec');
    assert.ok((await w.start(mounts, 'mine/attach')).upgrade);
    await w.host({ PidMode: 'container:mine' });
    w.container.HostConfig = { CapDrop: null };
    await assert.rejects(w.host({ PidMode: 'container:mine' }), /from before Kronik kept/);
    w.container.HostConfig = {};
    w.reset({ roots: [{ path: 'w' }] });
    assert.ok((await w.start(mounts, 'mine/attach')).upgrade);
    w.container.State = { Running: true };
    for (const how of ['mine/exec', 'mine/attach']) await assert.rejects(w.start(mounts, how), /isn't a directory this agent binds from now/);
    await assert.rejects(w.host({ PidMode: 'container:mine' }), /isn't a directory this agent binds from now/);
});

test('where to mount something is an absolute path, however it is spelled', async () => {
    const w = writer('target', ['w'], { roots: [{ path: 'w', writable: true }] });
    const mount = async (Target: unknown, Type = 'volume') => (await w.host({ Mounts: [{ Type, Target }] })).Mounts[0].Target;
    for (const type of ['volume', 'tmpfs']) {
        assert.equal(await mount('/a/../b/', type), '/b');
        for (const bad of [undefined, '', 'x', 5]) await assert.rejects(mount(bad, type), /must be/);
    }
});

test('a directory that is made anew gets a volume of its own', async () => {
    const spec = { roots: [{ path: 'w', writable: true }] };
    const w = writer('anew', ['w'], spec);
    const [first] = await w.bind('w:/m');
    renameSync(w.at('w'), w.at('old')); // Kept, as in a container, so that its inode stays taken.
    mkdirSync(w.at('w'));
    w.reset(spec);
    const [second] = await w.bind('w:/m');
    assert.notEqual(first.Source, second.Source);
    await w.start([second]);
    await assert.rejects(w.start([first]), /can't write now/);
});

test('a container can leave no device file in a writable bind', async () => {
    const w = writer('dev', ['w'], { roots: [{ path: 'w', writable: true }] });
    assert.deepEqual((await w.host({})).CapDrop, ['MKNOD']);
    assert.deepEqual((await w.host({ CapDrop: ['ALL'] })).CapDrop, ['ALL', 'MKNOD']);
    await assert.rejects(w.host({ CapDrop: 'x' }), /must be a list/);
    // Which the daemon would unpack from a copy, or another container could with the same mounts.
    const [rw, ro] = [await w.bind('w:/m'), await w.bind('w:/m:ro')];
    await assert.rejects(w.copyInto(rw), /copying into a container that has a writable bind/);
    assert.equal((await w.copyInto(ro)).stream, 'application/x-tar');
    await assert.rejects(
        w
            .host({ VolumesFrom: ['mine'] })
            .then(() => w.start(rw))
            .then(() => w.host({ VolumesFrom: ['mine'] })),
        /has a writable bind, which can't be passed on/,
    );
});

test('a missing source is made where Docker would and the agent can, as the user', async () => {
    const w = writer('new', ['ref', 'w/.git/hooks', 'outside'], { roots: [{ path: 'ref' }, { path: 'w', writable: true }], guards: ['w/.git/hooks'] });
    symlinkSync(w.at('outside'), w.at('w/out'));
    symlinkSync(w.at('outside/nothing'), w.at('w/dangling'));
    writeFileSync(w.at('w/file'), '');
    assert.deepEqual(w.seen(await w.bind('w/a/b:/m')), [['/m', 'w/a/b', false]]);
    assert.ok(statSync(w.at('w/a/b')).isDirectory());
    assert.equal(statSync(w.at('w/a/b')).uid, process.getuid?.());
    await w.bind('w/c:/m:ro', 'w/c:/n');
    const mount = (CreateMountpoint: boolean) => w.host({ Mounts: [{ Type: 'bind', Source: w.at('w/d'), Target: '/m', BindOptions: { CreateMountpoint } }] });
    // As with compose's create_host_path: false.
    await assert.rejects(mount(false), /doesn't exist/);
    assert.ok(!existsSync(w.at('w/d')));
    await mount(true);
    for (const p of ['w/out/x', 'w/dangling', 'w/dangling/x', 'w/file/x']) await assert.rejects(w.bind(`${p}:/m`), /doesn't exist, or leads out/, p);
    for (const p of ['ref/x', 'w/.git/hooks/x']) await assert.rejects(w.bind(`${p}:/m:ro`), /can't write there/, p);
    await assert.rejects(w.bind('nowhere:/m'), /isn't in one of/);
    // Nothing is left of a container that is refused.
    await assert.rejects(w.bind('w/e:/m', 'nowhere:/n'), /isn't in one of/);
    assert.deepEqual(
        [readdirSync(w.at('outside')), readdirSync(w.at('ref')), readdirSync(w.at('w')).sort()],
        [[], [], ['.git', 'a', 'c', 'd', 'dangling', 'file', 'out']],
    );
    // One swapped for a link between the check and that.
    assert.throws(() => makeDirsIn(w.at('w'), ['out', 'x']), /ENOTDIR|ELOOP/);
    assert.throws(() => makeDirsIn(join(w.at('w'), 'out'), ['x']), /ENOTDIR|ELOOP/);
    symlinkSync(w.at('w'), w.at('link'));
    assert.throws(() => makeDirsIn(join(w.at('link'), 'a'), ['x']), /has moved/);
    assert.deepEqual(readdirSync(w.at('outside')), []);
    rmSync(w.at('link'));
});

test('a bind that has another filesystem inside is refused', async () => {
    const other = await serveDocker({ path: join(root, 'run3/docker.sock'), upstream, account: 'test-gizmo', roots: [{ path: '/dev', id: idAt('/dev') }] });
    const body = JSON.stringify({ HostConfig: { Binds: ['/dev:/m:ro'] } });
    const text = await new Promise<string>((resolve) =>
        request({ socketPath: join(root, 'run3/docker.sock'), agent: false, method: 'POST', path: '/v1.50/containers/create' }, async (res) =>
            resolve(Buffer.concat(await res.toArray()).toString()),
        ).end(body),
    );
    other.close();
    assert.match(text, /another filesystem is mounted at \/dev\//);
});

test('a refused container leaves no volume behind', async () => {
    await refused(/isn't in one/, ...create({ Binds: ['leftover:/d', '/etc:/x:ro'] }));
    await refused(/Privileged/, ...create({ Binds: ['leftover:/d'], Privileged: true }));
    assert.ok(!volumes.has('leftover'));
});

test('a container that replaces another can keep its anonymous volumes', async () => {
    volumes.set(ANONYMOUS, { Name: ANONYMOUS, Driver: 'local', Labels: { 'com.docker.volume.anonymous': '' }, Options: null });
    const again = create({ Mounts: [{ Type: 'volume', Source: ANONYMOUS, Target: '/d' }] });
    await refused(/isn't yours/, ...again);
    // In a container of the user's, which only has the label.
    listed = [{ Id: ID.theirs, Mounts: [{ Type: 'volume', Name: ANONYMOUS }] }];
    await refused(/isn't yours/, ...again);
    listed = [{ Id: ID.mine, Mounts: [{ Type: 'volume', Name: ANONYMOUS }] }];
    assert.equal((await ask(...again)).status, 200);
    listed = [];
});

test("a container can't come to join a network of the user's by its name", async () => {
    for (const [networks, NetworkMode, why] of [
        [{ their_net: {} }, 'default', /their_net isn't yours/],
        [{}, 'their_net', /their_net isn't yours/],
    ] as [object, string, RegExp][]) {
        Object.assign(mine, { NetworkSettings: { Networks: networks }, HostConfig: { ...mine.HostConfig, NetworkMode } });
        for (const how of ['start', 'restart']) await refused(why, 'POST', `/containers/mine/${how}`);
    }
    Object.assign(mine, { NetworkSettings: { Networks: { net: {}, bridge: {} } }, HostConfig: { ...mine.HostConfig, NetworkMode: 'net' } });
    assert.equal((await ask('POST', '/containers/mine/start')).status, 200);
    delete mine.NetworkSettings;
    delete mine.HostConfig.NetworkMode;
    // Nor by a restart of the daemon's own, once the name is free.
    const byName = { HostConfig: { NetworkMode: 'net' } };
    for (const [c, restart] of [
        [{ State: 'exited', NetworkSettings: { Networks: { net: {} } } }],
        [{ State: 'running', ...byName }],
        [{ State: 'restarting', ...byName }],
        [{ State: 'exited', ...byName }, 'always'],
        [{ State: 'exited', ...byName }, 'on-failure'],
        [{ State: 'running', HostConfig: { NetworkMode: ID.net } }],
    ] as [object, string?][]) {
        listed = [{ Id: ID.mine, Names: ['/mine'], ...c }];
        mine.HostConfig.RestartPolicy = { Name: restart ?? '' };
        const r = await ask('DELETE', '/networks/net');
        assert.equal(r.status, 409);
        assert.equal(r.sent.method, 'GET');
    }
    // As compose leaves them when it replaces a network.
    listed = [{ Id: ID.mine, State: 'exited', ...byName, NetworkSettings: { Networks: {} } }];
    for (const Name of ['no', 'unless-stopped']) {
        mine.HostConfig.RestartPolicy = { Name };
        assert.equal((await ask('DELETE', '/networks/net')).status, 200);
    }
    listed = [];
    delete mine.HostConfig.RestartPolicy;
    await refused(/RestartPolicy/, 'POST', '/containers/mine/update', { RestartPolicy: { Name: 'always' } });
    // What `docker update --memory` sends.
    const update = await ask('POST', '/containers/mine/update', { Memory: 5, CpuShares: 0, Devices: [], RestartPolicy: { Name: '', MaximumRetryCount: 0 } });
    assert.equal(update.status, 200, update.body.message);
    assert.deepEqual(update.sent.body, { Memory: 5, CpuShares: 0 });
});

test("a pull doesn't replace an image the agent didn't build", async () => {
    images['image:2'] = { Config: { Labels: { [BUILDER]: 'test-gizmo' } } };
    const pull = (image: string, tag?: string): Asked => ['POST', `/images/create?${new URLSearchParams({ fromImage: image, ...(tag && { tag }) })}`];
    for (const p of [pull('image', '2'), pull('postgres@sha256:12'), pull('new', 'latest'), pull('localhost:5000/new', '1'), pull('a', 'sha256:12')])
        assert.equal((await ask(...p)).status, 200, p[1]);
    // Also one with a digest, which some daemons give local builds.
    for (const p of [pull('postgres', '17'), pull('postgres:17'), pull('local/only', 'latest')]) await refused(/didn't build/, ...p);
    await refused(/didn't build/, ...pull('localhost:5000/x', '1'));
    await refused(/name the tag/, ...pull('postgres'));
    await refused(/name the tag/, ...pull('localhost:5000/x'));
});

test('inspecting an image by name goes on past containers', async () => {
    for (const p of ['/containers/alpine:3/json', '/containers/reg.io/a/b@sha256:1/json', '/networks/a:1', '/volumes/a/b'])
        assert.equal((await ask('GET', p)).status, 404, p);
    await refused(/isn't allowed/, 'POST', '/containers/a:1/start');
});

test("every endpoint for an object refuses one that isn't the agent's", async () => {
    const theirs: Record<string, string> = { container: 'theirs', network: 'their_net', volume: 'their_data', exec: '2'.repeat(64), image: 'postgres:17' };
    const own = { container: 'mine', network: 'net', volume: 'own_data', exec: '1'.repeat(64), image: 'reg.io/a/mine:1' };
    volumes.set('own_data', { Name: 'own_data', Driver: 'local', Labels: { [OWNER]: 'test-gizmo' } });
    let n = 0;
    for (const key of Object.keys(ENDPOINTS)) {
        const [, method, path, kind] = /^(\w+) (.*\{(\w+)\}.*)$/.exec(key) ?? [];
        if (!kind || kind === 'any') continue;
        n++;
        const url = (names: Record<string, string>) => path.replace(/\{\w+\}/, names[kind]);
        const bad = await ask(method, url(theirs));
        assert.equal(bad.status, 403, key);
        assert.ok(
            bad.all.every((s) => s.method === 'GET' && (s.path.endsWith('/json') || s.path.endsWith(`/${theirs[kind]}`))),
            key,
        );
        const good = await ask(method, url(own));
        assert.equal(good.status, 200, `${key}: ${good.body.message}`);
    }
    assert.ok(n > 30);
});

test("a name in a body can't lead a lookup elsewhere", async () => {
    for (const ref of ['../info', 'mine/json?x=', 'a b', '-x', '%6dine']) {
        const bodies: Asked[] = [
            create({ PidMode: `container:${ref}` }),
            create({ VolumesFrom: [ref] }),
            create({ NetworkMode: ref }),
            create({ Mounts: [{ Type: 'volume', Source: ref, Target: '/d' }] }),
            ['POST', '/volumes/create', { Name: ref }],
            ['POST', '/networks/net/connect', { Container: ref }],
            ['POST', '/networks/net/disconnect', { Container: ref }],
        ];
        for (const b of bodies) {
            const { all } = await refused(/isn't the name of|can't name/, ...b);
            assert.ok(
                all.every((s) => s.path === '/networks/net'),
                JSON.stringify(b),
            );
        }
    }
    await refused(/theirs isn't yours/, 'POST', '/networks/net/disconnect', { Container: 'theirs' });
});

test("what the daemon says is refused when it isn't what the rules go by", async () => {
    const w = writer('answers', ['w'], { roots: [{ path: 'w', writable: true }] });
    const mounts = await w.bind('w:/m');
    const good = { ...w.container };
    const cases = [
        [/the container\.State\.Running isn't true or false/, { State: { Running: 'no' } }],
        [/the container\.Config\.Volumes isn't an object/, { Config: { Volumes: ['/v'] } }],
        [/the container\.HostConfig\.CapDrop isn't a list/, { HostConfig: { CapDrop: 'MKNOD' } }],
        [/the container\.HostConfig\.Mounts\[0\]\.ReadOnly isn't true or false/, { HostConfig: { Mounts: [{ ...mounts[0], ReadOnly: 'true' }] } }],
    ] as const;
    for (const [message, answer] of cases) {
        Object.assign(w.container, { State: undefined, Config: undefined, HostConfig: undefined }, answer);
        await assert.rejects(w.start(mounts), (e: Refusal) => e.status === 502 && message.test(e.message), String(message));
    }
    // What Go leaves out, or gives null for, is empty.
    Object.assign(w.container, { State: undefined, Config: { Volumes: null }, HostConfig: { Tmpfs: null, RestartPolicy: null } }, good);
    await w.start(mounts);

    listed = null;
    const r = await ask('DELETE', '/networks/net');
    listed = [];
    assert.deepEqual([r.status, r.body.message], [502, "kronik: the daemon didn't list the containers"]);
    assert.ok(r.all.every((s) => s.method === 'GET'));
});

test("each of the daemon's objects is checked where the rules go by it", () => {
    const id = 'a';
    const cases: [(body: unknown) => unknown, unknown, unknown[]][] = [
        [containerOf, { Id: id }, [{}, { Id: 1 }, { Id: id, HostConfig: { Annotations: 'x' } }, { Id: id, Mounts: [{ Name: 1 }] }]],
        [networkOf, { Id: id, Name: 'n' }, [{ Name: 'n' }, { Id: id }, { Id: id, Name: 'n', Labels: ['x'] }]],
        [volumeOf, { Name: 'v' }, [{}, { Name: 'v', Labels: 'x' }, { Name: 'v', Options: ['x'] }, { Name: 'v', Driver: 1 }]],
        [imageOf, {}, [{ Config: 'x' }, { Config: { Labels: 'x' } }, { Config: { Volumes: ['/v'] } }]],
        [execOf, { ContainerID: id }, [{}, { ContainerID: null }, { ContainerID: 1 }]],
        [containersOf, [{ Id: id }], [null, {}, [{}], [{ Id: id, NetworkSettings: { Networks: 'x' } }]]],
    ];
    for (const [check, good, bad] of cases) {
        check(good);
        for (const body of [...bad, 'x']) assert.throws(() => check(body), { status: 502 }, `${check.name} ${JSON.stringify(body)}`);
    }
    const stat = (value: unknown) => pathStatOf({ 'x-docker-container-path-stat': Buffer.from(JSON.stringify(value)).toString('base64') });
    assert.deepEqual(
        [stat({ mode: 0o755 }), stat({ mode: 2 ** 27 }), stat({ mode: 0, linkTarget: '/x' })].map((s) => s?.isLink),
        [false, true, true],
    );
    for (const none of [stat({}), stat({ mode: '1' }), stat(null), pathStatOf({})]) assert.equal(none, null);
});

test('the smaller rules', async () => {
    const label = { [OWNER]: 'x' };
    const net = (more: object): Asked => ['POST', '/networks/create', { Name: 'n', ...more }];
    const vol = (VolumeOptions: object) => create({ Mounts: [{ Type: 'volume', Source: 'new', Target: '/d', VolumeOptions }] });
    const cases: [RegExp, Asked][] = [
        [/Kronik's to set/, create({}, { Labels: { 'IM.Kronik.agent': 'x' } })],
        [/Kronik's to set/, net({ Labels: label })],
        [/Kronik's to set/, ['POST', '/volumes/create', { Name: 'n', Labels: label }]],
        [/Kronik's to set/, vol({ Labels: label })],
        [/DriverConfig.Name/, vol({ DriverConfig: { Name: 'other' } })],
        [/IPv4Address/, create({}, { NetworkingConfig: { EndpointsConfig: { net: { IPAMConfig: { IPv4Address: '1.2.3.4' } } } } })],
        [/EndpointConfig.DriverOpts|DriverOpts/, ['POST', '/networks/net/connect', { Container: 'mine', EndpointConfig: { DriverOpts: { a: 'b' } } }]],
        [/IPAM.Driver/, net({ IPAM: { Driver: 'other' } })],
        [/IPAM.Options/, net({ IPAM: { Options: { a: 'b' } } })],
        [/Scope/, net({ Scope: 'swarm' })],
        [/Isolation/, create({ Isolation: 'hyperv' })],
        [/VolumesFrom/, create({ VolumesFrom: ['mine:z'] })],
        [/VolumeOptions.Subpath must be a string/, vol({ Subpath: ['a'] })],
        [/type "bind" aren't allowed/, create({ Mounts: [{ Type: ['bind'], Source: work, Target: '/d', ReadOnly: true }] })],
        [/OomScoreAdj must be a number/, create({ OomScoreAdj: '5' })],
        [/Mounts\[0\].Extra/, create({ Mounts: [{ Type: 'tmpfs', Target: '/d', Extra: 1 }] })],
        [/both ro and rw/, create({ Binds: [`${work}:/m:ro,rw`] })],
        [/too many parts/, create({ Binds: [`${work}:/m:ro:x`] })],
    ];
    for (const [why, args] of cases) await refused(why, ...args);
    assert.deepEqual((await ask(...create({ Binds: {} }))).status, 200);
    assert.equal(statSync(join(root, 'run')).mode & 0o777, 0o700);
    const big = await ask('POST', '/containers/create', `{"Image":"${'x'.repeat(9 * 1024 * 1024)}"}`);
    assert.equal(big.status, 413);
});

test('long build arguments pass, and what is too long is refused with a status', async () => {
    const args = (n: number) => `/build?buildargs=${encodeURIComponent(JSON.stringify({ A: 'x'.repeat(n) }))}`;
    assert.equal((await ask('GET', `/containers/json?filters=${encodeURIComponent(JSON.stringify({ name: ['x'.repeat(100_000)] }))}`)).status, 200);
    const status = (n: number) =>
        new Promise((resolve, reject) =>
            request({ socketPath: path, agent: false, method: 'POST', path: `/v1.50${args(n)}` }, (res) => resolve(res.resume().statusCode))
                .on('error', reject)
                .end(),
        );
    assert.equal(await status(1_200_000), 431);
    assert.ok(refusals.some((l) => l.includes(' 431 ') || l.startsWith('431 ')));
});

test('a client that has gone gets nothing passed on', async () => {
    for (const head of [
        'GET /v1.50/containers/mine/logs?follow=1&stdout=1 HTTP/1.1\r\nHost: d\r\n\r\n',
        'POST /v1.50/containers/mine/attach?stream=1 HTTP/1.1\r\nHost: d\r\nConnection: Upgrade\r\nUpgrade: tcp\r\n\r\n',
    ]) {
        const [before, logged] = [streams.length, refusals.length];
        seen.length = 0;
        gate = new Promise((r) => (open = r));
        const socket = connect(path);
        socket.write(head);
        while (!seen.length) await new Promise((r) => setTimeout(r, 5));
        socket.destroy();
        await new Promise((r) => setTimeout(r, 30));
        open();
        gate = null;
        await new Promise((r) => setTimeout(r, 60));
        assert.deepEqual(
            seen.map((s) => s.path),
            ['/containers/mine/json'],
        );
        assert.equal(refusals.length, logged);
        // One that ends like that may only be done sending, so its stream does open, and closes again.
        assert.equal(streams.length - before, head.startsWith('POST') ? 1 : 0);
        assert.equal(openStreams, 0);
    }
});

test('what a command wrote arrives though it left its input unread', async () => {
    // Processes of their own: in one, neither end runs while the other writes.
    const dir = mkdtempSync(join(root, 'early-'));
    const node = (code: string, ...args: string[]) =>
        spawn(process.execPath, ['--input-type=module', '-e', code, ...args], { stdio: ['ignore', 'pipe', 'inherit'] });
    const early = node(
        `
        import { createServer } from 'node:http';
        const server = createServer((req, res) => res.end(JSON.stringify({ Id: 'a', HostConfig: { Annotations: { '${OWNER}': 'x' } } })));
        server.on('upgrade', (req, socket) => {
            socket.on('error', () => {});
            socket.pause();
            socket.write('HTTP/1.1 101 UPGRADED\\r\\nConnection: Upgrade\\r\\nUpgrade: tcp\\r\\n\\r\\n' + 'Z'.repeat(100000), () => socket.destroy());
        });
        server.listen(process.argv[1]);`,
        join(dir, 'daemon.sock'),
    );
    const proxy = node(
        `
        import { serveDocker } from ${JSON.stringify(new URL('../dist/docker/proxy.js', import.meta.url).href)};
        await serveDocker({ path: process.argv[2], upstream: process.argv[1], account: 'x', roots: [] });`,
        join(dir, 'daemon.sock'),
        join(dir, 'run/docker.sock'),
    );
    try {
        for (const f of ['daemon.sock', 'run/docker.sock']) while (!existsSync(join(dir, f))) await new Promise((r) => setTimeout(r, 20));
        const counts = await Promise.all(
            Array.from(
                { length: 6 },
                () =>
                    new Promise((resolve) => {
                        const socket = connect({ path: join(dir, 'run/docker.sock'), allowHalfOpen: true });
                        let n = 0;
                        socket
                            .on('data', (d) => (n += String(d).split('Z').length - 1))
                            .on('error', () => {})
                            .on('close', () => resolve(n))
                            .on('end', () => socket.end());
                        socket.write('POST /v1.50/containers/a/attach?stream=1&stdin=1 HTTP/1.1\r\nHost: d\r\nConnection: Upgrade\r\nUpgrade: tcp\r\n\r\n');
                        socket.write('i'.repeat(3_000_000));
                    }),
            ),
        );
        assert.deepEqual(counts, Array(6).fill(100000));
    } finally {
        early.kill();
        proxy.kill();
    }
});

test('directories inside others are bound from the outer one', () => {
    assert.deepEqual(outermost(['/a/b', '/a', '/a', '/ab', '/c/d']), ['/a', '/ab', '/c/d']);
});

test("a volume must be the agent's own, or new", async () => {
    const { HostConfig } = await created({ Binds: ['data:/d', '/anonymous'] });
    assert.deepEqual(
        HostConfig.Mounts.map((m: Mount) => [m.Type, m.Source, m.ReadOnly]),
        [
            ['volume', 'data', false],
            ['volume', undefined, false],
        ],
    );
    assert.equal(volumes.get('data').Labels[OWNER], 'test-gizmo');
    await refused(/their_data isn't yours/, ...create({ Binds: ['their_data:/d:ro'] }));
    await refused(/their_data isn't yours/, ...create({ Mounts: [{ Type: 'volume', Source: 'their_data', Target: '/d' }] }));
    await refused(/their_data isn't yours/, 'POST', '/volumes/create', { Name: 'their_data' });
    await refused(/their_data isn't yours/, 'DELETE', '/volumes/their_data');
    await refused(/isn't yours/, 'DELETE', `/volumes/${[...volumes.keys()].find((k) => k.startsWith('kronik-bind-'))}`);
    await refused(/is Kronik's/, 'POST', '/volumes/create', { Name: 'kronik-bind-x' });
    const o = { type: 'none', o: 'bind', device: '/' };
    await refused(/DriverOpts/, 'POST', '/volumes/create', { Name: 'x', DriverOpts: o });
    await refused(/Driver "other"/, 'POST', '/volumes/create', { Name: 'x', Driver: 'other' });
    await refused(
        /DriverConfig.Options/,
        ...create({ Mounts: [{ Type: 'volume', Source: 'x', Target: '/d', VolumeOptions: { DriverConfig: { Name: 'local', Options: o } } }] }),
    );
    await refused(/isn't allowed/, ...create({}, { Volumes: { '/etc:/x': {} } }));
});

test("other containers and networks can only be joined when they're the agent's", async () => {
    for (const k of ['PidMode', 'IpcMode', 'NetworkMode']) {
        assert.equal((await created({ [k]: 'container:mine' })).HostConfig[k], `container:${ID.mine}`);
        await refused(/theirs isn't yours/, ...create({ [k]: 'container:theirs' }));
    }
    assert.deepEqual((await created({ VolumesFrom: ['mine:ro'] })).HostConfig.VolumesFrom, [`${ID.mine}:ro`]);
    await refused(/theirs isn't yours/, ...create({ VolumesFrom: ['theirs'] }));
    await refused(/their_net isn't yours/, ...create({ NetworkMode: 'their_net' }));
    await refused(/their_net isn't yours/, ...create({}, { NetworkingConfig: { EndpointsConfig: { their_net: {} } } }));
    await refused(/DriverOpts/, ...create({}, { NetworkingConfig: { EndpointsConfig: { net: { DriverOpts: { a: 'b' } } } } }));
    const body = await created({ NetworkMode: 'net' }, { NetworkingConfig: { EndpointsConfig: { net: { Aliases: ['x'], IPAMConfig: {} } } } });
    assert.deepEqual([body.HostConfig.NetworkMode, body.NetworkingConfig.EndpointsConfig.net.Aliases], ['net', ['x']]);
    // The start of an id could mean another network later.
    assert.equal((await created({ NetworkMode: 'ddd' })).HostConfig.NetworkMode, ID.net);
    assert.deepEqual((await ask('POST', '/networks/net/connect', { Container: 'mine' })).sent, {
        ...seen.at(-1),
        path: `/networks/${ID.net}/connect`,
        body: { Container: ID.mine },
    });
    await refused(/theirs isn't yours/, 'POST', '/networks/net/connect', { Container: 'theirs' });
    await refused(/their_net isn't yours/, 'POST', '/networks/their_net/connect', { Container: 'mine' });
});

test('a network is a plain bridge', async () => {
    const r = await ask('POST', '/networks/create', { Name: 'n', Driver: 'bridge', IPAM: { Driver: 'default', Config: [] }, Labels: { a: 'b' } });
    assert.deepEqual(r.sent.body.Labels, { a: 'b', [OWNER]: 'test-gizmo' });
    for (const more of [
        { Driver: 'macvlan' },
        { Driver: 'host' },
        { Options: { 'com.docker.network.bridge.name': 'docker0' } },
        { IPAM: { Config: [{ Subnet: '8.8.8.0/24' }] } },
        { ConfigFrom: { Network: 'x' } },
    ])
        await refused(/isn't allowed/, 'POST', '/networks/create', { Name: 'n', ...more });
});

test("containers are used by id, and only the agent's own", async () => {
    const uses = [
        ['GET', 'json'],
        ['GET', 'logs?stdout=1'],
        ['GET', 'archive?path=/'],
        ['PUT', 'archive?path=/'],
        ['POST', 'stop'],
        ['POST', 'kill'],
        ['POST', 'rename?name=x'],
        ['POST', 'update'],
        ['POST', 'exec'],
        ['DELETE', ''],
    ];
    for (const [method, what] of uses) {
        const url = (name: string) => `/containers/${name}${what && `/${what}`}`;
        const r = await ask(method, url('mine'));
        assert.equal(r.status, 200, `${method} ${what}: ${r.body.message}`);
        assert.ok(r.sent.path.startsWith(`/containers/${ID.mine}`), r.sent.path);
        for (const name of ['theirs', 'other', ID.theirs, 'bbb']) await refused(/isn't yours/, method, url(name));
    }
    assert.equal((await ask('GET', '/containers/nothing/json')).status, 404);
    await refused(/Privileged/, 'POST', '/containers/mine/exec', { Cmd: ['id'], Privileged: true });
    await refused(/Devices/, 'POST', '/containers/mine/update', { Devices: [{}] });
    assert.equal((await ask('POST', `/exec/${'1'.repeat(64)}/start`, { Detach: true })).status, 200);
    await refused(/isn't yours/, 'POST', `/exec/${'2'.repeat(64)}/start`, { Detach: true });
});

test("lists and events are filtered to the agent's own", async () => {
    const mine = `${OWNER}=test-gizmo`;
    for (const p of ['/containers/json', '/networks', '/volumes', '/events']) {
        const filters = async (given: Record<string, string>) =>
            JSON.parse(new URLSearchParams((await ask('GET', `${p}?${new URLSearchParams(given)}`)).sent.url.split('?')[1]).get('filters')!);
        assert.deepEqual(await filters({}), { label: [mine] });
        assert.deepEqual(await filters({ filters: '{"label":["a=b"],"name":{"x":true}}' }), { label: ['a=b', mine], name: ['x'] });
        await refused(/filters/, 'GET', `${p}?filters=x`);
    }
});

test("a build is a classic one, from a context, and leaves the user's images alone", async () => {
    const build = (q: string): Asked => ['POST', `/build?${q}`, 'tar', { 'content-type': 'application/x-www-form-urlencoded' }];
    const r = await ask(...build('t=reg.io/a/mine:1&t=new&networkmode=default&securityopt=null&labels=%7B%22a%22%3A%22b%22%7D'));
    assert.equal(r.status, 200, r.body.message);
    const q = new URLSearchParams(r.sent.url.split('?')[1]);
    assert.deepEqual([q.getAll('t'), JSON.parse(q.get('labels')!)], [['reg.io/a/mine:1', 'new'], { a: 'b', [BUILDER]: 'test-gizmo' }]);
    assert.equal(q.get('forcerm'), '1');
    assert.deepEqual([r.sent.body, r.sent.headers['content-type']], ['tar', 'application/x-tar']);
    for (const [q, why] of [
        ['version=2', /DOCKER_BUILDKIT=0/],
        ['remote=https://x/', /remote/],
        ['pull=1', /pull/],
        ['networkmode=host', /host's network/],
        ['networkmode=their_net', /isn't yours/],
        ['securityopt=%5B%22a%22%5D', /securityopt/],
        ['cgroupparent=x', /cgroupparent/],
        ['outputs=x', /outputs/],
        ['t=postgres:17', /didn't build/],
        ['t=../info', /can't name/],
        [`labels=%7B%22${BUILDER}%22%3A%22x%22%7D`, /Kronik's/],
    ] as [string, RegExp][])
        await refused(why, ...build(q));
    assert.equal((await ask('DELETE', '/images/reg.io/a/mine:1')).sent.path, '/images/reg.io/a/mine:1');
    assert.equal(new URLSearchParams((await ask(...build('networkmode=net'))).sent.url.split('?')[1]).get('networkmode'), ID.net);
    await refused(/isn't yours/, 'DELETE', '/images/postgres:17');
});

test('a followed log arrives as it is written', async () => {
    const chunks: string[] = [];
    await new Promise((resolve) =>
        request({ socketPath: path, path: '/v1.50/containers/mine/logs?follow=1&stdout=1' }, (res) =>
            res.on('data', (d) => chunks.push(String(d))).on('end', resolve),
        ).end(),
    );
    assert.deepEqual(chunks, ['first', 'second']);
});

/** An upgrade request, sent in pieces, and all that comes back. */
const upgrade = async (url: string, body: string, ...rest: string[]) => {
    const socket = connect({ path, allowHalfOpen: true });
    let got = '';
    socket.on('data', (d) => (got += d));
    const ended = new Promise((resolve) => socket.on('end', resolve));
    socket.write(
        `POST /v1.50${url} HTTP/1.1\r\nHost: docker\r\nConnection: Upgrade\r\nUpgrade: tcp\r\nContent-Type: application/json\r\nContent-Length: ${body.length}\r\n\r\n${body.slice(0, 4)}`,
    );
    for (const piece of [body.slice(4), ...rest]) {
        await new Promise((r) => setTimeout(r, 30));
        socket.write(piece);
    }
    socket.end();
    await ended;
    return got;
};

test('attach and exec become a stream both ways, once checked', async () => {
    const start = `/exec/${'1'.repeat(64)}/start`;
    const got = await upgrade(start, '{"Detach":false,"Tty":false}', 'in', 'put');
    assert.match(got, /^HTTP\/1\.1 101 UPGRADED\r\nContent-Type: application\/vnd\.docker\.raw-stream\r\n/);
    assert.ok(got.endsWith('\r\n\r\nhello got input'), got);
    // All in one piece, with input right after the body.
    assert.ok((await upgrade('/containers/mine/attach?stream=1&stdin=1', '', 'input')).endsWith('got input'));
    assert.match(await upgrade('/containers/mine/attach?stream=0', ''), /^HTTP\/1\.1 409 Conflict[^]*\{"message"\}$/);
    const before = streams.length;
    for (const [url, body, why] of [
        ['/containers/theirs/attach?stream=1', '', /isn't yours/],
        [`/exec/${'2'.repeat(64)}/start`, '{}', /isn't yours/],
        [start, '{"Privileged":true}', /Privileged/],
        ['/session', '', /BUILDKIT/],
        ['/grpc', '', /BUILDKIT/],
        ['/containers/mine/stop', '', /can't become a stream/],
    ] as [string, string, RegExp][]) {
        const r = await upgrade(url, body);
        assert.match(r, /^HTTP\/1\.1 40[03]/);
        assert.match(r, why);
    }
    assert.equal(streams.length, before);
});

test('refusals are logged, and a daemon that is gone is said to be', async () => {
    assert.ok(refusals.some((l) => l.startsWith('403 POST "/v1.50/swarm/init": "kronik: ')));
    const gone = await serveDocker({ path: join(root, 'run2/docker.sock'), upstream: join(root, 'nothing'), account: 'x', roots: [] });
    const status = await new Promise((resolve) =>
        request({ socketPath: join(root, 'run2/docker.sock'), path: '/_ping', agent: false }, (res) => resolve(res.resume().statusCode)).end(),
    );
    gone.close();
    assert.equal(status, 502);
    // A name from a body can't make a line of its own.
    await refused(/isn't/, ...create({ PidMode: 'container:a\n200 GET \u001b[2J' }));
    assert.doesNotMatch(refusals.at(-1)!, /[\n\u001b]/);
});
