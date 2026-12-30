// What the Docker daemon answers, as far as the policy goes by it. It is
// checked here, once: a field of another type than the policy takes it for
// could make a check pass that shouldn't.
//
// Go gives null for an empty list or object, or leaves it out. Here those are
// empty, so that only what may really be missing is optional.

import type { IncomingHttpHeaders } from 'node:http';
import { isObject, type JsonObject } from '../json.js';
import { refuse } from './refusal.js';

export interface DaemonAnswer {
    status: number;
    /** Null when it isn't JSON. */
    body: unknown;
    headers: IncomingHttpHeaders;
}

/** Asks the daemon. `body` is sent as JSON. */
export type Ask = (method: string, path: string, body?: unknown) => Promise<DaemonAnswer>;

/** Gives what was checked, and only that. */
type Check<T> = (x: unknown, what: string) => T;
type Shape = Record<string, Check<unknown>>;
type Checked<S extends Shape> = { [K in keyof S]: ReturnType<S[K]> };

const wrong = (what: string, type: string): never => refuse(`the daemon's answer can't be used: ${what} isn't ${type}`, 502);

const string: Check<string> = (x, what) => (typeof x === 'string' ? x : wrong(what, 'a string'));
const boolean: Check<boolean> = (x, what) => (typeof x === 'boolean' ? x : wrong(what, 'true or false'));
const map: Check<JsonObject> = (x, what) => (isObject(x) ? x : (x ?? null) === null ? {} : wrong(what, 'an object'));
const optional =
    <T>(check: Check<T>): Check<T | undefined> =>
    (x, what) =>
        x === undefined || x === null ? undefined : check(x, what);
const list =
    <T>(check: Check<T>): Check<T[]> =>
    (x, what) =>
        Array.isArray(x) ? x.map((v, i) => check(v, `${what}[${i}]`)) : (x ?? null) === null ? [] : wrong(what, 'a list');
const object =
    <S extends Shape>(shape: S): Check<Checked<S>> =>
    (x, what) => {
        const from = map(x, what);
        return Object.fromEntries(Object.entries(shape).map(([k, check]) => [k, check(from[k], `${what}.${k}`)])) as Checked<S>;
    };

const container = object({
    Id: string,
    State: object({ Running: optional(boolean) }),
    Config: object({ Volumes: map }),
    HostConfig: object({
        Annotations: map,
        AutoRemove: optional(boolean),
        CapDrop: list(string),
        // As they were asked for; the container's own Mounts are what came of them.
        Mounts: list(
            object({
                Source: optional(string),
                Target: string,
                ReadOnly: optional(boolean),
                VolumeOptions: object({ Subpath: optional(string), Labels: map }),
            }),
        ),
        NetworkMode: optional(string),
        PidMode: optional(string),
        RestartPolicy: object({ Name: optional(string) }),
        Tmpfs: map,
    }),
    Mounts: list(object({ Name: optional(string), Destination: optional(string) })),
    NetworkSettings: object({ Networks: map }),
});
const listed = list(
    object({
        Id: string,
        Names: list(string),
        State: optional(string),
        HostConfig: object({ NetworkMode: optional(string) }),
        Mounts: list(object({ Type: optional(string), Name: optional(string) })),
        NetworkSettings: object({ Networks: map }),
    }),
);
const network = object({ Id: string, Name: string, Labels: map });
const volume = object({ Name: string, Driver: optional(string), Labels: map, Options: map });
const image = object({ Config: object({ Labels: map, Volumes: map }) });
const exec = object({ ContainerID: string });

export type Container = ReturnType<typeof container>;
export type ListedContainer = ReturnType<typeof listed>[number];
export type Network = ReturnType<typeof network>;
export type Volume = ReturnType<typeof volume>;
export type Image = ReturnType<typeof image>;
export type Exec = ReturnType<typeof exec>;

export const containerOf = (body: unknown): Container => container(body, 'the container');
/** Unlike the others, a list has to be there: without one, nothing would seem to be in use. */
export const containersOf = (body: unknown): ListedContainer[] =>
    Array.isArray(body) ? listed(body, 'the containers') : refuse("the daemon didn't list the containers", 502);
export const networkOf = (body: unknown): Network => network(body, 'the network');
export const volumeOf = (body: unknown): Volume => volume(body, 'the volume');
export const imageOf = (body: unknown): Image => image(body, 'the image');
export const execOf = (body: unknown): Exec => exec(body, 'the exec');

/** What the headers for a path in a container say of it, or null when they don't. */
export function pathStatOf(headers: IncomingHttpHeaders): { isLink: boolean } | null {
    try {
        const stat: unknown = JSON.parse(Buffer.from(String(headers['x-docker-container-path-stat']), 'base64').toString('utf8'));
        if (!isObject(stat) || typeof stat.mode !== 'number' || !Number.isInteger(stat.mode)) return null;
        // Go's os.ModeSymlink.
        return { isLink: Boolean(stat.linkTarget) || Math.floor(stat.mode / 2 ** 27) % 2 === 1 };
    } catch {
        return null;
    }
}

/** Why the daemon didn't do something, in its own words if it gave any. */
export const reasonIn = ({ status, body }: Pick<DaemonAnswer, 'status' | 'body'>): string =>
    isObject(body) && typeof body.message === 'string' ? body.message : `the daemon answered ${status}`;
