// The hosts Kronik knows, and which one something is in. Only this and the
// hosts themselves know that there is more than one kind, or which.

import type { Config } from './config.js';
import type { Host, Opener, Seat } from './host.js';
import { HostUnreachableError } from './host.js';
import { herdrHost } from './herdr/host.js';
import { messageOf } from './json.js';

let known: readonly Host[] | null = null;

/** In order: of hosts that are nested, the first is the one that counts. */
export const hosts = (): readonly Host[] => known ?? [herdrHost];

/** Have only these hosts, for a test, or with null those there are. */
export function useHosts(only: readonly Host[] | null): void {
    known = only;
}

/** The host of a record from before records named one: there was only Herdr. */
const FIRST = 'herdr';

/** The name of a record's host. */
export const hostNameOf = (record: { host?: unknown }): string => (typeof record.host === 'string' ? record.host : FIRST);

/** The host this process runs in, or null. */
export const ownHost = (): Host | null => hosts().find((h) => h.here()) ?? null;

/** The same, or an error that says there is none. */
export function requireHost(): Host {
    const host = ownHost();
    if (!host) {
        const kinds = hosts().map((h) => h.title);
        throw new Error(`not in a ${kinds.join(' or ')} pane`);
    }
    return host;
}

/** The host with that name. One this Kronik doesn't know, of a later version say, can't be reached. */
export function hostNamed(name: string): Host {
    const host = hosts().find((h) => h.name === name);
    if (!host) throw new HostUnreachableError(`this Kronik doesn't know the host "${name}"`);
    return host;
}

/** The host with that name, or null when this Kronik doesn't know it. */
export const knownHost = (name: string): Host | null => hosts().find((h) => h.name === name) ?? null;

/** What the hosts say of their seats now. Ask for it again to see a change. */
export interface Survey {
    /** By key. */
    readonly seats: ReadonlyMap<string, Seat>;
    /** Which of the config's workspaces the seats are in, by key. Without those of a host that can't be reached, which `unreachable` tells from then on. */
    workspaces(config: Config): ReadonlyMap<string, string>;
    /** Why a host's seats aren't known, or null when they are. */
    unreachable(host: string): Error | null;
    /** Whether a seat that isn't among them has gone. False too when its host can't be reached. */
    complete(host: string): boolean;
}

/** Ask each host for its seats. One that can't be reached costs only its own. */
export function survey(): Survey {
    const seats = new Map<string, Seat>();
    const complete = new Set<string>();
    const errors = new Map<string, Error>();
    for (const host of hosts()) {
        try {
            const found = host.seats();
            for (const seat of found.seats) seats.set(seat.key, seat);
            if (found.complete) complete.add(host.name);
        } catch (e) {
            errors.set(host.name, e instanceof Error ? e : new Error(messageOf(e)));
        }
    }
    return {
        seats,
        workspaces(config) {
            const found = new Map<string, string>();
            for (const host of hosts()) {
                const own = [...seats.values()].filter((s) => s.host === host.name);
                if (!own.length || errors.has(host.name)) continue;
                try {
                    for (const [key, workspace] of host.workspacesOf(config, own)) found.set(key, workspace);
                } catch (e) {
                    errors.set(host.name, e instanceof Error ? e : new Error(messageOf(e)));
                    complete.delete(host.name);
                }
            }
            return found;
        },
        complete: (host) => complete.has(host),
        unreachable: (host) => (knownHost(host) ? (errors.get(host) ?? null) : new HostUnreachableError(`this Kronik doesn't know the host "${host}"`)),
    };
}

/** What opens a new terminal, in the first host that can, or null. */
export function opener(): Opener | null {
    for (const host of hosts()) {
        const found = host.opener();
        if (found) return found;
    }
    return null;
}
