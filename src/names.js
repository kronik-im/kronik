// The names agents go by. A name belongs to an XMPP account for good: it is in
// the account's own name, and is the `nick` in its converse config, which
// converse uses in rooms. Kronik gives no two accounts the same one, in any
// workspace, so that a name alone says who is meant.
//
// The names are in the tab bar, room addresses, worktree names and paths, and
// a message that has one as a word reaches that agent. So none is a word that
// turns up in chat or tickets, or a tool we'd discuss, and no two are alike.
// "names" in Kronik's config replaces the list.

import * as converse from './converse.js';
import { accountPrefixes, loadConfig } from './config.js';
import { isAgentName, nameInAccount } from './naming.js';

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
`.trim().split(/\s+/);

/** The names to give out: the config's, or Kronik's own. Throws on one that can't be used. */
export function nameList(config) {
    const names = config.names ?? NAMES;
    if (!Array.isArray(names)) throw new Error('"names" in the config must be a list of names');
    const bad = names.filter((n) => !isAgentName(n));
    if (bad.length) throw new Error(`"names" in the config has ${bad.map((n) => JSON.stringify(n)).join(', ')}; a name is 3 to 8 letters, a to z`);
    const twice = names.filter((n, i) => names.indexOf(n) !== i);
    if (twice.length) throw new Error(`"names" in the config has ${[...new Set(twice)].join(', ')} more than once`);
    return names;
}

/**
 * The names in use, and those left to give out: { agents, free }. `agents` has
 * the agents' accounts in every configured workspace: [{ account, name, was, shared }].
 * One from before accounts had the agent's name may have none yet, or share
 * one: `was` is its config's nick then, and `name` the one picked for it.
 * `shared` is true for one named after its agent when another account has that
 * name too. No name is free that would give a new account the name, or the
 * JID, of another: it could log in to that with the password in the keyring.
 */
export function planNames(config, accounts, nickOf) {
    const prefixes = [...new Set(accountPrefixes(config))];
    const agents = prefixes.flatMap((p) => converse.agentAccounts(p, accounts).map((account) => ({ account, name: nameInAccount(p, account) })));
    const taken = new Set(agents.map((a) => a.name).filter(Boolean));
    const others = new Set();
    const inJids = new Set();
    for (const { name, jid } of accounts) {
        for (const p of prefixes) {
            taken.add(nameInAccount(p, name));
            inJids.add(nameInAccount(p, jid?.trim().toLowerCase().split('@')[0]));
        }
        if (!agents.some((a) => a.account === name)) others.add(nickOf(name)?.toLowerCase());
    }
    for (const a of agents) if (a.name && (others.has(a.name) || agents.some((b) => b !== a && b.name === a.name))) a.shared = true;
    for (const nick of others) taken.add(nick);
    for (const a of agents) {
        if (a.name) continue;
        const nick = nickOf(a.account);
        if (!isAgentName(nick) || taken.has(nick)) a.was = nick ?? null;
        else taken.add((a.name = nick));
    }
    const free = nameList(config).filter((n) => !taken.has(n) && !inJids.has(n));
    for (const a of agents) a.name ??= takeName(free);
    return { agents, free };
}

/** The next of the names left, which is then no longer. */
export function takeName(free) {
    if (!free.length) throw new Error('there are more agent accounts than names: add some to "names" in the config');
    return free.shift();
}

/** {@link planNames}'s agents, from the converse configs. */
export function agentNames({ config = loadConfig() } = {}) {
    const accounts = converse.listAccounts();
    return planNames(config, accounts, (a) => converse.accountConfig(a, accounts).nick).agents;
}
