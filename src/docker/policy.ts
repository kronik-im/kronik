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
import { basename, dirname, join, relative, resolve } from 'node:path';
import { codeOf, isObject, messageOf, type JsonObject } from '../json.js';
import { idAt, isDir, makeDirsIn, under } from '../paths.js';
import {
    containerOf,
    containersOf,
    execOf,
    imageOf,
    networkOf,
    pathStatOf,
    reasonIn,
    volumeOf as asVolume,
    type Ask,
    type Container,
    type Exec,
    type Image,
    type ListedContainer,
    type Network,
    type Volume,
} from './daemon.js';
import { refuse } from './refusal.js';

export const OWNER = 'im.kronik.agent';
export const BUILDER = 'im.kronik.built-by';
const RESERVED = 'im.kronik.';
const BIND_VOLUME = 'kronik-bind-';
const WRITABLE_VOLUME = `${BIND_VOLUME}rw-`;
const PIN = `${RESERVED}pin`; // On the mounts Kronik adds to a writable bind.

// From 1.45 (Docker 26) a volume can be mounted by subpath, which binds need.
// The last is the newest API these rules were written for: clients are told
// the daemon has no newer one, and then use that.
export const MIN_API = 45;
export const MAX_API = 52;

/** A mount of a container, as in a request to make one. */
interface Mount {
    Type?: string;
    Source?: string;
    Target: string;
    ReadOnly?: boolean;
    VolumeOptions?: { NoCopy?: unknown; Subpath?: string; Labels?: JsonObject };
    TmpfsOptions?: unknown;
}

interface BindOptions {
    writable: boolean;
    /** Make a directory that isn't there, as Docker would. */
    create: boolean;
}

/** The agent's objects, by name or id. Each refuses one that isn't there, or isn't the agent's. */
interface Own {
    container(ref: unknown): Promise<Container>;
    network(ref: unknown): Promise<Network>;
    volume(ref: unknown): Promise<Volume>;
    image(ref: unknown): Promise<Image>;
    exec(ref: string): Promise<Exec>;
    /** The agent's containers, running or not, as the daemon lists them. */
    containers(): Promise<ListedContainer[]>;
    /** Refuse the name of a volume that is there and not the agent's. */
    freeVolume(name: string): Promise<void>;
    /** The volumes of any image, by target. One that isn't there has none: the daemon refuses the container. */
    imageVolumes(ref: unknown): Promise<JsonObject>;
    /** Make a volume, and give the daemon's answer. For a name that is taken that is the one there is, which must be the agent's. */
    newVolume(volume: { Name?: unknown; Labels?: JsonObject }): Promise<unknown>;
    /** Refuse a tag of an image the agent didn't build. */
    newTag(tag: string): Promise<void>;
}

/** A request as the rules and handlers see it. `F` is the object that its path names. */
interface Req<F = unknown> {
    account: string;
    query: URLSearchParams;
    /** Reads the request's body. */
    json: () => Promise<JsonObject>;
    own: Own;
    found: F;
    /** The volumes to make once all of a body has passed. */
    make: (() => Promise<unknown>)[];
    /** For the client to show with what the daemon answers. */
    warnings: string[];
    /** The targets of what comes from other containers. */
    inherited: string[];
    /** Whether a start is part of a restart. */
    restart?: boolean;
    pins(mounts: Mount[], volumes: string[]): Mount[];
    needsPins(mounts: Mount[]): boolean;
    isGuarded(mounts: Mount[]): boolean;
    stillWritable(container: Container): void;
    inTurn<T>(id: string, act: () => Promise<T>): Promise<T>;
    bindVolume(source: string, how: BindOptions): Promise<{ volume: string; subpath: string }>;
    boundHere(name: string): Promise<void>;
    checkTargets: (container: Container) => Promise<void>;
    daemon: (method: string, path: string) => Promise<Answer>;
}

export interface Answer {
    status: number;
    body?: unknown;
}

/** What a handler makes of a request. */
interface Passed {
    /** To send as JSON. */
    body?: unknown;
    /** The type to pass the client's own body on as. */
    stream?: string;
    /** Whether the connection may become a stream. */
    upgrade?: boolean;
    /** To send back, without passing the request on. */
    answer?: Answer;
}

/** What to pass on for a request, and where to. */
export interface Allowed extends Passed {
    path: string;
}

// --- rules for values ----------------------------------------------------------
//
// A rule takes a value, what to call it, and the request, and returns what to
// pass on, undefined for nothing.

type Rule<T = unknown> = (value: unknown, what: string, req: Req) => T | Promise<T>;
type Rules = Record<string, Rule>;
/** An object that passed its rules. */
type Checked<R extends Rules> = { [K in keyof R]?: Exclude<Awaited<ReturnType<R[K]>>, undefined> };

const isEmpty = (v: unknown): boolean =>
    v === undefined || v === null || v === false || v === 0 || v === '' || (typeof v === 'object' && Object.keys(v).length === 0);
const string = (v: unknown, what: string): string => (typeof v === 'string' ? v : refuse(`${what} must be a string`, 400));

const any: Rule = (v) => v;
const anyOf = <const K extends string>(...names: K[]): Record<K, Rule> => Object.fromEntries(names.map((k) => [k, any])) as Record<K, Rule>;
const optionalString: Rule<string | undefined> = (v, what) => (v === undefined || v === null ? undefined : string(v, what));
const ignored = () => undefined;
/** Clients send every field, most of them empty. */
const none = (v: unknown, what: string): undefined => (isEmpty(v) ? undefined : refuse(`${what} isn't allowed`));
/** For a field whose empty value isn't its default. */
const unset = (v: unknown, what: string): undefined => (v === undefined || v === null ? undefined : refuse(`${what} isn't allowed`));
const oneOf =
    (...allowed: string[]): Rule =>
    (v, what) =>
        isEmpty(v) || allowed.some((a) => a === v) ? v : refuse(`${what} "${v}" isn't allowed, only ${allowed.join(', ')}`);

/** Check an object that may have these fields only. */
async function pick<R extends Rules>(rules: R, value: JsonObject, what: string, req: Req): Promise<Checked<R>> {
    const out: JsonObject = {};
    for (const [name, v] of Object.entries(value)) {
        const rule = Object.hasOwn(rules, name) ? rules[name] : none;
        const passed = await rule(v, what ? `${what}.${name}` : name, req);
        if (passed !== undefined) out[name] = passed;
    }
    return out as Checked<R>;
}

/** The rule for such an object, which may be missing. */
const fields =
    <R extends Rules>(rules: R): Rule<Checked<R> | undefined> =>
    async (value, what, req) => {
        if (value === undefined || value === null) return undefined;
        return isObject(value) ? pick(rules, value, what, req) : refuse(`${what} must be an object`, 400);
    };

/** The request's body, checked. */
const bodyOf = async <R extends Rules>(rules: R, req: Req): Promise<Checked<R>> => pick(rules, await req.json(), '', req);

function labels(value: unknown, what: string): JsonObject {
    if (isEmpty(value)) return {};
    if (!isObject(value)) refuse(`${what} must be an object`, 400);
    const taken = Object.keys(value).find((k) => k.toLowerCase().startsWith(RESERVED));
    if (taken) refuse(`the label ${taken} is Kronik's to set`);
    return value;
}

// --- containers ----------------------------------------------------------------

const NAME = /^[a-zA-Z0-9][\w.-]*$/;
const container = async (ref: unknown, req: Req): Promise<string> => (await req.own.container(ref)).Id;

/** A namespace: one of these, or that of a container of the agent's. */
const namespace =
    (...allowed: string[]): Rule =>
    async (value, what, req) => {
        if (isEmpty(value) || allowed.some((a) => a === value)) return value;
        const ref = /^container:(.+)$/s.exec(string(value, what))?.[1];
        if (!ref) refuse(`${what} "${value}" isn't allowed`);
        return `container:${await container(ref, req)}`;
    };

/**
 * A container's processes reach the files of those they share a PID namespace
 * with. So one whose processes others join must be fit to use itself, and one
 * from before Kronik took CAP_MKNOD away could leave device files in a bind.
 */
async function pidMode(value: unknown, what: string, req: Req): Promise<unknown> {
    const passed = await namespace()(value, what, req);
    if (isEmpty(passed)) return passed;
    const found = await req.own.container(string(passed, what).slice('container:'.length));
    if (!found.HostConfig.CapDrop.some((c) => /^(CAP_)?(MKNOD|ALL)$/i.test(c)))
        refuse(
            `${what}: the container ${string(value, what).slice('container:'.length)} is from before Kronik kept containers from making device files; create it again`,
        );
    await boundVolumes(req, found);
    return passed;
}

const DEFAULT_NETWORKS = ['default', 'bridge', 'none'];
async function network(ref: string, req: Req): Promise<string> {
    if (DEFAULT_NETWORKS.includes(ref)) return ref;
    if (ref === 'host') refuse("the host's network isn't allowed; publish ports instead");
    const { Id } = await req.own.network(ref);
    // What may be the start of an id could lead to another network once the
    // agent removes this one. Other names stay, as clients look for them later.
    return /^[0-9a-f]+$/i.test(ref) ? Id : ref;
}

async function networkMode(value: unknown, what: string, req: Req): Promise<unknown> {
    if (isEmpty(value)) return value;
    const mode = string(value, what);
    return mode.startsWith('container:') ? namespace()(mode, what, req) : network(mode, req);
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
    EndpointsConfig: async (value: unknown, what: string, req: Req) => {
        if (isEmpty(value)) return undefined;
        if (!isObject(value)) refuse(`${what} must be an object`, 400);
        const out: JsonObject = {};
        for (const [name, v] of Object.entries(value)) out[await network(name, req)] = (await endpoint(v, `${what}.${name}`, req)) ?? {};
        return out;
    },
});

const bindOptions = fields({
    Propagation: oneOf('private', 'rprivate'),
    NonRecursive: ignored,
    CreateMountpoint: ignored, // See the bind rule.
    ReadOnlyNonRecursive: ignored,
    ReadOnlyForceRecursive: ignored,
});

const volumeOptions = fields({
    NoCopy: any,
    Labels: labels,
    Subpath: optionalString,
    DriverConfig: fields({ Name: oneOf('local'), Options: none }),
});

const bindMount = ({
    volume,
    subpath,
    target,
    readOnly,
    labels,
}: {
    volume: string;
    subpath: string;
    target: string;
    readOnly: boolean;
    labels?: JsonObject;
}): Mount => ({
    Type: 'volume',
    Source: volume,
    Target: target,
    ReadOnly: readOnly,
    VolumeOptions: { NoCopy: true, ...(subpath && { Subpath: subpath }), ...(labels && { Labels: labels }) },
});

/** What to mount for each type, `Target` being an absolute path. Any other type is refused. */
const MOUNTS: Record<string, (mount: JsonObject & { Target: string }, what: string, req: Req) => Promise<Mount>> = {
    async bind({ Source, Target, ReadOnly, BindOptions }, what, req) {
        await bindOptions(BindOptions, `${what}.BindOptions`, req);
        const create = isObject(BindOptions) && BindOptions.CreateMountpoint === true;
        const { volume, subpath } = await req.bindVolume(string(Source, `${what}.Source`), { writable: ReadOnly !== true, create });
        return bindMount({ volume, subpath, target: Target, readOnly: ReadOnly === true });
    },
    async volume({ Source, Target, ReadOnly, VolumeOptions }, what, req) {
        const { Labels, DriverConfig: _, ...options } = (await volumeOptions(VolumeOptions, `${what}.VolumeOptions`, req)) ?? {};
        const mount = { Type: 'volume', Target, ReadOnly: ReadOnly === true, VolumeOptions: options };
        if (isEmpty(Source)) return mount;
        const Name = string(Source, `${what}.Source`);
        await req.own.freeVolume(Name);
        req.make.push(() => req.own.newVolume({ Name, Labels }));
        return { ...mount, Source: Name };
    },
    async tmpfs({ Target, ReadOnly, TmpfsOptions }) {
        return { Type: 'tmpfs', Target, ReadOnly: ReadOnly === true, TmpfsOptions };
    },
};
const MOUNT_FIELDS = ['Type', 'Source', 'Target', 'ReadOnly', 'Consistency', 'BindOptions', 'VolumeOptions', 'TmpfsOptions'];

async function mounts(value: unknown, what: string, req: Req): Promise<Mount[]> {
    const out: Mount[] = [];
    const given: unknown[] = Array.isArray(value) ? value : isEmpty(value) ? [] : refuse(`${what} must be a list`, 400);
    for (const [i, mount] of given.entries()) {
        const where = `${what}[${i}]`;
        if (!isObject(mount)) refuse(`${where} must be an object`, 400);
        for (const [k, v] of Object.entries(mount)) if (!MOUNT_FIELDS.includes(k)) none(v, `${where}.${k}`);
        const { Type } = mount;
        if (typeof Type !== 'string' || !Object.hasOwn(MOUNTS, Type)) refuse(`${where}: mounts of type "${Type}" aren't allowed`);
        const target = string(mount.Target, `${where}.Target`);
        if (!target.startsWith('/')) refuse(`${where}.Target must be an absolute path`, 400);
        // As the daemon cleans it up, so that what is mounted inside it can be told.
        out.push(await MOUNTS[Type]({ ...mount, Target: resolve(target) }, where, req));
    }
    return out;
}

/** "source:target[:options]", as the mount it stands for. */
function bindAsMount(given: unknown): JsonObject {
    const bind = string(given, 'HostConfig.Binds');
    const parts = bind.split(':');
    if (parts.length === 1) return { Type: 'volume', Target: bind };
    if (parts.length > 3) refuse(`the bind "${bind}" has too many parts`, 400);
    const [Source, Target, mode = ''] = parts;
    const options = mode.split(',').filter(Boolean);
    const other = options.find((o) => !['ro', 'rw', 'nocopy', 'private', 'rprivate'].includes(o));
    if (other) refuse(`the option "${other}" of the bind "${bind}" isn't allowed`);
    if (options.includes('ro') && options.includes('rw')) refuse(`the bind "${bind}" is both ro and rw`, 400);
    const ReadOnly = options.includes('ro');
    if (Source.startsWith('/')) return { Type: 'bind', Source, Target, ReadOnly, BindOptions: { CreateMountpoint: true } };
    return { Type: 'volume', Source, Target, ReadOnly, VolumeOptions: { NoCopy: options.includes('nocopy') } };
}

const bindsWritable = ({ Mounts }: Container): boolean => Mounts.some(({ Name }) => Name?.startsWith(WRITABLE_VOLUME));

async function volumesFrom(value: unknown, what: string, req: Req): Promise<string[] | undefined> {
    if (isEmpty(value)) return undefined;
    if (!Array.isArray(value)) refuse(`${what} must be a list`, 400);
    const out: string[] = [];
    for (const from of value) {
        const [, ref, mode = ''] = /^([^:]+)(:ro|:rw)?$/.exec(string(from, what)) ?? refuse(`${what} "${from}" isn't allowed`);
        const found = await req.own.container(ref);
        // They would come without the check that startContainer() makes.
        if (bindsWritable(found)) refuse(`${what}: ${ref} has a writable bind, which can't be passed on; bind the directory itself`);
        req.inherited.push(...found.Mounts.flatMap((m) => m.Destination ?? []));
        out.push(found.Id + mode);
    }
    return out;
}

const RESOURCES = anyOf(
    'CpuShares',
    'Memory',
    'NanoCpus',
    'BlkioWeight',
    'CpuPeriod',
    'CpuQuota',
    'CpusetCpus',
    'CpusetMems',
    'MemoryReservation',
    'MemorySwap',
    'MemorySwappiness',
    'PidsLimit',
    'Ulimits',
);

const updateFields = {
    ...RESOURCES,
    // The CLI always sends one, without a name when it stays as it is. See
    // removeNetwork() for why it can't change.
    RestartPolicy: (v: unknown, what: string) => (isObject(v) && isEmpty(v.Name) ? undefined : none(v, what)),
};

const LOG_DRIVERS = ['json-file', 'local', 'none']; // Others send logs elsewhere, as root.

const hostFields = {
    ...RESOURCES,
    RestartPolicy: fields({ Name: any, MaximumRetryCount: any }), // Not in an update: see removeNetwork().
    NetworkMode: networkMode,
    PidMode: pidMode,
    IpcMode: namespace('none', 'private', 'shareable'),
    CgroupnsMode: oneOf('private'),
    VolumesFrom: volumesFrom,
    VolumeDriver: oneOf('local'),
    LogConfig: async (value: unknown, what: string, req: Req) => {
        const log = await fields({ Type: oneOf(...LOG_DRIVERS), Config: any })(value, what, req);
        // The daemon's default driver may be one of the others.
        return isEmpty(log?.Type) ? none(log?.Config, `${what}.Config without a Type`) : log;
    },
    Runtime: oneOf('runc'),
    Isolation: oneOf('default'),
    OomScoreAdj: (v: unknown, what: string) => {
        if (isEmpty(v)) return v;
        if (typeof v !== 'number') refuse(`${what} must be a number`, 400);
        return v > 0 ? v : refuse(`a negative ${what} isn't allowed`);
    },
    // An empty list means that nothing is masked, not the default.
    MaskedPaths: unset,
    ReadonlyPaths: unset,
    ContainerIDFile: ignored, // The client writes it.
    ...anyOf(
        'PortBindings',
        'PublishAllPorts',
        'AutoRemove',
        'CapDrop',
        'Dns',
        'DnsOptions',
        'DnsSearch',
        'ExtraHosts',
        'GroupAdd',
        'ReadonlyRootfs',
        'Tmpfs',
        'ShmSize',
        'ConsoleSize',
        'Init',
    ),
};

const restartsItself = ({ RestartPolicy }: { RestartPolicy?: { Name?: unknown } }): boolean => Boolean(RestartPolicy?.Name) && RestartPolicy?.Name !== 'no';

/** The body's HostConfig, its binds and mounts made into one list. */
async function hostConfig(value: unknown, what: string, req: Req) {
    const { Binds: given, Mounts, ...rest } = isObject(value) ? value : isEmpty(value) ? {} : refuse(`${what} must be an object`, 400);
    const Binds: unknown[] = Array.isArray(given) ? given : isEmpty(given) ? [] : refuse(`${what}.Binds must be a list`, 400);
    const checked = await pick(hostFields, rest, what, req);
    const CapDrop: unknown[] = Array.isArray(checked.CapDrop) ? checked.CapDrop : isEmpty(checked.CapDrop) ? [] : refuse(`${what}.CapDrop must be a list`, 400);
    const out = {
        ...checked,
        Mounts: [...(await mounts(Binds.map(bindAsMount), `${what}.Binds`, req)), ...(await mounts(Mounts, `${what}.Mounts`, req))],
        // Root in a container could leave a device file in a writable bind, which
        // opens the device for whoever can reach it on the host. For all of them,
        // as one can also get at the files of another whose processes it shares.
        CapDrop: [...CapDrop, 'MKNOD'],
        Annotations: { [OWNER]: req.account },
    };
    // The daemon takes both, and puts the tmpfs on top: a bind would be hidden,
    // but not what pins() mounts inside it.
    const twice = Object.keys(out.Tmpfs ?? {}).find((t) => out.Mounts.some((m) => m.Target === resolve(t)));
    if (twice) refuse(`${what} has both a tmpfs and another mount at ${twice}; leave one out`, 400);
    if (restartsItself(out) && req.isGuarded(out.Mounts)) {
        req.warnings.push(
            `kronik: the restart policy "${out.RestartPolicy?.Name}" is left out, as a container with a writable bind near a git repo may only start through Kronik. Start it again yourself when it stops`,
        );
        out.RestartPolicy = { Name: 'no' };
    }
    return out;
}

/** All but its HostConfig, for which there is hostConfig(). */
const containerFields = {
    ...anyOf(
        'Hostname',
        'Domainname',
        'User',
        'AttachStdin',
        'AttachStdout',
        'AttachStderr',
        'ExposedPorts',
        'Tty',
        'OpenStdin',
        'StdinOnce',
        'Env',
        'Cmd',
        'Healthcheck',
        'ArgsEscaped',
        'Image',
        'WorkingDir',
        'Entrypoint',
        'NetworkDisabled',
        'MacAddress',
        'StopSignal',
        'StopTimeout',
        'Shell',
    ),
    OnBuild: ignored,
    Volumes: (value: unknown, what: string) => {
        const bad = Object.keys(value ?? {}).find((p) => !p.startsWith('/') || p.includes(':'));
        return bad === undefined ? value : refuse(`${what} "${bad}" isn't allowed`);
    },
    Labels: labels,
    NetworkingConfig: networking,
};

async function createContainer(req: Req): Promise<Passed> {
    const { HostConfig: given, ...rest } = await req.json();
    const HostConfig = await hostConfig(given, 'HostConfig', req);
    const body = await pick(containerFields, rest, '', req);
    const { Mounts } = HostConfig;
    if (req.needsPins(Mounts)) {
        const volumes = [body.Volumes, HostConfig.Tmpfs, await req.own.imageVolumes(body.Image)].flatMap((v) => Object.keys(v ?? {}));
        Mounts.push(...req.pins(Mounts, [...volumes, ...req.inherited]));
    }
    // Only now, so that nothing is left of a container that is refused.
    for (const make of req.make) await make();
    // The lists an agent sees are filtered by label, the only way there is.
    return { body: { ...body, HostConfig, Labels: { ...body.Labels, [OWNER]: req.account } } };
}

/**
 * A container keeps its networks and volumes by name, and the daemon looks
 * them up when it starts. By then a name may be that of a network of the
 * user's, or a bound directory may be one an agent with more access could swap.
 */
async function startContainer(req: Req<Container>): Promise<Passed | void> {
    const { found, own } = req;
    const { HostConfig, NetworkSettings } = found;
    const joined = Object.keys(NetworkSettings.Networks);
    const mode = HostConfig.NetworkMode;
    if (mode && !mode.startsWith('container:')) joined.push(mode);
    for (const name of new Set(joined)) if (!DEFAULT_NETWORKS.includes(name)) await own.network(name);
    if (HostConfig.PidMode) await pidMode(HostConfig.PidMode, 'PidMode', req);
    if (!req.isGuarded(HostConfig.Mounts)) return checkBinds(req);
    return req.inTurn(found.Id, () => startGuarded(req));
}

/**
 * Start a container that has a writable bind with something read-only near it.
 * What it is checked for must still hold as it starts, and while it runs it can
 * change its own files, and the agent the links in the bound directory. So
 * the check is made with the container stopped, and nothing else can start it.
 */
async function startGuarded(req: Req<Container>): Promise<Passed> {
    const {
        query,
        own,
        found: { Id, HostConfig },
        daemon,
        checkTargets,
        restart,
    } = req;
    if (restartsItself(HostConfig)) refuse('Docker may start this container by itself, without the checks for its writable bind; create it again');
    if (restart) {
        if (HostConfig.AutoRemove)
            refuse('a container with a writable bind near a git repo is stopped to restart it, which would remove this one (--rm); run it again instead');
        const stopped = await daemon('POST', `/containers/${Id}/stop${query.size ? `?${query}` : ''}`);
        if (![204, 304].includes(stopped.status)) return { answer: stopped };
    }
    const found = await own.container(Id);
    if (found.State.Running) return { answer: { status: 304 } };
    await boundVolumes(req, found);
    await checkTargets(found);
    return { answer: await daemon('POST', `/containers/${Id}/start${!restart && query.size ? `?${query}` : ''}`) };
}

/**
 * Check what a container binds from: the user may have taken a directory from
 * the agent since. For a copy too, the daemon mounts the volumes of one that is stopped.
 */
async function boundVolumes(req: Req, found: Container): Promise<void> {
    for (const { Name } of found.Mounts) if (Name?.startsWith(BIND_VOLUME)) await req.boundHere(Name);
    req.stillWritable(found);
}
const checkBinds = (req: Req<Container>): Promise<void> => boundVolumes(req, req.found);

/** The daemon itself unpacks what is copied in, device files too, whatever the container may do. */
async function copyInto(req: Req<Container>): Promise<Passed> {
    if (bindsWritable(req.found))
        refuse("copying into a container that has a writable bind isn't allowed; write the file in the bound directory, or send it through `docker exec -i`");
    await checkBinds(req);
    return { stream: 'application/x-tar' };
}

/**
 * Not while the daemon may start a container of the agent's that goes by its
 * name, which would then join another network that takes the name. One that is
 * stopped and disconnected is checked when the agent starts it.
 */
async function removeNetwork({ found, own }: Req<Network>): Promise<void> {
    for (const c of await own.containers()) {
        const joined = Object.hasOwn(c.NetworkSettings.Networks, found.Name);
        if (!joined && ![found.Name, found.Id].some((n) => n === c.HostConfig.NetworkMode)) continue;
        const name = c.Names[0] ?? c.Id;
        if (joined) refuse(`the container ${name} still uses the network ${found.Name}; remove or disconnect it first`, 409);
        const policy = (await own.container(c.Id)).HostConfig.RestartPolicy.Name || 'no';
        if (!['created', 'exited', 'dead'].includes(c.State ?? '') || !['no', 'unless-stopped'].includes(policy)) {
            refuse(`the container ${name} was made for the network ${found.Name}, and Docker may start it again by itself; remove it first`, 409);
        }
    }
}

const execFields = anyOf('User', 'Tty', 'ConsoleSize', 'AttachStdin', 'AttachStdout', 'AttachStderr', 'DetachKeys', 'Env', 'WorkingDir', 'Cmd', 'Detach');

// --- networks, volumes and images ------------------------------------------------

const networkFields = {
    Name: any,
    CheckDuplicate: ignored,
    Driver: oneOf('bridge'),
    Scope: oneOf('local'),
    ...anyOf('Internal', 'Attachable', 'EnableIPv4', 'EnableIPv6'),
    // A chosen subnet could take over addresses the host has a route to.
    IPAM: fields({ Driver: oneOf('default'), Config: none, Options: none }),
    // Others name a bridge of the host's to use, or open the network to it.
    Options: fields(anyOf('com.docker.network.bridge.enable_icc', 'com.docker.network.bridge.enable_ip_masquerade', 'com.docker.network.driver.mtu')),
    Labels: labels,
};

const volumeFields = {
    Name: any,
    Driver: oneOf('local'),
    DriverOpts: none, // The local driver can mount any path of the host's.
    Labels: labels,
};

const parseJson = (text: string, what: string): unknown => {
    try {
        return JSON.parse(text);
    } catch {
        return refuse(`${what} isn't JSON`, 400);
    }
};

/** Only the agent's own: its filters, with one more. */
function ownOnly({ query, account }: Req): void {
    const given = parseJson(query.get('filters') || '{}', 'filters');
    if (!isObject(given)) refuse('filters must be an object', 400);
    const filters: Record<string, unknown[]> = {};
    // Each is a list, or in older clients an object with the values as keys.
    for (const [k, v] of Object.entries(given)) filters[k] = Array.isArray(v) ? v : Object.keys(v ?? {});
    filters.label = [...(Object.hasOwn(filters, 'label') ? filters.label : []), `${OWNER}=${account}`];
    query.set('filters', JSON.stringify(filters));
}

async function build(req: Req): Promise<Passed> {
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

async function pull({ query, own }: Req): Promise<void> {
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
const BUILD_PARAMS =
    'dockerfile t q nocache rm forcerm buildargs labels target platform shmsize memory memswap cpushares cpusetcpus cpusetmems cpuperiod cpuquota ulimits networkmode extrahosts cachefrom version buildid';

// "METHOD /path": the query parameters it takes, and what else to check or
// change. In a path, {container}, {network}, {volume}, {exec} and {image} must
// be the agent's own; {any} is any image.
const KINDS = ['container', 'network', 'volume', 'exec', 'image'] as const;
type Kind = (typeof KINDS)[number];
/** The object that a path with one of those names. */
type FoundFor<P extends string> = P extends `${string}{${infer K extends Kind}}${string}` ? Awaited<ReturnType<Own[K]>> : undefined;
type Handler<F> = (req: Req<F>) => Passed | void | Promise<Passed | void>;
type Endpoint<F> = readonly [params?: string, handler?: Handler<F>];
const endpoints = <P extends string>(all: { [K in P]: Endpoint<FoundFor<K>> }): Record<P, Endpoint<never>> => all;

export const ENDPOINTS = endpoints({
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
    'POST /containers/{container}/restart': ['t signal', (req) => startContainer({ ...req, restart: true })],
    'POST /containers/{container}/kill': ['signal'],
    'POST /containers/{container}/pause': [],
    'POST /containers/{container}/unpause': [],
    'POST /containers/{container}/wait': ['condition'],
    'POST /containers/{container}/resize': ['h w'],
    'POST /containers/{container}/rename': ['name'],
    'POST /containers/{container}/update': ['', async (req) => ({ body: await bodyOf(updateFields, req) })],
    'POST /containers/{container}/attach': [
        'stream stdin stdout stderr logs detachKeys',
        async (req) => {
            // One that isn't is checked when it starts, where clients show the reason.
            if (req.found.State.Running) await checkBinds(req);
            return { upgrade: true };
        },
    ],
    'HEAD /containers/{container}/archive': ['path', checkBinds],
    'GET /containers/{container}/archive': ['path', checkBinds],
    'PUT /containers/{container}/archive': ['path noOverwriteDirNonDir copyUIDGID', copyInto],
    'DELETE /containers/{container}': ['v force'],

    'POST /containers/{container}/exec': [
        '',
        async (req) => {
            await checkBinds(req);
            return { body: await bodyOf(execFields, req) };
        },
    ],
    'GET /exec/{exec}/json': [],
    'POST /exec/{exec}/resize': ['h w'],
    'POST /exec/{exec}/start': [
        '',
        async (req) => {
            await boundVolumes(req, await req.own.container(req.found.ContainerID));
            return { upgrade: true, body: await bodyOf(anyOf('Detach', 'Tty', 'ConsoleSize'), req) };
        },
    ],

    'GET /networks': ['filters', ownOnly],
    'POST /networks/create': [
        '',
        async (req) => {
            const body = await bodyOf(networkFields, req);
            return { body: { ...body, Labels: { ...body.Labels, [OWNER]: req.account } } };
        },
    ],
    'GET /networks/{network}': ['verbose scope'],
    'DELETE /networks/{network}': ['', removeNetwork],
    'POST /networks/{network}/connect': [
        '',
        async (req) => ({ body: await bodyOf({ Container: (ref) => container(ref, req), EndpointConfig: endpoint }, req) }),
    ],
    'POST /networks/{network}/disconnect': ['', async (req) => ({ body: await bodyOf({ Container: (ref) => container(ref, req), Force: any }, req) })],

    'GET /volumes': ['filters', ownOnly],
    'POST /volumes/create': ['', async (req) => ({ answer: { status: 201, body: await req.own.newVolume(await bodyOf(volumeFields, req)) } })],
    'GET /volumes/{volume}': [],
    'DELETE /volumes/{volume}': ['force'],

    'GET /images/json': ['all filters shared-size digests manifests'],
    'GET /images/{any}/json': ['platform manifests'],
    'GET /distribution/{any}/json': [],
    'POST /images/create': ['fromImage tag platform', pull],
    'DELETE /images/{image}': ['force noprune'],
    'POST /build': [BUILD_PARAMS, build],
});

// Those clients try, with more to say than that it isn't allowed.
const REASONS: [RegExp, string][] = [
    [/^\/(session|grpc)$/, CLASSIC_BUILDS],
    [/\/prune$/, "pruning isn't allowed, as it would remove what isn't yours; remove your own by name"],
];

const IMAGE = '([\\w.:@/-]+)';
const ROUTES = Object.entries<Endpoint<never>>(ENDPOINTS).map(([key, [params = '', handler]]) => {
    const [method, path] = key.split(' ');
    const kind = KINDS.find((k) => path.includes(`{${k}}`));
    const pattern = new RegExp(`^${path.replace(/\{(\w+)\}/, (_, k) => (k === 'any' || k === 'image' ? IMAGE : '([\\w.-]+)'))}$`);
    return { method, path, kind, pattern, params: params.split(' ').filter(Boolean), handler };
});

/** The query parameters the endpoint takes. Others may only be there empty. */
function queryFor(params: string[], given: URLSearchParams): URLSearchParams {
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
function parsePath(path: string): { prefix: string; path: string } {
    const [, minor, rest] = /^(?:\/v1\.(\d{1,3}))?(\/.*)$/s.exec(path) ?? refuse("the path isn't one of the Docker API's");
    // The daemon would clean these up into another path.
    if (
        /[^\w.:@/-]/.test(rest) ||
        rest
            .split('/')
            .slice(1)
            .some((part) => ['', '.', '..'].includes(part))
    )
        refuse(`the path ${path} isn't allowed`);
    const [, reason] = REASONS.find(([pattern]) => pattern.test(rest)) ?? [];
    if (reason) refuse(reason);
    if (minor === undefined) {
        if (!['/_ping', '/version'].includes(rest)) refuse('a request must name the API version, as in /v1.45/info');
    } else if (Number(minor) < MIN_API || Number(minor) > MAX_API)
        refuse(`API version 1.${minor} isn't allowed, only 1.${MIN_API} (Docker 26) to 1.${MAX_API}`, 400);
    return { prefix: minor === undefined ? '' : `/v1.${minor}`, path: rest };
}

/**
 * The real path of `path` when it is there, and nothing on the way to it is
 * outside `dirs`, else null. It looks at nothing outside them, or the answer
 * would tell what is there.
 */
function followInside(path: string, dirs: string[]): string | null {
    const enter = (p: string): { at: string; rest: string[] } | null => {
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
            let target: string | null = null; // Of a link.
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

/**
 * For a `path` that isn't there: { dir, names }, the real path of the nearest
 * directory above it that is, inside `dirs`, and what to make in it. Null when
 * something is in the way, such as a link that leads nowhere, or outside.
 */
function missingIn(path: string, dirs: string[]): { dir: string; names: string[] } | null {
    const names: string[] = [];
    for (let p = path; ; p = dirname(p)) {
        const dir = followInside(p, dirs);
        if (dir) {
            try {
                if (names.length && isDir(dir)) lstatSync(join(dir, names[0]));
            } catch (e) {
                if (codeOf(e) === 'ENOENT') return { dir, names };
            }
            return null;
        }
        if (p === '/') return null;
        names.unshift(basename(p));
    }
}

/** Where filesystems are mounted. */
const mountPoints = (): string[] =>
    readFileSync('/proc/self/mountinfo', 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((line) => line.split(' ')[4].replace(/\\([0-7]{3})/g, (_, o) => String.fromCharCode(parseInt(o, 8))));

/** Directories without those inside another: an agent could swap a directory in one it can write. */
export function outermost(dirs: string[]): string[] {
    return [...new Set(dirs)].filter(
        (d, _, all) =>
            !under(
                d,
                all.filter((other) => other !== d),
            ),
    );
}

/** A directory, by its real path, and what idAt() said of it when the agent started. */
interface Dir {
    path: string;
    id: string | null;
}

export interface Root extends Dir {
    /** Whether the agent can write it. The nearest root above a path says so for the path. */
    writable?: boolean;
    /** A directory around it that other agents can write, who could put something else in its place. */
    base?: Dir;
}

export interface PolicySpec {
    account: string;
    /** What the agent may bind from. */
    roots: Root[];
    /** Real paths that the agent can't write, wherever they are. */
    readOnly?: string[];
    /** The same for those of git's that gitGuards() gives. */
    guards?: string[];
    ask: Ask;
}

/** Gives what to pass on for a request, and throws a Refusal for one that the agent may not make. `json()` reads its body. */
export type Policy = (method: string, url: string, json: () => Promise<JsonObject>) => Promise<Allowed>;

/** The policy for one agent. */
export function createPolicy({ account, roots, readOnly = [], guards = [], ask }: PolicySpec): Policy {
    const dirs = roots.map((r) => r.path);
    const binds = outermost(dirs);
    const known: Dir[] = [...roots, ...roots.flatMap((r) => r.base ?? [])];
    const moved = (dir: string) => !known.some((r) => r.path === dir && r.id && r.id === idAt(dir));

    const fixed = [...readOnly, ...roots.filter((r) => !r.writable).map((r) => r.path)];

    /** Whether the agent can write at a real path: the nearest directory that says so decides, and read-only wins. */
    const canWrite = (path: string) => {
        const nearest = (list: string[]) => Math.max(-1, ...list.filter((p) => under(path, [p])).map((p) => p.length));
        return nearest(roots.filter((r) => r.writable).map((r) => r.path)) > nearest([...fixed, ...guards]);
    };

    // By inode too: while a container has the volume of a directory that was
    // deleted, one made anew at that path gets a volume of its own.
    const volumeOf = (dir: string, writable: boolean) =>
        (writable ? WRITABLE_VOLUME : BIND_VOLUME) +
        createHash('sha256')
            .update(`${dir}\0${known.find((r) => r.path === dir)?.id?.split(':')[1]}`)
            .digest('hex')
            .slice(0, 24);

    /**
     * The directories writable binds go through, each as { dir, device, volume,
     * hole, guarded }, `device` being what its volume holds. The daemon follows
     * links in that when it starts the container, so an agent that swaps
     * directories meanwhile can get at all that is in it. So none is bound with
     * a `hole`, something read-only for the agent, but for git's own (an agent
     * can write git's config, which can name other hooks), and the checkout
     * around a linked worktree, which has that same config. Those are `guarded`:
     * no container may start without Kronik, once links have been put there.
     */
    const writables = outermost(roots.filter((r) => r.writable).map((r) => r.path)).map((dir) => {
        const base = roots.find((r) => r.path === dir)?.base;
        const device = base && !fixed.some((p) => under(p, [base.path])) ? base.path : dir;
        return {
            dir,
            device,
            volume: volumeOf(device, true),
            hole: fixed.find((p) => under(p, [dir])),
            guarded: device !== dir || guards.some((g) => under(g, [device])),
        };
    });
    const bindable = writables.filter((w) => !w.hole);

    /** Of those among `mounts` that are writable binds: { mount, from, path }, with the directory of `writables` and the path on the host, neither when the agent can't bind that now. */
    const writableBinds = <M extends Mount>(mounts: M[]) =>
        mounts
            .filter((m) => m.ReadOnly !== true && m.Source?.startsWith(WRITABLE_VOLUME))
            .map((mount) => {
                const from = bindable.find((w) => w.volume === mount.Source);
                return from ? { mount, from, path: join(from.device, mount.VolumeOptions?.Subpath ?? '') } : { mount };
            });

    /**
     * What to mount inside the writable binds among `mounts`, so that git's hooks
     * stay read-only, and nothing on the way to them can be moved away: a
     * container can't move what something is mounted on. `volumes` are the
     * targets of all else it has mounted: volumes of its own, its image's or
     * another container's, and tmpfs.
     */
    function pins(mounts: Mount[], volumes: string[]): Mount[] {
        const out: Mount[] = [];
        const targets = [...mounts.map((m) => m.Target), ...volumes.map((v) => resolve(v))];
        for (const {
            mount: { Target },
            from,
            path: bound,
        } of writableBinds(mounts)) {
            if (!from) continue;
            // What is mounted there already hides what is below it.
            const others = targets.filter((t) => t !== Target && under(t, [Target]));
            for (const guard of guards.filter((g) => under(g, [bound]))) {
                for (let p = guard; p !== bound; p = dirname(p)) {
                    const target = join(Target, relative(bound, p));
                    if (under(target, others) || out.some((m) => m.Target === target)) continue;
                    out.push(bindMount({ volume: from.volume, subpath: relative(from.device, p), target, readOnly: p === guard, labels: { [PIN]: '1' } }));
                }
            }
        }
        return out;
    }

    /** Refuse to use a container whose writable binds an agent couldn't get now: it may have changed what they lead to. */
    function stillWritable({ HostConfig, Config, Mounts }: Container): void {
        const again = 'create the container again';
        const mounts: Mount[] = HostConfig.Mounts;
        const isPin = (m: Mount) => m.VolumeOptions?.Labels?.[PIN] !== undefined;
        const given = mounts.filter((m) => !isPin(m));
        for (const { from, path } of writableBinds(given)) {
            if (!from) refuse(`the container has a writable bind from a directory this agent can't write now; ${again}`);
            if (followInside(path, binds) !== path || !canWrite(path))
                refuse(`${path}, which the container binds, is gone, leads elsewhere now, or is read-only for this agent; ${again}`);
        }
        const key = (m: Mount) => JSON.stringify([m.Source, m.Target, m.ReadOnly === true, m.VolumeOptions?.Subpath]);
        const there = new Set(mounts.filter(isPin).map(key));
        const own = new Set(mounts.map((m) => m.Target));
        const volumes = [
            ...Object.keys(Config.Volumes),
            ...Object.keys(HostConfig.Tmpfs),
            ...Mounts.flatMap((m) => m.Destination || []).filter((t) => !own.has(t)),
        ];
        const wanted = pins(given, volumes);
        if (!wanted.every((m) => there.has(key(m)))) refuse(`the container would leave git's hooks writable; ${again}`);
        // The image may have got a volume just as the container was made.
        if (wanted.length !== there.size) refuse(`the container would have a repo's own files where it is to have a volume; ${again}`);
    }

    /** Whether links that an agent leaves could lead a container of these mounts to what is read-only for the agent (see `writables`). */
    const isGuarded = (mounts: Mount[]) => writableBinds(mounts).some(({ from }) => from?.guarded);
    /** Whether something read-only for the agent is right in one of its binds, so that the container needs pins(). */
    const needsPins = (mounts: Mount[]) => writableBinds(mounts).some(({ path }) => path !== undefined && guards.some((g) => under(g, [path])));

    /**
     * Refuse a container that has something mounted through a link of its own.
     * The daemon looks up where each mount goes when it makes it, in the
     * container's files, which are the agent's. With a link on the way, a pin
     * could go elsewhere than into its bind. This looks with everything mounted
     * already. A link could only be hidden there by a mount that is made before
     * the one that goes through it (the daemon goes by depth), or that goes through one itself.
     */
    async function checkTargets(prefix: string, { Id, Mounts, HostConfig, Config }: Container): Promise<void> {
        if (!needsPins(HostConfig.Mounts)) return;
        const targets = [
            ...HostConfig.Mounts.map((m) => m.Target),
            ...Mounts.map((m) => m.Destination ?? ''),
            ...Object.keys(HostConfig.Tmpfs),
            ...Object.keys(Config.Volumes),
            '/dev/shm', // Which can be another container's.
        ]
            .filter(Boolean)
            .map((t) => resolve(t));
        const system = targets.find((t) => under(t, ['/proc', '/sys']));
        if (system) refuse(`nothing can be mounted at ${system} in a container with a writable bind of a git repo`);
        const seen = new Map<string, boolean>(); // Whether each is there.
        for (const target of targets) {
            const parts = target.split('/').filter(Boolean);
            for (let n = 1; n <= parts.length; n++) {
                const at = `/${parts.slice(0, n).join('/')}`;
                if (!seen.has(at)) seen.set(at, await isThere(prefix, Id, at, target));
                if (!seen.get(at)) break; // The daemon makes the rest.
            }
        }
    }

    /** Whether `at` is in the container, on the way to `target`. Refuses a link. */
    async function isThere(prefix: string, id: string, at: string, target: string): Promise<boolean> {
        const { status, headers } = await ask('HEAD', `${prefix}/containers/${id}/archive?${new URLSearchParams({ path: at })}`);
        if (status === 404) return false;
        const stat = status === 200 ? pathStatOf(headers) : null;
        if (!stat) return refuse(`the daemon didn't say what ${at} is in the container (${status})`, 502);
        if (stat.isLink)
            refuse(
                `${at} is a link in this container, so nothing can be mounted at ${target} together with a writable bind of a git repo; mount it where the link leads`,
            );
        return true;
    }

    // One at a time for each container, by its id.
    const turns = new Map<string, Promise<unknown>>();
    async function inTurn<T>(id: string, act: () => Promise<T>): Promise<T> {
        const before = turns.get(id);
        const result = (async () => {
            await before;
            return act();
        })();
        const done = result.catch(() => {});
        turns.set(id, done);
        try {
            return await result;
        } finally {
            if (turns.get(id) === done) turns.delete(id);
        }
    }

    /** What the daemon has by this name, or null. */
    async function find<T>(path: string, check: (body: unknown) => T): Promise<T | null> {
        const answer = await ask('GET', path);
        if (answer.status === 200) return check(answer.body);
        if (answer.status === 404) return null;
        return refuse(reasonIn(answer), answer.status);
    }

    /** Make a volume, and give what the daemon says of the one there is by that name now. */
    async function makeVolume(prefix: string, volume: JsonObject): Promise<{ made: Volume; body: unknown }> {
        const answer = await ask('POST', `${prefix}/volumes/create`, { ...volume, Driver: 'local' });
        if (answer.status !== 201) refuse(reasonIn(answer), answer.status);
        return { made: asVolume(answer.body), body: answer.body };
    }

    /** The checks of ownership, for one API version. */
    function ownership(prefix: string): Own {
        const isImage = (ref: string) => new RegExp(`^${IMAGE}$`).test(ref) && !ref.split('/').some((part) => ['', '.', '..'].includes(part));
        /** The object at `path`, if `ownerOf` gives the agent. */
        const mine = async <T>(kind: string, ref: string, path: string, check: (body: unknown) => T, ownerOf: (found: T) => unknown): Promise<T> => {
            const found = (await find(prefix + path, check)) ?? refuse(`no such ${kind}: ${ref}`, 404);
            return ownerOf(found) === account ? found : refuse(`the ${kind} ${ref} isn't yours: it wasn't made by this agent`);
        };
        const named = (kind: string, given: unknown, pattern = NAME): string => {
            const ref = string(given, `the ${kind}`);
            return pattern.test(ref) ? ref : refuse(`"${ref}" isn't the name of a ${kind}`, 400);
        };
        // A volume without a name has no label of ours: the daemon makes it with
        // the container, and compose passes it on to the one that replaces it.
        const ownsVolume = async ({ Name, Labels }: Volume): Promise<boolean> => {
            if (Labels[OWNER] === account) return true;
            if (Name.startsWith(BIND_VOLUME)) return false;
            for (const { Id, Mounts } of await own.containers()) {
                if (!Mounts.some((m) => m.Type === 'volume' && m.Name === Name)) continue;
                // The list goes by a label, which an image can have too.
                if ((await find(`${prefix}/containers/${Id}/json`, containerOf))?.HostConfig.Annotations[OWNER] === account) return true;
            }
            return false;
        };
        const own: Own = {
            async container(given) {
                const ref = named('container', given);
                return mine('container', ref, `/containers/${ref}/json`, containerOf, (c) => c.HostConfig.Annotations[OWNER]);
            },
            async network(given) {
                const ref = named('network', given);
                return mine('network', ref, `/networks/${ref}`, networkOf, (n) => n.Labels[OWNER]);
            },
            async volume(given) {
                const ref = named('volume', given);
                const found = (await find(`${prefix}/volumes/${ref}`, asVolume)) ?? refuse(`no such volume: ${ref}`, 404);
                return (await ownsVolume(found)) ? found : refuse(`the volume ${ref} isn't yours: it wasn't made by this agent`);
            },
            async image(given) {
                const ref = named('image', given, new RegExp(`^${IMAGE}$`));
                return mine('image', ref, `/images/${ref}/json`, imageOf, (i) => i.Config.Labels[BUILDER]);
            },
            async exec(ref) {
                if (!/^[0-9a-f]+$/.test(ref)) refuse(`"${ref}" isn't the id of an exec`, 400);
                const found = (await find(`${prefix}/exec/${ref}/json`, execOf)) ?? refuse(`no such exec: ${ref}`, 404);
                await own.container(found.ContainerID);
                return found;
            },
            async containers() {
                const query = new URLSearchParams({ all: '1', filters: JSON.stringify({ label: [`${OWNER}=${account}`] }) });
                return (await find(`${prefix}/containers/json?${query}`, containersOf)) ?? refuse("the daemon didn't list the containers", 502);
            },
            async freeVolume(name) {
                if (!NAME.test(name)) refuse(`"${name}" can't name a volume`, 400);
                if (name.startsWith(BIND_VOLUME)) refuse(`the volume ${name} is Kronik's, for binds`);
                const there = await find(`${prefix}/volumes/${name}`, asVolume);
                if (there && !(await ownsVolume(there))) refuse(`the volume ${name} isn't yours: it wasn't made by this agent`);
            },
            async imageVolumes(given) {
                const ref = string(given, 'Image');
                if (!isImage(ref)) refuse(`"${ref}" isn't the name of an image`, 400);
                return (await find(`${prefix}/images/${ref}/json`, imageOf))?.Config.Volumes ?? {};
            },
            async newVolume({ Name, Labels }) {
                if (!isEmpty(Name)) await own.freeVolume(string(Name, 'the name'));
                const { made, body } = await makeVolume(prefix, { Name, Labels: { ...Labels, [OWNER]: account } });
                return (await ownsVolume(made)) ? body : refuse(`the volume ${Name} isn't yours: it wasn't made by this agent`);
            },
            async newTag(tag) {
                if (!isImage(tag)) refuse(`"${tag}" can't name an image`, 400);
                const there = await find(`${prefix}/images/${tag}/json`, imageOf);
                if (there && there.Config.Labels[BUILDER] !== account)
                    refuse(
                        `there is an image ${tag} already that this agent didn't build. It can be run, but not replaced; use another name (with compose, another project: -p)`,
                    );
            },
        };
        return own;
    }

    /**
     * Where to bind a path from. The daemon looks a bind's source up again each
     * time the container starts, by when the agent may have put a link in its
     * place. So nothing is bound by its path: the agent's directory becomes
     * a volume, read-only unless the bind is `writable`, and the daemon looks
     * for the rest inside that itself, refusing what leads out of it. With
     * `create`, a directory that isn't there is made, as Docker would.
     */
    async function bindVolume(
        prefix: string,
        given: string,
        make: Req['make'],
        { writable, create }: BindOptions,
    ): Promise<{ volume: string; subpath: string }> {
        const source = resolve(given);
        const gone = binds.find((d) => under(source, [d]) && moved(d));
        if (gone) refuse(`${gone} has moved since this agent started`);
        const inside = binds.filter((d) => !moved(d));
        let real = followInside(source, inside);
        const missing = !real && create ? missingIn(source, inside) : null;
        if (missing) real = join(missing.dir, ...missing.names);
        // The same for a link that leads out, or the answer would say what is there.
        if (!real && under(source, dirs)) refuse(`${given} doesn't exist, or leads out of this agent's directories`);
        if (!real)
            refuse(
                `${given} isn't in one of this agent's directories (${dirs.join(', ')}). The user can allow it, by adding it to ref_dirs (read-only) or rw_dirs (writable) in the sandbox block of Kronik's config and starting the agent again`,
            );
        if (missing && !canWrite(real)) refuse(`${given} doesn't exist, and this agent can't make it, as it can't write there`);
        if (writable && !canWrite(real))
            refuse(
                `${given} is read-only for this agent, so it can only be bound read-only (:ro, or read_only: true). The user can make a directory writable by adding it to rw_dirs in the sandbox block of Kronik's config`,
            );
        const from = writable ? writables.find((w) => under(real, [w.dir])) : undefined;
        if (from?.hole)
            refuse(
                `${real} can't be bound writable: ${from.hole}, which is in ${from.dir} as well, is read-only for this agent, and a container could get at it. Bind it :ro, or ask the user to name directories in rw_dirs that don't hold ${from.hole}`,
            );
        const root = from ? from.device : binds.find((d) => under(real, [d]));
        if (root === undefined || moved(root)) refuse(`${root ?? real} has moved since this agent started`);
        // The volume has the root's own filesystem only, so the bind would be empty there.
        const inner = mountPoints().find((m) => m !== root && under(m, [root]) && (under(m, [real]) || under(real, [m])));
        if (inner) refuse(`${given} can't be bound, as another filesystem is mounted at ${inner}`);
        const Name = volumeOf(root, writable);
        const DriverOpts = { type: 'none', o: writable ? 'bind' : 'bind,ro', device: root };
        make.push(async () => {
            if (missing) {
                try {
                    makeDirsIn(missing.dir, missing.names);
                } catch (e) {
                    refuse(`${given} doesn't exist, and can't be made (${codeOf(e) ?? messageOf(e)})`);
                }
            }
            const { made } = await makeVolume(prefix, { Name, DriverOpts, Labels: { [`${RESERVED}bind`]: root } });
            // Someone could have made another by that name.
            const same =
                made.Driver === 'local' && Object.keys(made.Options).length === 3 && Object.entries(DriverOpts).every(([k, v]) => made.Options[k] === v);
            if (!same) refuse(`the volume ${Name} isn't the one Kronik makes for ${root}; remove it`);
        });
        return { volume: Name, subpath: relative(root, real) };
    }

    /** Refuse a volume of Kronik's for a directory that isn't one of this agent's now, or has moved. */
    async function boundHere(prefix: string, name: string): Promise<void> {
        const dir = (await find(`${prefix}/volumes/${name}`, asVolume))?.Options.device;
        const from = name.startsWith(WRITABLE_VOLUME) ? bindable.map((w) => w.device) : binds;
        if (typeof dir !== 'string' || !from.includes(dir) || moved(dir))
            refuse(`the container binds from ${dir}, which isn't a directory this agent binds from now; create it again`);
    }

    return async function check(method, url, json) {
        const at = url.indexOf('?');
        const { prefix, path } = parsePath(at < 0 ? url : url.slice(0, at));
        for (const route of ROUTES) {
            const ref = route.method === method && route.pattern.exec(path);
            if (!ref) continue;
            const own = ownership(prefix);
            const found = route.kind && (await own[route.kind](ref[1]));
            // Only these two: an image goes by the tag it was asked for, which is what is removed.
            const byId = route.kind === 'container' || route.kind === 'network';
            const idOf = () => (found && 'Id' in found ? found.Id : refuse(`the ${route.kind} has no id`, 502));
            const to = byId ? route.path.replace(/\{\w+\}/, idOf()) : path;
            const query = queryFor(route.params, new URLSearchParams(at < 0 ? '' : url.slice(at + 1)));
            const make: Req['make'] = [];
            const req: Req = {
                account,
                query,
                json,
                own,
                found,
                make,
                warnings: [],
                pins,
                needsPins,
                isGuarded,
                inherited: [],
                stillWritable,
                inTurn,
                bindVolume: (source, how) => bindVolume(prefix, source, make, how),
                boundHere: (name) => boundHere(prefix, name),
                checkTargets: (c) => checkTargets(prefix, c),
                daemon: (how, what) => ask(how, prefix + what),
            };
            // endpoints() saw to it that the handler takes what the path's kind gives.
            const passed = await route.handler?.(req as Req<never>);
            const result: Allowed = { ...passed, path: prefix + to + (query.size ? `?${query}` : '') };
            if (!req.warnings.length) return result;
            const { status, body } = await ask(method, result.path, result.body);
            if (status !== 201 || !isObject(body)) return { path: result.path, answer: { status, body } };
            const said: unknown[] = Array.isArray(body.Warnings) ? body.Warnings : [];
            return { path: result.path, answer: { status, body: { ...body, Warnings: [...said, ...req.warnings] } } };
        }
        // `docker inspect` tries an image's name as a container's first, and
        // goes on when there is none.
        if (method === 'GET' && /^\/(containers\/.+\/json|(networks|volumes)\/.+)$/.test(path)) refuse(`no such object: ${path}`, 404);
        return refuse(`${method} ${path} isn't allowed`);
    };
}
