// The names agents go by. A name belongs to an XMPP account for good: it is the
// `nick` in its converse config, which converse uses in rooms, and Kronik names
// the accounts it makes after it. It gives no two accounts the same one, in any
// workspace, so that a name alone says who is meant.
//
// The names are in the tab bar, room addresses, worktree names and paths, and
// a message that has one as a word reaches that agent. So none is a word that
// turns up in chat or tickets, or a tool we'd discuss, and no two are alike.
// "names" in Kronik's config replaces the list.

import * as converse from './converse.js';
import { loadConfig, noRoom, workspacesOf, type Config } from './config.js';
import { isAgentName } from './naming.js';

const NAMES = `
bender gizmo einstein marvin gort kitt rosie daneel artoo zoidberg
ripley deckard spock yoda chewie mcfly gollum groot dobby leeloo
morpheus uhura picard worf mulder scully grogu lando jabba padme
scooby velma snoopy garfield totoro pikachu homer krusty milhouse smithers
popeye gumby dumbo bambi simba pumbaa mowgli baloo ponyo tweety
obelix tintin gargamel hobbes snorlax psyduck eevee mewtwo togepi yoshi
kermit gonzo fozzie elmo shrek rambo kirby zelda
zaphod bilbo gandalf frodo gimli legolas aragorn boromir pippin sauron
gulliver moriarty matilda eeyore tigger piglet grinch hermione hagrid snape
ishmael quixote aslan
turing curie hopper kepler galileo euler gauss fermi bohr faraday
feynman hawking sagan hubble planck euclid hypatia noether mendel lovelace
zorp bleep snork wibble
`
    .trim()
    .split(/\s+/);

/** An agent's account in a configured workspace. */
export interface NamedAccount {
    workspace: string;
    room: string | null;
    account: string;
    jid: string | null | undefined;
    name: string;
    /** Whether another account has that name too. */
    shared: boolean;
}

/** The names to give out: the config's, or Kronik's own. Throws on one that can't be used. */
export function nameList(config: Pick<Config, 'names'>): string[] {
    const names: unknown = config.names ?? NAMES;
    if (!Array.isArray(names)) throw new Error('"names" in the config must be a list of names');
    const bad = names.filter((n: unknown) => !isAgentName(n));
    if (bad.length) throw new Error(`"names" in the config has ${bad.map((n) => JSON.stringify(n)).join(', ')}; a name is 3 to 8 letters, a to z`);
    const twice = names.filter((n, i) => names.indexOf(n) !== i);
    if (twice.length) throw new Error(`"names" in the config has ${[...new Set(twice)].join(', ')} more than once`);
    return names.filter(isAgentName);
}

/**
 * The names in use, and those left to give out: { agents, free }. `agents` has
 * the agents' accounts in every configured workspace. No name is free that
 * would give a new account the name, or the JID, of another: it could log in to
 * that with the password in the keyring.
 */
export function planNames(
    config: Config,
    accounts: readonly converse.Account[],
    nickOf: (account: string) => string | null | undefined,
): { agents: NamedAccount[]; free: string[] } {
    const localpart = (jid?: string | null) => jid?.trim().toLowerCase().split('@')[0];
    const nicks = new Map(accounts.map(({ name }) => [name, nickOf(name)?.toLowerCase()]));
    const agents = workspacesOf(config).flatMap((ws) =>
        converse.agentAccounts(ws, accounts).map((account) => {
            const name = nicks.get(account)!; // An agent's account has one: see accountRole.
            const shared = accounts.some((b) => b.name !== account && nicks.get(b.name) === name);
            return { workspace: ws.label, room: ws.room, account, jid: accounts.find((a) => a.name === account)?.jid, name, shared };
        }),
    );
    const taken = new Set(accounts.flatMap((a) => [a.name.toLowerCase(), localpart(a.jid), nicks.get(a.name)]));
    return { agents, free: nameList(config).filter((n) => !taken.has(n)) };
}

/** The next of the names left, which is then no longer. */
export function takeName(free: string[]): string {
    const name = free.shift();
    if (name === undefined) throw new Error('there are more agent accounts than names: add some to "names" in the config');
    return name;
}

/** What `kronik names` prints: each workspace with its room, and under it its agents, by name. */
export function nameLines({ config = loadConfig() }: { config?: Config } = {}): string[] {
    const accounts = converse.listAccounts();
    const { agents } = planNames(config, accounts, (a) => converse.accountConfig(a, accounts)?.nick);
    const blocks = workspacesOf(config).map(({ label, room }) => {
        if (!room) return [noRoom(label)];
        const own = agents.filter((a) => a.workspace === label).sort((a, b) => (a.name < b.name ? -1 : 1));
        const lines = own.map(({ account, jid, name, shared }) => {
            const notes = [account !== name && `the converse account ${account}`, shared && 'another account has that name too'].filter(Boolean);
            return `  ${name.padEnd(8)}  ${jid}${notes.length ? `  (${notes.join('; ')})` : ''}`;
        });
        return [`${label}  ${room}`, ...(lines.length ? lines : ['  no agents'])];
    });
    return blocks.flatMap((b, i) => (i ? ['', ...b] : b));
}
