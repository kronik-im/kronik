// The names agents go by. A name belongs to an XMPP account for good: it is
// the `nick` in the account's converse config, which converse uses in rooms
// too, so there is no second list to keep in step. No two accounts have the
// same one, in any workspace, so that a name alone says who is meant.
//
// The names are in the tab bar, room addresses, worktree names and paths, and
// a message that has one as a word reaches that agent. So none is a word that
// turns up in chat or tickets, or a tool we'd discuss, and no two are alike.
// "names" in Kronik's config replaces the list.

import { readFileSync, realpathSync } from 'node:fs';
import * as converse from './converse.js';
import { loadConfig, writeJson } from './config.js';
import { accountsOf, isAgentName } from './naming.js';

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
 * The agents' accounts in every configured workspace, with their names:
 * [{ account, name, was }]. `was` is the config's nick, when the account has
 * no name yet or shares one; `name` is then the one picked for it.
 */
export function planNames(config, accounts, nickOf) {
    const prefixes = new Set(Object.entries(config.workspaces).map(([key, ws]) => ws?.account_prefix ?? key.toLowerCase()));
    const all = accounts.map((a) => a.name);
    const agents = [...prefixes].flatMap((p) => accountsOf(p, all));
    // Every account's nick is taken, the user's own included.
    const nicks = new Map(all.map((a) => [a, nickOf(a)]));
    const taken = new Set(all.filter((a) => !agents.includes(a)).map((a) => nicks.get(a)?.toLowerCase()));
    const plan = agents.map((account) => {
        const nick = nicks.get(account);
        if (!isAgentName(nick) || taken.has(nick)) return { account, name: null, was: nick ?? null };
        taken.add(nick);
        return { account, name: nick };
    });
    const free = nameList(config).filter((n) => !taken.has(n));
    for (const p of plan) {
        if (p.name) continue;
        if (!free.length) throw new Error('there are more agent accounts than names: add some to "names" in the config');
        p.name = free.shift();
    }
    return plan;
}

/**
 * The plan of {@link planNames}, from the converse configs. With `assign`, the
 * new names are written there, and those accounts' daemons stopped, since
 * they read their nick when they start; `problems` says which wouldn't stop.
 */
export function agentNames({ assign = false, config = loadConfig() } = {}) {
    const accounts = converse.listAccounts();
    const plan = planNames(config, accounts, (a) => converse.accountConfig(a, accounts).nick);
    const problems = [];
    for (const { account, name } of assign ? plan.filter((p) => 'was' in p) : []) {
        const file = realpathSync(accounts.find((a) => a.name === account).config);
        writeJson(file, { ...JSON.parse(readFileSync(file, 'utf8')), nick: name });
        try {
            converse.stopDaemon(account);
        } catch (e) {
            problems.push(`couldn't stop the daemon of ${account}, so it keeps its old name in the room until it restarts: ${e.message}`);
        }
    }
    return { plan, problems };
}
