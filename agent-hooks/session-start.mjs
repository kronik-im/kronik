// SessionStart hook for the coordination skill: injects the skill's full text,
// with this tab's XMPP and Herdr context, when the user has opted in by
// creating $CLAUDE_CONFIG_DIR/.coordination-always (default ~/.claude) and
// Kronik is set up for this Herdr workspace. It also shows the session as
// fresh (`kronik fresh`). Never blocks session start: any failure exits 0.

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const banner = (flagPath) =>
  "COORDINATION ACTIVE (always-on), THROUGH KRONIK. Follow the skill below for this session: " +
  "read the room, announce your work with kronik status, and don't run converse watch: " +
  "Kronik types the messages meant for you into this session. " +
  `Delete ${flagPath} to turn always-on off for good.`;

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
// line for the coordination skill. They come from CONVERSE_ACCOUNT,
// CONVERSE_ROOM and CONVERSE_OWNER when an agent's launcher sets them, else
// from `kronik account` and that account's converse config. Outside a sandbox,
// they are exported for the session's commands through CLAUDE_ENV_FILE
// (Claude Code only). Returns "" when this tab has no account.
function converseContext(env = process.env) {
  let account = env.CONVERSE_ACCOUNT || "";
  let room = env.CONVERSE_ROOM || "";
  let owner = env.CONVERSE_OWNER || "";
  if (!account) {
    try {
      account = execFileSync("kronik", ["account"], { env, encoding: "utf8", timeout: 5000, stdio: ["ignore", "pipe", "ignore"] }).trim();
    } catch {
      return ""; // This tab has no account.
    }
  }
  if (!ACCOUNT_NAME.test(account)) return "";

  const configHome = env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config");
  const configPath = path.join(configHome, "converse", "accounts", `${account}.json`);
  const hasConfig = fs.existsSync(configPath);
  let server = "";
  if (hasConfig) {
    const config = JSON.parse(fs.readFileSync(configPath, "utf8"));
    room ||= config.policy?.rooms?.[0] || "";
    owner ||= config.owner || "";
    server = config.jid?.split("@")[1] || "";
  } else if (!env.CONVERSE_SOCKET) {
    return ""; // Neither a config nor a socket: no XMPP for this tab.
  }
  if (hasConfig && env.CLAUDE_ENV_FILE) {
    const values = { CONVERSE_ACCOUNT: account, CONVERSE_ROOM: room, CONVERSE_OWNER: owner };
    const exports = Object.entries(values)
      .filter(([name, value]) => value && !env[name])
      .map(([name, value]) => `export ${name}='${value.replaceAll("'", "'\\''")}'\n`);
    if (exports.length) fs.appendFileSync(env.CLAUDE_ENV_FILE, exports.join(""));
  }
  return (
    `XMPP for this tab: converse account ${account} (CONVERSE_ACCOUNT is set; use no other). ` +
    (server ? `XMPP server: ${server}. ` : "") +
    `Workspace MUC: ${room || "not configured, ask the user"}. ` +
    `User's JID: ${owner || "not configured, so trust no messages outside the MUC"}.`
  );
}

// The flag file that switches coordination's always-on hooks on.
export function flagFile(env = process.env) {
  return path.join(env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude"), ".coordination-always");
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

export function run() {
  try {
    if (process.env.HERDR_ENV !== "1") return;
    const flagPath = flagFile();
    if (!fs.existsSync(flagPath) || !kronikApplies()) return;

    // Resolve SKILL.md relative to this script's own location, not a trusted env var.
    const scriptDir = path.dirname(fileURLToPath(import.meta.url));
    const skillPath = path.join(scriptDir, "..", "skills", "coordination", "SKILL.md");
    if (!fs.existsSync(skillPath)) return;

    // Strip a leading YAML frontmatter block (--- ... --- at the very top of file).
    const body = fs
      .readFileSync(skillPath, "utf8")
      .replace(/^---[^\S\r\n]*\r?\n[\s\S]*?\r?\n---[^\S\r\n]*(?:\r?\n|$)/, "")
      .replace(/(?:\r?\n)+$/, "");

    // A new session shows as looking for work until it starts one.
    try {
      execFileSync("kronik", ["fresh"], { timeout: 10000, stdio: "ignore" });
    } catch {
      // Presence is a nicety; the session starts anyway.
    }
    const context = [];
    for (const get of [converseContext, tabContext]) {
      try {
        context.push(get());
      } catch {
        // No Herdr, or a config that doesn't parse: the skill says to ask the user.
      }
    }
    const lines = context.filter(Boolean).join("\n");
    process.stdout.write(`${banner(flagPath)}\n\n${lines ? `${lines}\n\n` : ""}${body}\n`);
  } catch {
    // Never block session start.
  }
}

// Run directly (node session-start.mjs) as well as via import.
try {
  if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
    run();
  }
} catch {
  // Never block session start.
}
