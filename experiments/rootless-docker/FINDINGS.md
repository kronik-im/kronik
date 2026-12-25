# Rootless Docker per agent: findings

An experiment for #57. Nothing here is part of Kronik, and the Docker proxy and
`allow: ["docker"]` are as they were.

**Recommendation: build design 2.** A daemon that Kronik starts outside the
sandbox, in the sandbox's view of the files, brings up an unmodified compose
project with writable binds and BuildKit, and no container got past the view in
the tests. The main limit: only containers that run as root can write to
the user's directories, others need an ACL. Offer it beside the proxy at first,
because of that and the [other limits](#what-projects-will-notice), and because it
needs a package (`uidmap`).

## What ran where

| | Machine | Result |
|---|---|---|
| Design 1 | An agent's sandbox on Ubuntu, kernel 6.8, Docker 29.10.2 | starts, but can't unpack `alpine` |
| Design 2 | GitHub's `ubuntu-24.04` runner, kernel 7.0, Docker 29.10.2, with `slirp4netns` and with `gvisor-tap-vsock` | works |
| Design 2 | A developer's machine, Ubuntu 24.04, kernel 6.8, Docker 29.10.2, with `gvisor-tap-vsock` | works |
| Design 2, with `jcbrand/xmpp.docker` at `3093058` | The same machine. The repo is private, so the runner can't clone it | works: its four containers run without a restart, and prosody, ejabberd and nginx answer from the host. Only its ports were changed, as the machine's own copy uses them |

A fresh clone of `xmpp.docker` lacks its certificates and an empty `conf.d` directory,
as neither is in git. Prosody won't start without that directory, on the usual Docker
either, so the probe adds both.

`probe.sh` runs all the tests of design 2 again, and fails when one ends otherwise
than it should. Results marked *(by design)*
follow from how it is built, and weren't tested.

## Design 1: the daemon inside the sandbox

It fails, for want of uids.

1. `dockerd-rootless.sh` stops at once:
   `failed to setup UID/GID map: newuidmap ... failed: exec: "newuidmap": executable file not found in $PATH`.
   Installing it wouldn't help: the sandbox has `NoNewPrivs`, and its own user
   namespace holds one uid, so there are no others to map.
2. With one uid, `unshare -Urm dockerd -G 0 --bridge=none --iptables=false`
   does start. (Without `-G 0` it fails on `chown` of its socket to the `docker`
   group.) It pulls `hello-world`, but not `alpine` or `nginx:alpine`:
   `failed to Lchown ".../etc/shadow" for UID 0, GID 42: invalid argument`.
3. On the sandbox's network it can't make a bridge. On one of its own it
   can't reach a registry, as there is no `/dev/net/tun` for a user-mode network.

The sandbox could be given a range of uids from the start, by the outer half of
design 2. The agent would then need capabilities in a namespace of its own, a
larger change to the sandbox than design 2 is. Not tested.

## Design 2: outside, in the sandbox's view

`daemon.mjs` nests three programs that exist already:

1. **`rootlesskit`** on the host maps the user's uid to 0, and their
   subordinate uids above it. This alone needs setuid `newuidmap`.
2. **`bwrap`** builds the view, with the command that Sandbox Runtime (SRT) writes
   for a policy of Kronik's. The prototype edits that command as text, in three
   places: it keeps the capabilities, shows `/sys`, and adds mounts.
3. **`rootlesskit`** again, as Docker's own script uses it, makes a second user
   namespace, with a network of its own, and starts `dockerd` in it.

Four details carry the security:

- **The second user namespace is needed.** The kernel locks the mounts that come
  from the first. With one namespace, root in it made the read-only git hooks
  writable in three ways: a remount, an unmount, and a bind without submounts.
  With two, all three fail.
- **`.git` must be a mount point, not only its hooks.** A container could
  otherwise move `.git` away and put a copy with its own hooks in its place, as
  the first version of the prototype let it. `pinGitDirs` prevents this, also for
  repos in a repo and for linked worktrees.
- **The host's cgroups and FUSE controls must be read-only.** Unlike the sandbox, the view needs the
  host's `/sys`, or the kernel lets no container have one. The user can write the
  cgroups of their session, and container root is the user. A privileged container
  does find the `cgroup.kill` of another program of the user's, and only the
  read-only mount stops it. `/sys/fs/fuse/connections` could let it abort the
  user's FUSE mounts. The daemon also gets a systemd scope of its own, so
  that its own cgroup holds nothing else: that one a privileged container can write,
  and so end the daemon. Without a systemd of the user's the daemon stays in the
  cgroup of its starter, which wasn't tested.
- **The daemon must not get the user's environment**, which a privileged container
  could read from `/proc`.

### Can a container get past the sandbox's view?

None of these tries did. Tested with `--privileged`, and with `--pid=host` where it matters:

| Try | Result |
|---|---|
| `-v /:/host`, then read a directory the sandbox lacks | not there |
| Bind a directory the sandbox lacks | an empty one. Docker makes it in the view's memory, so nothing says it is wrong |
| Write to the git hooks | read-only file system |
| Remount, unmount or bind around the hooks | refused by the kernel, also from each mount namespace the container can enter |
| Move `.git` away | `Resource busy` |
| Enter the namespaces of pid 1, or go through `/proc/*/root` | refused, or nothing more to see |
| Kill another program of the user's through its cgroup | read-only file system |
| Read the user's environment from `/proc/*/environ` | not there |
| `mknod` of a disk | not permitted |

A setuid file left in the project belongs to the user, or to a subordinate uid,
never to root. The user gains nothing by running it. Another local account that
can reach it would become the user, as with any setuid file the agent makes.

What is left: `/sys` shows the machine's hardware, which the sandbox hides. The kernel, which containers reach more of than the agent does
without user namespaces, and `rootlesskit`'s outer process, on the host with
nothing to do but wait.

### Can it reach other daemons?

No. The user's socket and other agents' sockets aren't in the view, and two
daemons at once don't see each other's containers. The host's `127.0.0.1` can't
be reached from containers, not even with `--network host`. Services on the
host's other addresses could be on the runner, as they can from the sandbox. On the
developer's machine they couldn't, but nor could a program in an agent's sandbox there,
without Docker.

All daemons share the user's one range of subordinate uids. What keeps agents
apart is the view, not the uids *(by design)*.

### Who owns what a container writes?

| Written as | Owner on the host | Can the user delete it without sudo? |
|---|---|---|
| root | the user | yes |
| uid 33 | 165568, a subordinate uid | in a directory of the user's, yes. In a directory that uid 33 made, no |

`rootlesskit rm -rf <path>` deletes the rest, and so does a container as root.

### Do published ports work?

Yes, from the sandbox and from the host, on `0.0.0.0` and `[::]`. The browser
wasn't tried, only `curl` on the host. Ports below 1024 are refused, unless
root sets `net.ipv4.ip_unprivileged_port_start`.

### What does it cost?

| | |
|---|---|
| Start | about 0.4 to 1 s until the daemon answers |
| Memory | about 280 to 295 MB (sum of RSS, which counts shared pages twice) in 8 processes, without containers |
| Disk | an image cache for each agent. About 150 MB for `alpine`, `nginx:alpine` and a small build |
| Packages | `uidmap`, and `docker-ce-rootless-extras`, which has `rootlesskit`. `slirp4netns` is optional: without it `rootlesskit` uses `gvisor-tap-vsock`, which it calls experimental |
| Setup | a range in `/etc/subuid` and `/etc/subgid`, which Ubuntu gives new users. Ubuntu's AppArmor profiles for `rootlesskit` and `agent-bwrap` both applied |

### What would macOS do?

Not tested. Kronik's sandbox only runs on Linux so far, and on macOS Docker runs
in a VM. There the VM is the boundary: one for each agent (with Colima or Lima, say), given
only the directories the agent has. The design here doesn't carry over.

## What projects will notice

In the order they are likely to matter:

1. **A container that isn't root can't write to the user's directories.** The
   user is root in the container, so uid 1000 there is another user on the host.
   With the usual daemon, uid 1000 is often the user. The fixture's `app` gets
   `Permission denied` on its bind. An ACL fixes it without sudo, for the files
   there and for new ones:
   `setfacl -R -m u:166535:rwX,d:u:166535:rwX,d:u:$(id -u):rwX <dir>`, where 166535 is
   the start of the range in `/etc/subuid` plus 999. The user can delete most of what
   is written so, but not from a directory a container makes with mode 755 or 700,
   which narrows the ACL: that takes `rootlesskit rm -rf`. Kronik could offer to do this.
2. **Ports below 1024 are refused**, so a stack that publishes 80 and 443 needs
   the sysctl above or other ports.
3. **Limits on memory and CPU do nothing, without a word.** A container with
   `-m 64m` used 200 MB. They need a cgroup that systemd delegates. The daemon's own
   scope could be one, not tried here.
4. **The agent has none of the user's images, volumes or containers.** It pulls
   its own.
5. The proxy's refusals are gone: writable binds, missing bind sources, BuildKit
   and privileged containers all work, on the agent's own daemon.

## Before this becomes a feature

- Refuse to start without a cgroup of the daemon's own. The prototype only warns, and
  a privileged container could then probably end whatever started the daemon.
- Decide on the ACL: do it, offer it, or explain it.
- Give the daemon exactly the directories of the agent's launch. The prototype
  takes only those named on its command line.
- Mount only the socket in the sandbox. The prototype mounts the daemon's
  runtime directory, where an agent could also put a link in the socket's place.
- Build the view without editing SRT's command. A new SRT could order its mounts
  otherwise, and the prototype would only notice some of that. Kronik pins the exact
  version, which `npm ci` installs, but the prototype doesn't check it.
- Test `pinGitDirs` on its own, and lock against two starts at once.
- Keep the daemon while the agent runs. Its systemd scope ends with the user's last
  session, unless lingering is on.
- Pass on the proxy settings (`HTTP_PROXY`), which can hold a password, or say that
  dockerd doesn't get them.
- Clean up with `rootlesskit rm`, as the image cache has files of other uids.

The issue's fallback, writable binds through the proxy, isn't needed. It would
leave root-owned and setuid root files in projects.

## Found on the way: today's sandbox, with nested namespaces

With `gui` or `NESTED_USERNS=1`, an agent can replace the workspace's `.git`, and
so its hooks, without Docker. It runs `bwrap` inside the sandbox to get a mount
namespace where only the hooks are a mount point, and moves `.git` away there. Tried
in a scratch repo. Without nested namespaces, this attempt fails. Git's config is
writable anyway, and can name other hooks, as `sandbox/README.md` says, so this
adds little to what an agent can do. `pinGitDirs` would close it.
