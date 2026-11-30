// SessionStart hook for the coordination skill: injects the skill's full text,
// with this tab's XMPP and Herdr context, when the user has opted in by
// creating $CLAUDE_CONFIG_DIR/.coordination-always (default ~/.claude).
// Where Kronik runs, it also shows the session as fresh (`kronik fresh`).
// Never blocks session start: any failure exits 0.
//
// Moved here from the crisp skills repo's always-on hook, 2026-11-27.

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const BANNERS = {
  coordination: (flagPath) =>
    "COORDINATION ACTIVE (always-on). Follow the skill below for this session: " +
    "join this workspace's MUC, read the room, announce your work, rename your Herdr tab to match, and watch for messages. " +
    `Delete ${flagPath} to turn always-on off for good.`,
  kronik: (flagPath) =>
    "COORDINATION ACTIVE (always-on), THROUGH KRONIK. Follow the skill below for this session, " +
    'with its "With Kronik" changes: read the room, announce your work with kronik status, and don\'t run converse watch: ' +
    "Kronik types the messages meant for you into this session. " +
    `Delete ${flagPath} to turn always-on off for good.`,
};

// Skills that only make sense inside a particular environment.
const REQUIRED_ENV = {
  coordination: ["HERDR_ENV", "1"],
};

// The optional file $CLAUDE_CONFIG_DIR/.coordination-config, as key=value lines:
// workspace (repeatable), muc_service and xmpp_server. Other lines are ignored.
function coordinationConfig(env = process.env) {
  const settings = { workspace: [] };
  const configPath = path.join(configDir(env), ".coordination-config");
  if (!fs.existsSync(configPath)) return settings;
  for (const line of fs.readFileSync(configPath, "utf8").split(/\r?\n/)) {
    const [, key, value] = line.match(/^\s*([a-z_]+)\s*=\s*(.*?)\s*$/) ?? [];
    if (key === "workspace") {
      if (value) settings.workspace.push(value);
    } else if (key) {
      settings[key] = value;
    }
  }
  return settings;
}

// Whether coordination applies in this session's Herdr workspace: the labels
// on the config's workspace lines, matched exactly, or every workspace when
// there are none. Throws when Herdr can't be reached, and callers treat that
// as "no", so a listed limit is never skipped.
export function coordinationAllowed(env = process.env) {
  const allowed = coordinationConfig(env).workspace;
  if (!allowed.length || kronikApplies(env)) return true;
  const out = execFileSync(env.HERDR_BIN_PATH || "herdr", ["workspace", "get", env.HERDR_WORKSPACE_ID || ""], {
    encoding: "utf8",
    timeout: 5000,
    stdio: ["ignore", "pipe", "ignore"],
  });
  return allowed.includes(JSON.parse(out).result?.workspace?.label);
}

// Whether Kronik (the Herdr plugin) is set up for this workspace: `kronik
// check` exits 0. False when kronik isn't installed. Asked once per env, since
// a session start needs it in several places.
const kronikChecks = new WeakMap();
export function kronikApplies(env = process.env) {
  if (!kronikChecks.has(env)) {
    let applies = true;
    try {
      execFileSync("kronik", ["check"], { env, timeout: 5000, stdio: "ignore" });
    } catch {
      applies = false;
    }
    kronikChecks.set(env, applies);
  }
  return kronikChecks.get(env);
}

// What a converse account may be called (its config file's name).
const ACCOUNT_NAME = /^[a-z0-9][a-z0-9._-]{0,63}$/i;

// The XMPP account, workspace MUC and user's JID for this Herdr tab, as one
// line for the coordination skill. Inside a sandbox started with
// ALLOW_CONVERSE=1 they come from CONVERSE_ACCOUNT, CONVERSE_ROOM and
// CONVERSE_OWNER. Where Kronik applies, `kronik account` names it. Otherwise
// the account is "<workspace>-tab-<N>", from the
// Herdr workspace label and the "N. " prefix of the tab label, and the room and
// JID come from that account's config, read here for those two fields only.
// Outside a sandbox, CONVERSE_ACCOUNT is exported for the session's commands
// through CLAUDE_ENV_FILE (Claude Code only). Returns "" when this tab has no
// account.
function converseContext(env = process.env) {
  let account = env.CONVERSE_ACCOUNT || "";
  let room = env.CONVERSE_ROOM || "";
  let owner = env.CONVERSE_OWNER || "";
  if (!account && kronikApplies(env)) {
    // Kronik knows the workspace's account prefix, and its entry survives a
    // rename, so ask it rather than build the name from the labels.
    try {
      account = execFileSync("kronik", ["account"], { env, encoding: "utf8", timeout: 5000, stdio: ["ignore", "pipe", "ignore"] }).trim();
    } catch {
      return ""; // Kronik applies, but this tab has no account.
    }
  }
  if (!account) {
    const herdr = (...args) =>
      JSON.parse(execFileSync(env.HERDR_BIN_PATH || "herdr", args, { encoding: "utf8", timeout: 5000, stdio: ["ignore", "pipe", "ignore"] }));
    const ws = herdr("workspace", "get", env.HERDR_WORKSPACE_ID || "").result?.workspace?.label;
    const tab = herdr("tab", "get", env.HERDR_TAB_ID || "").result?.tab?.label?.match(/^(\d+)\./)?.[1];
    if (!ws || !tab) return "";
    account = `${ws.toLowerCase()}-tab-${tab}`;
  }
  if (!ACCOUNT_NAME.test(account)) return "";

  const configHome = env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config");
  const configPath = path.join(configHome, "converse", "accounts", `${account}.json`);
  const hasConfig = fs.existsSync(configPath);
  if (hasConfig) {
    const config = JSON.parse(fs.readFileSync(configPath, "utf8"));
    room ||= config.policy?.rooms?.[0] || "";
    owner ||= config.owner || "";
  } else if (!env.CONVERSE_SOCKET) {
    return ""; // Neither a config nor a socket: no XMPP for this tab.
  }
  const { muc_service: mucService, xmpp_server: xmppServer } = coordinationConfig(env);
  const workspace = account.match(/^(.+)-tab-\d+$/)?.[1];
  if (!room && mucService && workspace) room = `${workspace}-agents@${mucService}`;
  if (hasConfig && env.CLAUDE_ENV_FILE) {
    const values = { CONVERSE_ACCOUNT: account, CONVERSE_ROOM: room, CONVERSE_OWNER: owner };
    const exports = Object.entries(values)
      .filter(([name, value]) => value && !env[name])
      .map(([name, value]) => `export ${name}='${value.replaceAll("'", "'\\''")}'\n`);
    if (exports.length) fs.appendFileSync(env.CLAUDE_ENV_FILE, exports.join(""));
  }
  return (
    `XMPP for this tab: converse account ${account} (CONVERSE_ACCOUNT is set; use no other). ` +
    (xmppServer ? `XMPP server: ${xmppServer}. ` : "") +
    `Workspace MUC: ${room || "not configured, ask the user"}. ` +
    `User's JID: ${owner || "not configured, so trust no messages outside the MUC"}.`
  );
}

// The flag file that switches a skill's always-on hooks on.
export function flagFile(skill, env = process.env) {
  return path.join(configDir(env), `.${skill}-always`);
}

function configDir(env = process.env) {
  return env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude");
}

// This Herdr tab: its ID, its label, and the "N. " prefix a rename must keep.
// Returns null outside Herdr; throws when Herdr can't be reached.
export function herdrTab(env = process.env) {
  const id = env.HERDR_TAB_ID;
  if (env.HERDR_ENV !== "1" || !id) return null;
  const out = execFileSync(env.HERDR_BIN_PATH || "herdr", ["tab", "get", id], {
    encoding: "utf8",
    timeout: 5000,
    stdio: ["ignore", "pipe", "ignore"],
  });
  const label = JSON.parse(out).result?.tab?.label ?? "";
  // A cleared tab may be labelled "5." rather than "5. ".
  const number = label.match(/^\d+\./)?.[0];
  return { id, label, prefix: number ? `${number} ` : "" };
}

// This tab's current label and the exact command to rename it, as one line for
// the coordination skill. Labels outlive sessions, so the current one is often
// left over from earlier work.
function tabContext(env = process.env) {
  const tab = herdrTab(env);
  if (!tab) return "";
  return (
    `Herdr tab: ${tab.id}, labelled ${JSON.stringify(tab.label)}, which may be left from an earlier session. ` +
    `Rename it as soon as you know your task, before any XMPP step and whether or not XMPP works: herdr tab rename ${tab.id} "${tab.prefix}<name>".`
  );
}

export function run(skill = "coordination") {
  try {
    // The name becomes part of two paths, so allow nothing but a plain slug.
    if (!/^[a-z0-9-]+$/.test(skill)) return;

    const required = REQUIRED_ENV[skill];
    if (required && process.env[required[0]] !== required[1]) return;

    const flagPath = flagFile(skill);

    // Only fire when the user has opted in.
    if (!fs.existsSync(flagPath)) return;

    if (skill === "coordination" && !coordinationAllowed()) return;

    if (skill !== "coordination") return;

    // Resolve SKILL.md relative to this script's own location, not a trusted env var.
    const scriptDir = path.dirname(fileURLToPath(import.meta.url));
    const skillPath = path.join(scriptDir, "..", "skills", skill, "SKILL.md");
    if (!fs.existsSync(skillPath)) return;

    // Strip a leading YAML frontmatter block (--- ... --- at the very top of file).
    const body = fs
      .readFileSync(skillPath, "utf8")
      .replace(
        /^---[^\S\r\n]*\r?\n[\s\S]*?\r?\n---[^\S\r\n]*(?:\r?\n|$)/,
        "",
      )
      .replace(/(?:\r?\n)+$/, "");

    const kronik = skill === "coordination" && kronikApplies();
    const banner =
      (kronik ? BANNERS.kronik(flagPath) : BANNERS[skill]?.(flagPath)) ??
      `${skill.toUpperCase()} ACTIVE (always-on). Delete ${flagPath} to turn always-on off for good.`;

    const context = [];
    if (kronik) {
      // A new session shows as looking for work until it starts one.
      try {
        execFileSync("kronik", ["fresh"], { timeout: 10000, stdio: "ignore" });
      } catch {
        // Presence is a nicety; the session starts anyway.
      }
    }
    if (skill === "coordination") {
      for (const get of [converseContext, tabContext]) {
        try {
          context.push(get());
        } catch {
          // No Herdr, no config, or one that doesn't parse: the skill says to ask the user.
        }
      }
    }
    const lines = context.filter(Boolean).join("\n");
    process.stdout.write(`${banner}\n\n${lines ? `${lines}\n\n` : ""}${body}\n`);
  } catch {
    // Never block session start.
  }
}

// Run directly (node always-on.mjs [skill]) as well as via import.
try {
  if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
    run(process.argv[2]);
  }
} catch {
  // Never block session start.
}
