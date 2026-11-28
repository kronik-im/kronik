// SessionEnd hook for the coordination skill: stops the `converse watch`
// loops this Claude Code session started. `/clear` ends the session but keeps
// the same claude process, so background commands outlive it. A watcher left
// running races the next session's watcher for the same inbox, and each
// `/clear` would add another one.
//
// Only processes under this hook's own claude process are touched, so other
// tabs' watchers are safe. Uses `ps`, so it does nothing on Windows. Never
// blocks: any failure exits 0 with no output.

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

// Every process as { pid, ppid, args }.
function processTable() {
  const out = execFileSync("ps", ["-A", "-o", "pid=,ppid=,args="], {
    encoding: "utf8",
    timeout: 5000,
    stdio: ["ignore", "pipe", "ignore"],
  });
  return out
    .split("\n")
    .map((line) => line.match(/^\s*(\d+)\s+(\d+)\s+(.*)$/))
    .filter(Boolean)
    .map(([, pid, ppid, args]) => ({ pid: Number(pid), ppid: Number(ppid), args }));
}

// Whether a command line is the claude CLI itself.
function isClaude(args) {
  const [first = "", second = ""] = args.split(/\s+/);
  const name = (word) => path.basename(word);
  if (name(first) === "claude") return true;
  // Installed through npm, it can show up as `node .../@anthropic-ai/claude-code/cli.js`.
  return /^node(\.exe)?$/.test(name(first)) && second.includes("claude-code");
}

// The watcher processes to stop: those under the nearest claude ancestor of
// `self` whose command line runs `converse watch`. That covers the restart
// loop's shell as well as the watch itself. Parents come before their
// children. Returns [] when `self` has no claude ancestor.
export function watchersToStop(table, self) {
  const byPid = new Map(table.map((proc) => [proc.pid, proc]));
  let claude = byPid.get(self)?.ppid;
  const seen = new Set();
  while (claude > 1 && !seen.has(claude)) {
    seen.add(claude);
    const proc = byPid.get(claude);
    if (!proc) return [];
    if (isClaude(proc.args)) break;
    claude = proc.ppid;
  }
  if (!byPid.has(claude) || !isClaude(byPid.get(claude).args)) return [];

  // Walk the tree under claude breadth first, so parents come first.
  const children = new Map();
  for (const proc of table) {
    if (!children.has(proc.ppid)) children.set(proc.ppid, []);
    children.get(proc.ppid).push(proc);
  }
  const found = [];
  const queue = [...(children.get(claude) ?? [])];
  while (queue.length) {
    const proc = queue.shift();
    if (proc.pid !== self && /\bconverse(\.js)?\s+watch\b/.test(proc.args)) found.push(proc.pid);
    queue.push(...(children.get(proc.pid) ?? []));
  }
  return found;
}

export function run() {
  try {
    if (process.platform === "win32") return;
    for (const pid of watchersToStop(processTable(), process.pid)) {
      try {
        process.kill(pid, "SIGTERM");
      } catch {
        // Already gone.
      }
    }
  } catch {
    // Never block the session.
  }
}

// Run directly (node stop-watch.mjs) as well as via import.
try {
  if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
    run();
  }
} catch {
  // Never block the session.
}
