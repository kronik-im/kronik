// What a sandboxed agent may ask of the Docker daemon. The daemon runs as
// root, so whoever can ask it anything is root on the host.
//
// Default deny: an endpoint, a query parameter or a field of a body that isn't
// listed here is refused. What passes is never the agent's own bytes: the
// daemon gets a request put together from the values that were checked. Go
// reads JSON keys in any case and takes the last of two that are the same, so
// a body that was only looked at could mean something else to the daemon.
//
// An agent can use only the containers, networks and volumes it made:
//
// - A container has its account in an annotation. Its labels won't do, as it
//   also gets those of its image, and an agent can build images that you run.
// - A network or volume has it in a label, which only its maker can set.
// - An image an agent built has it in a label with another name. That only
//   decides whether a build may take over the image's tag, or remove it.
//
// Objects are passed on by id, so a name can't come to mean another one
// between the check and the request.

import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, readlinkSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { idAt, under } from '../paths.js';

export const OWNER = 'im.kronik.agent';
export const BUILDER = 'im.kronik.built-by';
const RESERVED = 'im.kronik.';
const BIND_VOLUME = 'kronik-bind-';

// From 1.45 (Docker 26) a volume can be mounted by subpath, which binds need.
// The last is the newest API these rules were written for: clients are told
// the daemon has no newer one, and then use that.
export const MIN_API = 45;
export const MAX_API = 52;

/** A request the agent may not make. The message says why. */
export class Refusal extends Error {
    constructor(message, status = 403) {
        super(message);
        this.status = status;
    }
}
const refuse = (message, status) => {
    throw new Refusal(message, status);
};

// --- rules for values ----------------------------------------------------------
//
// A rule takes a value, what to call it, and the request, and returns what to
// pass on, undefined for nothing.

const isObject = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);
const isEmpty = (v) => v === undefined || v === null || v === false || v === 0 || v === '' || (typeof v === 'object' && Object.keys(v).length === 0);
const string = (v, what) => (typeof v === 'string' ? v : refuse(`${what} must be a string`, 400));

const any = (v) => v;
const ignored = () => undefined;
/** Clients send every field, most of them empty. */
const none = (v, what) => (isEmpty(v) ? undefined : refuse(`${what} isn't allowed`));
/** For a field whose empty value isn't its default. */
const unset = (v, what) => (v === undefined || v === null ? undefined : refuse(`${what} isn't allowed`));
const oneOf = (...allowed) => (v, what) => (isEmpty(v) || allowed.includes(v) ? v : refuse(`${what} "${v}" isn't allowed, only ${allowed.join(', ')}`));

/** An object with these fields only. */
const fields = (rules) => async (value, what, req) => {
    if (value === undefined || value === null) return undefined;
    if (!isObject(value)) refuse(`${what || 'the body'} must be an object`, 400);
    const out = {};
    for (const [name, v] of Object.entries(value)) {
        const rule = Object.hasOwn(rules, name) ? rules[name] : none;
        const passed = await rule(v, what ? `${what}.${name}` : name, req);
        if (passed !== undefined) out[name] = passed;
    }
    return out;
};

function labels(value, what) {
    if (isEmpty(value)) return {};
    if (!isObject(value)) refuse(`${what} must be an object`, 400);
    const taken = Object.keys(value).find((k) => k.toLowerCase().startsWith(RESERVED));
    if (taken) refuse(`the label ${taken} is Kronik's to set`);
    return value;
}

// --- containers ----------------------------------------------------------------

const NAME = /^[a-zA-Z0-9][\w.-]*$/;
const container = async (ref, req) => (await req.own.container(ref)).Id;

/** A namespace: one of these, or that of a container of the agent's. */
const namespace = (...allowed) => async (value, what, req) => {
    if (isEmpty(value) || allowed.includes(value)) return value;
    const ref = /^container:(.+)$/s.exec(string(value, what))?.[1];
    if (!ref) refuse(`${what} "${value}" isn't allowed`);
    return `container:${await container(ref, req)}`;
};

const DEFAULT_NETWORKS = ['default', 'bridge', 'none'];
async function network(ref, req) {
    if (DEFAULT_NETWORKS.includes(ref)) return ref;
    if (ref === 'host') refuse("the host's network isn't allowed; publish ports instead");
    const { Id } = await req.own.network(ref);
    // What may be the start of an id could lead to another network once the
    // agent removes this one. Other names stay, as clients look for them later.
    return /^[0-9a-f]+$/i.test(ref) ? Id : ref;
}

async function networkMode(value, what, req) {
    if (isEmpty(value)) return value;
    return string(value, what).startsWith('container:') ? namespace()(value, what, req) : network(value, req);
}

const endpoint = fields({
    Aliases: any,
    MacAddress: any,
    GwPriority: any,
    // Only a network with a subnet of its own choice takes addresses.
    IPAMConfig: fields({}),
    // What the daemon fills in.
    DNSNames: ignored,
});

const networking = fields({
    EndpointsConfig: async (value, what, req) => {
        if (isEmpty(value)) return undefined;
        if (!isObject(value)) refuse(`${what} must be an object`, 400);
        const out = {};
        for (const [name, v] of Object.entries(value)) out[await network(name, req)] = (await endpoint(v, `${what}.${name}`, req)) ?? {};
        return out;
    },
});

const READ_ONLY = 'only read-only binds are allowed (:ro, or read_only: true)';

const bindOptions = fields({
    Propagation: oneOf('private', 'rprivate'),
    NonRecursive: ignored,
    CreateMountpoint: ignored,
    ReadOnlyNonRecursive: ignored,
    ReadOnlyForceRecursive: ignored,
});

const volumeOptions = fields({
    NoCopy: any,
    Labels: labels,
    Subpath: any,
    DriverConfig: fields({ Name: oneOf('local'), Options: none }),
});

/** What to mount for each type. Any other type is refused. */
const MOUNTS = {
    async bind({ Source, Target, ReadOnly, BindOptions }, what, req) {
        if (ReadOnly !== true) refuse(`${what}: ${Source} would be writable, and ${READ_ONLY}`);
        await bindOptions(BindOptions, `${what}.BindOptions`, req);
        const { volume, subpath } = await req.bindVolume(string(Source, `${what}.Source`));
        return { Type: 'volume', Source: volume, Target, ReadOnly: true, VolumeOptions: { NoCopy: true, ...(subpath && { Subpath: subpath }) } };
    },
    async volume({ Source, Target, ReadOnly, VolumeOptions }, what, req) {
        const { Labels, DriverConfig, ...options } = (await volumeOptions(VolumeOptions, `${what}.VolumeOptions`, req)) ?? {};
        if (!isEmpty(Source)) {
            await req.own.freeVolume(string(Source, `${what}.Source`));
            req.make.push(() => req.own.newVolume({ Name: Source, Labels }));
        }
        return { Type: 'volume', Source, Target, ReadOnly: ReadOnly === true, VolumeOptions: options };
    },
    async tmpfs({ Target, ReadOnly, TmpfsOptions }) {
        return { Type: 'tmpfs', Target, ReadOnly: ReadOnly === true, TmpfsOptions };
    },
};
const MOUNT_FIELDS = ['Type', 'Source', 'Target', 'ReadOnly', 'Consistency', 'BindOptions', 'VolumeOptions', 'TmpfsOptions'];

async function mounts(value, what, req) {
    const out = [];
    for (const [i, mount] of (Array.isArray(value) ? value : isEmpty(value) ? [] : refuse(`${what} must be a list`, 400)).entries()) {
        const where = `${what}[${i}]`;
        if (!isObject(mount)) refuse(`${where} must be an object`, 400);
        for (const [k, v] of Object.entries(mount)) if (!MOUNT_FIELDS.includes(k)) none(v, `${where}.${k}`);
        if (!Object.hasOwn(MOUNTS, mount.Type ?? '')) refuse(`${where}: mounts of type "${mount.Type}" aren't allowed`);
        out.push(await MOUNTS[mount.Type](mount, where, req));
    }
    return out;
}

/** "source:target[:options]", as the mount it stands for. */
function bindAsMount(bind) {
    const parts = string(bind, 'HostConfig.Binds').split(':');
    if (parts.length === 1) return { Type: 'volume', Target: bind };
    if (parts.length > 3) refuse(`the bind "${bind}" has too many parts`, 400);
    const [Source, Target, mode = ''] = parts;
    const options = mode.split(',').filter(Boolean);
    const other = options.find((o) => !['ro', 'rw', 'nocopy', 'private', 'rprivate'].includes(o));
    if (other) refuse(`the option "${other}" of the bind "${bind}" isn't allowed`);
    if (options.includes('ro') && options.includes('rw')) refuse(`the bind "${bind}" is both ro and rw`, 400);
    const ReadOnly = options.includes('ro');
    if (Source.startsWith('/')) return { Type: 'bind', Source, Target, ReadOnly };
    return { Type: 'volume', Source, Target, ReadOnly, VolumeOptions: { NoCopy: options.includes('nocopy') } };
}

async function volumesFrom(value, what, req) {
    if (isEmpty(value)) return undefined;
    if (!Array.isArray(value)) refuse(`${what} must be a list`, 400);
    const out = [];
    for (const from of value) {
        const [, ref, mode = ''] = /^([^:]+)(:ro|:rw)?$/.exec(string(from, what)) ?? refuse(`${what} "${from}" isn't allowed`);
        out.push((await container(ref, req)) + mode);
    }
    return out;
}

const RESOURCES = Object.fromEntries(
    ['CpuShares', 'Memory', 'NanoCpus', 'BlkioWeight', 'CpuPeriod', 'CpuQuota', 'CpusetCpus', 'CpusetMems', 'MemoryReservation', 'MemorySwap', 'MemorySwappiness', 'PidsLimit', 'Ulimits'].map((k) => [k, any]),
);

const updateFields = fields({
    ...RESOURCES,
    // The CLI always sends one, without a name when it stays as it is. See
    // removeNetwork() for why it can't change.
    RestartPolicy: (v, what) => (isObject(v) && isEmpty(v.Name) ? undefined : none(v, what)),
});

const LOG_DRIVERS = ['json-file', 'local', 'none']; // Others send logs elsewhere, as root.

const hostFields = fields({
    ...RESOURCES,
    RestartPolicy: any, // Not in an update: see removeNetwork().
    NetworkMode: networkMode,
    PidMode: namespace(),
    IpcMode: namespace('none', 'private', 'shareable'),
    CgroupnsMode: oneOf('private'),
    VolumesFrom: volumesFrom,
    VolumeDriver: oneOf('local'),
    LogConfig: async (value, what, req) => {
        const log = await fields({ Type: oneOf(...LOG_DRIVERS), Config: any })(value, what, req);
        // The daemon's default driver may be one of the others.
        return isEmpty(log?.Type) ? none(log?.Config, `${what}.Config without a Type`) : log;
    },
    Runtime: oneOf('runc'),
    Isolation: oneOf('default'),
    OomScoreAdj: (v, what) => (isEmpty(v) || v > 0 ? v : refuse(`a negative ${what} isn't allowed`)),
    // An empty list means that nothing is masked, not the default.
    MaskedPaths: unset,
    ReadonlyPaths: unset,
    ContainerIDFile: ignored, // The client writes it.
    ...Object.fromEntries(
        ['PortBindings', 'PublishAllPorts', 'AutoRemove', 'CapDrop', 'Dns', 'DnsOptions', 'DnsSearch', 'ExtraHosts', 'GroupAdd', 'ReadonlyRootfs', 'Tmpfs', 'ShmSize', 'ConsoleSize', 'Init'].map((k) => [k, any]),
    ),
});

/** The body's HostConfig, its binds and mounts made into one list. */
async function hostConfig(value, what, req) {
    const { Binds: given, Mounts, ...rest } = isObject(value) ? value : isEmpty(value) ? {} : refuse(`${what} must be an object`, 400);
    const Binds = Array.isArray(given) ? given : isEmpty(given) ? [] : refuse(`${what}.Binds must be a list`, 400);
    const out = await hostFields(rest, what, req);
    out.Mounts = [...(await mounts(Binds.map(bindAsMount), `${what}.Binds`, req)), ...(await mounts(Mounts, `${what}.Mounts`, req))];
    out.Annotations = { [OWNER]: req.account };
    return out;
}

const containerFields = fields({
    ...Object.fromEntries(
        ['Hostname', 'Domainname', 'User', 'AttachStdin', 'AttachStdout', 'AttachStderr', 'ExposedPorts', 'Tty', 'OpenStdin', 'StdinOnce', 'Env', 'Cmd', 'Healthcheck', 'ArgsEscaped', 'Image', 'WorkingDir', 'Entrypoint', 'NetworkDisabled', 'MacAddress', 'StopSignal', 'StopTimeout', 'Shell'].map((k) => [k, any]),
    ),
    OnBuild: ignored,
    Volumes: (value, what) => {
        const bad = Object.keys(value ?? {}).find((p) => !p.startsWith('/') || p.includes(':'));
        return bad === undefined ? value : refuse(`${what} "${bad}" isn't allowed`);
    },
    Labels: labels,
    HostConfig: hostConfig,
    NetworkingConfig: networking,
});

async function createContainer(req) {
    const body = await containerFields({ HostConfig: {}, ...(await req.json()) }, '', req);
    // The lists an agent sees are filtered by label, the only way there is.
    body.Labels = { ...body.Labels, [OWNER]: req.account };
    // Only now, so that nothing is left of a container that is refused.
    for (const make of req.make) await make();
    return { body };
}

/**
 * A container keeps its networks and volumes by name, and the daemon looks
 * them up when it starts. By then a name may be that of a network of the
 * user's, or a bound directory may be one an agent with more access could swap.
 */
async function startContainer(req) {
    const { found, own } = req;
    const { HostConfig, NetworkSettings } = found;
    const joined = Object.keys(NetworkSettings?.Networks ?? {});
    const mode = HostConfig?.NetworkMode;
    if (mode && !mode.startsWith('container:')) joined.push(mode);
    for (const name of new Set(joined)) if (!DEFAULT_NETWORKS.includes(name)) await own.network(name);
    await boundVolumes(req);
}

/** Check what a container binds from. For a copy too, the daemon mounts the volumes of one that is stopped. */
async function boundVolumes({ found, boundHere }) {
    for (const { Name } of found.Mounts ?? []) if (Name?.startsWith(BIND_VOLUME)) await boundHere(Name);
}

/**
 * Not while the daemon may start a container of the agent's that goes by its
 * name, which would then join another network that takes the name. One that is
 * stopped and disconnected is checked when the agent starts it.
 */
async function removeNetwork({ found, own }) {
    for (const c of await own.containers()) {
        const joined = Object.hasOwn(c.NetworkSettings?.Networks ?? {}, found.Name);
        if (!joined && ![found.Name, found.Id].includes(c.HostConfig?.NetworkMode)) continue;
        const name = c.Names?.[0] ?? c.Id;
        if (joined) refuse(`the container ${name} still uses the network ${found.Name}; remove or disconnect it first`, 409);
        const policy = (await own.container(c.Id)).HostConfig.RestartPolicy?.Name || 'no';
        if (!['created', 'exited', 'dead'].includes(c.State) || !['no', 'unless-stopped'].includes(policy)) {
            refuse(`the container ${name} was made for the network ${found.Name}, and Docker may start it again by itself; remove it first`, 409);
        }
    }
}

const execFields = fields({
    ...Object.fromEntries(['User', 'Tty', 'ConsoleSize', 'AttachStdin', 'AttachStdout', 'AttachStderr', 'DetachKeys', 'Env', 'WorkingDir', 'Cmd', 'Detach'].map((k) => [k, any])),
});

// --- networks, volumes and images ------------------------------------------------

const networkFields = fields({
    Name: any,
    CheckDuplicate: ignored,
    Driver: oneOf('bridge'),
    Scope: oneOf('local'),
    ...Object.fromEntries(['Internal', 'Attachable', 'EnableIPv4', 'EnableIPv6'].map((k) => [k, any])),
    // A chosen subnet could take over addresses the host has a route to.
    IPAM: fields({ Driver: oneOf('default'), Config: none, Options: none }),
    // Others name a bridge of the host's to use, or open the network to it.
    Options: fields(Object.fromEntries(['com.docker.network.bridge.enable_icc', 'com.docker.network.bridge.enable_ip_masquerade', 'com.docker.network.driver.mtu'].map((k) => [k, any]))),
    Labels: labels,
});

const volumeFields = fields({
    Name: any,
    Driver: oneOf('local'),
    DriverOpts: none, // The local driver can mount any path of the host's.
    Labels: labels,
});

const parseJson = (text, what) => {
    try {
        return JSON.parse(text);
    } catch {
        return refuse(`${what} isn't JSON`, 400);
    }
};

/** Only the agent's own: its filters, with one more. */
function ownOnly({ query, account }) {
    const given = parseJson(query.get('filters') || '{}', 'filters');
    if (!isObject(given)) refuse('filters must be an object', 400);
    const filters = {};
    // Each is a list, or in older clients an object with the values as keys.
    for (const [k, v] of Object.entries(given)) filters[k] = Array.isArray(v) ? v : Object.keys(v ?? {});
    filters.label = [...(Object.hasOwn(filters, 'label') ? filters.label : []), `${OWNER}=${account}`];
    query.set('filters', JSON.stringify(filters));
}

async function build(req) {
    const { query } = req;
    if (!['', '1'].includes(query.get('version') ?? '')) refuse(CLASSIC_BUILDS);
    const mode = query.get('networkmode');
    // By id, as the build may start long after this.
    if (mode) query.set('networkmode', DEFAULT_NETWORKS.includes(mode) || mode === 'host' ? await network(mode, req) : (await req.own.network(mode)).Id);
    query.set('labels', JSON.stringify({ ...labels(parseJson(query.get('labels') || '{}', 'labels'), 'labels'), [BUILDER]: req.account }));
    // A failed build would leave a container that the agent can't remove.
    query.set('forcerm', '1');
    // You may run what has this tag, so it stays yours.
    for (const tag of query.getAll('t').filter(Boolean)) await req.own.newTag(tag);
    return { stream: 'application/x-tar' };
}

async function pull({ query, own }) {
    const [image, tag] = [query.get('fromImage') ?? '', query.get('tag') ?? ''];
    if (!tag && !/[:@][^/]*$/.test(image)) refuse('name the tag to pull', 400); // Or it would be all of them.
    // An agent can be the registry, so what the user has stays as it is, a
    // newer postgres:17 too. A digest moves no tag.
    if (!tag.includes(':') && !(!tag && image.includes('@'))) await own.newTag(tag ? `${image}:${tag}` : image);
}

const CLASSIC_BUILDS = "BuildKit isn't allowed, as what it is asked for can't be checked. Build with DOCKER_BUILDKIT=0, the classic builder";

// --- endpoints -----------------------------------------------------------------

// Not `pull`, which would replace the images a Dockerfile builds from. The
// daemon also does that by itself for one it only has for another platform.
const BUILD_PARAMS = 'dockerfile t q nocache rm forcerm buildargs labels target platform shmsize memory memswap cpushares cpusetcpus cpusetmems cpuperiod cpuquota ulimits networkmode extrahosts cachefrom version buildid';

// "METHOD /path": the query parameters it takes, and what else to check or
// change. In a path, {container}, {network}, {volume}, {exec} and {image} must
// be the agent's own; {any} is any image. A handler returns { body } to send
// as JSON, { stream } to pass the client's body on as that type, { upgrade }
// when the connection may become a stream, or { answer } to send back itself.
export const ENDPOINTS = {
    'GET /_ping': [],
    'HEAD /_ping': [],
    'GET /version': [],
    'GET /info': [],
    'GET /events': ['since until filters', ownOnly],

    'GET /containers/json': ['all limit size filters', ownOnly],
    'POST /containers/create': ['name platform', createContainer],
    'GET /containers/{container}/json': ['size'],
    'GET /containers/{container}/top': [], // Not ps_args, for the ps the daemon runs on the host.
    'GET /containers/{container}/logs': ['follow stdout stderr since until timestamps tail details'],
    'GET /containers/{container}/stats': ['stream one-shot'],
    'GET /containers/{container}/changes': [],
    'POST /containers/{container}/start': ['detachKeys', startContainer],
    'POST /containers/{container}/stop': ['t signal'],
    'POST /containers/{container}/restart': ['t signal', startContainer],
    'POST /containers/{container}/kill': ['signal'],
    'POST /containers/{container}/pause': [],
    'POST /containers/{container}/unpause': [],
    'POST /containers/{container}/wait': ['condition'],
    'POST /containers/{container}/resize': ['h w'],
    'POST /containers/{container}/rename': ['name'],
    'POST /containers/{container}/update': ['', async (req) => ({ body: await updateFields(await req.json(), '', req) })],
    'POST /containers/{container}/attach': ['stream stdin stdout stderr logs detachKeys', () => ({ upgrade: true })],
    'HEAD /containers/{container}/archive': ['path', boundVolumes],
    'GET /containers/{container}/archive': ['path', boundVolumes],
    'PUT /containers/{container}/archive': ['path noOverwriteDirNonDir copyUIDGID', async (req) => (await boundVolumes(req), { stream: 'application/x-tar' })],
    'DELETE /containers/{container}': ['v force'],

    'POST /containers/{container}/exec': ['', async (req) => ({ body: await execFields(await req.json(), '', req) })],
    'GET /exec/{exec}/json': [],
    'POST /exec/{exec}/resize': ['h w'],
    'POST /exec/{exec}/start': ['', async (req) => ({ upgrade: true, body: await fields({ Detach: any, Tty: any, ConsoleSize: any })(await req.json(), '', req) })],

    'GET /networks': ['filters', ownOnly],
    'POST /networks/create': [
        '',
        async (req) => {
            const body = await networkFields(await req.json(), '', req);
            return { body: { ...body, Labels: { ...body.Labels, [OWNER]: req.account } } };
        },
    ],
    'GET /networks/{network}': ['verbose scope'],
    'DELETE /networks/{network}': ['', removeNetwork],
    'POST /networks/{network}/connect': ['', async (req) => ({ body: await fields({ Container: (ref) => container(ref, req), EndpointConfig: endpoint })(await req.json(), '', req) })],
    'POST /networks/{network}/disconnect': ['', async (req) => ({ body: await fields({ Container: (ref) => container(ref, req), Force: any })(await req.json(), '', req) })],

    'GET /volumes': ['filters', ownOnly],
    'POST /volumes/create': ['', async (req) => ({ answer: { status: 201, body: await req.own.newVolume(await volumeFields(await req.json(), '', req)) } })],
    'GET /volumes/{volume}': [],
    'DELETE /volumes/{volume}': ['force'],

    'GET /images/json': ['all filters shared-size digests manifests'],
    'GET /images/{any}/json': ['platform manifests'],
    'GET /distribution/{any}/json': [],
    'POST /images/create': ['fromImage tag platform', pull],
    'DELETE /images/{image}': ['force noprune'],
    'POST /build': [BUILD_PARAMS, build],
};

// Those clients try, with more to say than that it isn't allowed.
const REASONS = [
    [/^\/(session|grpc)$/, CLASSIC_BUILDS],
    [/\/prune$/, "pruning isn't allowed, as it would remove what isn't yours; remove your own by name"],
];

const IMAGE = '([\\w.:@/-]+)';
const ROUTES = Object.entries(ENDPOINTS).map(([key, [params = '', handler]]) => {
    const [method, path] = key.split(' ');
    const kind = /\{(\w+)\}/.exec(path)?.[1];
    const pattern = new RegExp(`^${path.replace(/\{(\w+)\}/, (_, k) => (k === 'any' || k === 'image' ? IMAGE : '([\\w.-]+)'))}$`);
    return { method, path, kind, pattern, params: params.split(' ').filter(Boolean), handler };
});

/** The query parameters the endpoint takes. Others may only be there empty. */
function queryFor(params, given) {
    const query = new URLSearchParams();
    for (const [k, v] of given) {
        if (!params.includes(k)) {
            if (!['', '0', 'false', 'null', '[]', '{}'].includes(v)) refuse(`the parameter ${k} isn't allowed here`);
        } else if (k !== 't' && query.has(k)) refuse(`the parameter ${k} is there twice`, 400);
        else query.append(k, v);
    }
    return query;
}

/** The version and path of a request's URL. */
function parsePath(path) {
    const [, minor, rest] = /^(?:\/v1\.(\d{1,3}))?(\/.*)$/s.exec(path) ?? refuse("the path isn't one of the Docker API's");
    // The daemon would clean these up into another path.
    if (/[^\w.:@/-]/.test(rest) || rest.split('/').slice(1).some((part) => ['', '.', '..'].includes(part))) refuse(`the path ${path} isn't allowed`);
    const [, reason] = REASONS.find(([pattern]) => pattern.test(rest)) ?? [];
    if (reason) refuse(reason);
    if (minor === undefined) {
        if (!['/_ping', '/version'].includes(rest)) refuse('a request must name the API version, as in /v1.45/info');
    } else if (Number(minor) < MIN_API || Number(minor) > MAX_API) refuse(`API version 1.${minor} isn't allowed, only 1.${MIN_API} (Docker 26) to 1.${MAX_API}`, 400);
    return { prefix: minor === undefined ? '' : `/v1.${minor}`, path: rest };
}

/**
 * The real path of `path` when it is there, and nothing on the way to it is
 * outside `dirs`, else null. It looks at nothing outside them, or the answer
 * would tell what is there.
 */
function followInside(path, dirs) {
    const enter = (p) => {
        const dir = dirs.find((d) => under(p, [d]));
        return dir ? { at: dir, rest: p.slice(dir.length).split('/') } : null;
    };
    let here = enter(path);
    let links = 0;
    while (here?.rest.length) {
        const [part, ...rest] = here.rest;
        if (part === '' || part === '.') here = { at: here.at, rest };
        else if (part === '..') here = dirs.includes(here.at) ? null : { at: dirname(here.at), rest };
        else {
            const at = join(here.at, part);
            let target = null; // Of a link.
            try {
                if (lstatSync(at).isSymbolicLink()) target = readlinkSync(at);
            } catch {
                return null; // Not there, out of reach, or swapped just now.
            }
            if (++links > 1000) return null;
            if (target === null) here = { at, rest };
            else {
                const to = target.startsWith('/') ? enter(target) : { at: here.at, rest: target.split('/') };
                here = to && { at: to.at, rest: [...to.rest, ...rest] };
            }
        }
    }
    return here?.at ?? null;
}

/** Where filesystems are mounted. */
const mountPoints = () =>
    readFileSync('/proc/self/mountinfo', 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((line) => line.split(' ')[4].replace(/\\([0-7]{3})/g, (_, o) => String.fromCharCode(parseInt(o, 8))));

/** Directories without those inside another: an agent could swap a directory in one it can write. */
export function outermost(dirs) {
    return [...new Set(dirs)].filter((d, _, all) => !under(d, all.filter((other) => other !== d)));
}

/**
 * The policy for one agent. `roots` are what it may bind from, as { path, id }
 * with a real path and what idAt() said of it when the agent started, and
 * `ask(method, path, body)` asks the daemon, giving { status, body }.
 *
 * Returns check(method, url, json), which gives what to pass on, as
 * { path, body, stream, upgrade } or { answer }, and throws a Refusal for what the agent may not do.
 * `json()` reads the request's body.
 */
export function createPolicy({ account, roots, ask }) {
    const dirs = roots.map((r) => r.path);
    const binds = outermost(dirs);
    const moved = (dir) => !roots.some((r) => r.path === dir && r.id && r.id === idAt(dir));

    /** What the daemon has by this name, or null. */
    async function find(path) {
        const { status, body } = await ask('GET', path);
        if (status === 200) return body;
        if (status === 404) return null;
        return refuse(body?.message ?? `the daemon answered ${status}`, status);
    }

    /** The checks of ownership, for one API version. */
    function ownership(prefix) {
        const mine = async (kind, ref, pattern, pathOf, ownerOf) => {
            if (!pattern.test(string(ref, `the ${kind}`))) refuse(`"${ref}" isn't the name of a ${kind}`, 400);
            const found = (await find(prefix + pathOf(ref))) ?? refuse(`no such ${kind}: ${ref}`, 404);
            return ownerOf(found) === account ? found : refuse(`the ${kind} ${ref} isn't yours: it wasn't made by this agent`);
        };
        // A volume without a name has no label of ours: the daemon makes it with
        // the container, and compose passes it on to the one that replaces it.
        const ownsVolume = async ({ Name, Labels }) => {
            if (Labels?.[OWNER] === account) return true;
            if (Name.startsWith(BIND_VOLUME)) return false;
            for (const { Id, Mounts } of await own.containers()) {
                if (!Mounts?.some((m) => m.Type === 'volume' && m.Name === Name)) continue;
                // The list goes by a label, which an image can have too.
                if ((await find(`${prefix}/containers/${Id}/json`))?.HostConfig?.Annotations?.[OWNER] === account) return true;
            }
            return false;
        };
        const own = {
            container: (ref) => mine('container', ref, NAME, (r) => `/containers/${r}/json`, (c) => c.HostConfig?.Annotations?.[OWNER]),
            network: (ref) => mine('network', ref, NAME, (r) => `/networks/${r}`, (n) => n.Labels?.[OWNER]),
            async volume(ref) {
                if (!NAME.test(string(ref, 'the volume'))) refuse(`"${ref}" isn't the name of a volume`, 400);
                const found = (await find(`${prefix}/volumes/${ref}`)) ?? refuse(`no such volume: ${ref}`, 404);
                return (await ownsVolume(found)) ? found : refuse(`the volume ${ref} isn't yours: it wasn't made by this agent`);
            },
            /** The agent's containers, running or not, as the daemon lists them. */
            async containers() {
                const query = new URLSearchParams({ all: '1', filters: JSON.stringify({ label: [`${OWNER}=${account}`] }) });
                const list = await find(`${prefix}/containers/json?${query}`);
                return Array.isArray(list) ? list : refuse("the daemon didn't list the containers", 502);
            },
            /** Refuse the name of a volume that is there and not the agent's. */
            async freeVolume(Name) {
                if (!NAME.test(Name)) refuse(`"${Name}" can't name a volume`, 400);
                if (Name.startsWith(BIND_VOLUME)) refuse(`the volume ${Name} is Kronik's, for binds`);
                const there = await find(`${prefix}/volumes/${Name}`);
                if (there && !(await ownsVolume(there))) refuse(`the volume ${Name} isn't yours: it wasn't made by this agent`);
            },
            image: (ref) => mine('image', ref, new RegExp(`^${IMAGE}$`), (r) => `/images/${r}/json`, (i) => i.Config?.Labels?.[BUILDER]),
            async exec(ref) {
                if (!/^[0-9a-f]+$/.test(ref)) refuse(`"${ref}" isn't the id of an exec`, 400);
                const found = (await find(`${prefix}/exec/${ref}/json`)) ?? refuse(`no such exec: ${ref}`, 404);
                await own.container(found.ContainerID);
                return found;
            },
            /** Make a volume. For a name that is taken the daemon gives the one there is, which must be the agent's. */
            async newVolume({ Name, Labels } = {}) {
                if (!isEmpty(Name)) await own.freeVolume(string(Name, 'the name'));
                const { status, body } = await ask('POST', `${prefix}/volumes/create`, { Name, Driver: 'local', Labels: { ...Labels, [OWNER]: account } });
                if (status !== 201) refuse(body?.message ?? `the daemon answered ${status}`, status);
                return (await ownsVolume(body)) ? body : refuse(`the volume ${Name} isn't yours: it wasn't made by this agent`);
            },
            /** Refuse a tag of an image the agent didn't build. */
            async newTag(tag) {
                if (!new RegExp(`^${IMAGE}$`).test(tag) || tag.split('/').some((part) => ['', '.', '..'].includes(part))) refuse(`"${tag}" can't name an image`, 400);
                const there = await find(`${prefix}/images/${tag}/json`);
                if (there && there.Config?.Labels?.[BUILDER] !== account) refuse(`there is an image ${tag} already that this agent didn't build. It can be run, but not replaced; use another name (with compose, another project: -p)`);
            },
        };
        return own;
    }

    /**
     * Where to bind a path from. The daemon looks a bind's source up again each
     * time the container starts, by when the agent may have put a link in its
     * place. So nothing is bound by its path: the agent's directory becomes
     * a read-only volume, and the daemon looks for the rest inside that
     * itself, refusing what leads out of it.
     */
    async function bindVolume(prefix, source, make) {
        const gone = binds.find((d) => under(resolve(source), [d]) && moved(d));
        if (gone) refuse(`${gone} has moved since this agent started`);
        const real = followInside(resolve(source), binds.filter((d) => !moved(d)));
        const root = real && binds.find((d) => under(real, [d]));
        // The same for a link that leads out, or the answer would say what is there.
        if (!root && under(resolve(source), dirs)) refuse(`${source} doesn't exist, or leads out of this agent's directories`);
        if (!root) refuse(`${source} isn't in one of this agent's directories (${dirs.join(', ')})`);
        // The volume has the root's own filesystem only, so the bind would be empty there.
        const inner = mountPoints().find((m) => m !== root && under(m, [root]) && (under(m, [real]) || under(real, [m])));
        if (inner) refuse(`${source} can't be bound, as another filesystem is mounted at ${inner}`);
        const Name = BIND_VOLUME + createHash('sha256').update(root).digest('hex').slice(0, 24);
        const DriverOpts = { type: 'none', o: 'bind,ro', device: root };
        make.push(async () => {
            const { status, body } = await ask('POST', `${prefix}/volumes/create`, { Name, Driver: 'local', DriverOpts, Labels: { [`${RESERVED}bind`]: root } });
            if (status !== 201) refuse(body?.message ?? `the daemon answered ${status}`, status);
            // Someone could have made another by that name.
            const same = body.Driver === 'local' && Object.keys(body.Options ?? {}).length === 3 && Object.entries(DriverOpts).every(([k, v]) => body.Options[k] === v);
            if (!same) refuse(`the volume ${Name} isn't the one Kronik makes for ${root}; remove it`);
        });
        return { volume: Name, subpath: relative(root, real) };
    }

    /** Refuse a volume of Kronik's for a directory that isn't one of this agent's now, or has moved. */
    async function boundHere(prefix, name) {
        const dir = (await find(`${prefix}/volumes/${name}`))?.Options?.device;
        if (!binds.includes(dir) || moved(dir)) refuse(`the container binds from ${dir}, which isn't a directory this agent binds from now; create it again`);
    }

    return async function check(method, url, json) {
        const at = url.indexOf('?');
        const { prefix, path } = parsePath(at < 0 ? url : url.slice(0, at));
        for (const route of ROUTES) {
            const ref = route.method === method && route.pattern.exec(path);
            if (!ref) continue;
            const own = ownership(prefix);
            let to = path;
            let found;
            if (route.kind && route.kind !== 'any') {
                found = await own[route.kind](ref[1]);
                // An image goes by the tag it was asked for, which is what is removed.
                if (route.kind === 'container' || route.kind === 'network') to = route.path.replace(/\{\w+\}/, found.Id);
            }
            const query = queryFor(route.params, new URLSearchParams(at < 0 ? '' : url.slice(at + 1)));
            const make = []; // The volumes to make once all of a body has passed.
            const req = { account, query, json, own, found, make, bindVolume: (source) => bindVolume(prefix, source, make), boundHere: (name) => boundHere(prefix, name) };
            const result = (await route.handler?.(req)) ?? {};
            return { ...result, path: prefix + to + (query.size ? `?${query}` : '') };
        }
        // `docker inspect` tries an image's name as a container's first, and
        // goes on when there is none.
        if (method === 'GET' && /^\/(containers\/.+\/json|(networks|volumes)\/.+)$/.test(path)) refuse(`no such object: ${path}`, 404);
        return refuse(`${method} ${path} isn't allowed`);
    };
}
