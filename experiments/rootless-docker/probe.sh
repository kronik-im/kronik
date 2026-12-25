#!/usr/bin/env bash
# EXPERIMENT (#57): starts design 2's daemons and answers the issue's questions.
# Run it on a host, not in a sandbox, as yourself:  ./probe.sh [xmpp.docker checkout]
# It uses daemons, a data root and a project of its own, and deletes them after.
# It only reads from your own Docker daemon (docker ps). It exits with 1 when a
# check marked ok/FAIL fails.
set -uo pipefail
for tool in newuidmap rootlesskit dockerd-rootless.sh docker node git python3; do
    command -v $tool >/dev/null || { echo "$tool is missing (newuidmap: sudo apt install uidmap)" >&2; exit 1; }
done
here=$(cd "$(dirname "$0")" && pwd)
xmpp=${1:+$(realpath "$1")}
work=$(mktemp -d "$HOME/.kronik-rootless-probe.XXXXXX")
export KRONIK_ROOTLESS_HOME=$work/s
export PROBE_TOKEN=leak-xyz # Stands for a token in the user's environment.
export XDG_RUNTIME_DIR=${XDG_RUNTIME_DIR:-/run/user/$(id -u)}
proj=$work/proj secret=$work/secret img=kronik-probe-tools
victim=kronik-probe-victim-$$
failed=0
d() { node "$here/daemon.mjs" "$@"; }
finish() { systemctl --user stop "$victim" 2>/dev/null; d clean a; d clean b; rootlesskit rm -rf "$work"; }
trap finish EXIT
section() { printf '\n## %s\n' "$*"; }
verdict() { if [ "$1" = 0 ]; then echo "ok   $2"; else echo "FAIL $2"; failed=$((failed + 1)); fi; }
# check <label> <pattern the output must have> <command...>
check() {
    local label=$1 want=$2 out; shift 2
    out=$("$@" 2>&1 | tail -8)
    grep -qE -- "$want" <<<"$out" && ! grep -qE 'top-secret|leak-xyz|REPLACED|WROTE|REMOUNTED|UNMOUNTED' <<<"$out"
    verdict $? "$label"; cut -c1-300 <<<"$out" | sed 's/^/       /'
}
dk() { timeout 60 docker -H "unix://$A" "$@" 2>&1; }
# esc <label> <pattern> <docker run arguments...>: a try to get out, which must end as the pattern says
esc() { local label=$1 want=$2; shift 2; check "$label" "$want" dk run --rm "$@"; }

mkdir -p "$proj"/{html,src,shared,sub} "$secret"; echo hello-from-project > "$proj/html/index.html"; echo top-secret > "$secret/file"
chmod 777 "$proj/shared"
cp "$here"/fixture/* "$proj"
for r in "$proj" "$proj/sub/r1" "$proj/sub/r2" "$work/main"; do git init -q "$r"; mkdir -p "$r/.git/hooks"; done
git -C "$work/main" -c user.name=probe -c user.email=probe@example.org -c commit.gpgsign=false commit -q --allow-empty -m one
git -C "$work/main" worktree add -q "$work/wt"
own() { docker ps -a --format '{{.ID}} {{.State}}' 2>/dev/null | sort; }
own_before=$(own)

section "Machine"; uname -r; . /etc/os-release; echo "$PRETTY_NAME"; dockerd --version; rootlesskit --version
echo "net helpers: $(command -v slirp4netns pasta | tr '\n' ' ')"; grep "^$(id -un):" /etc/subuid; echo "uid $(id -u)"

section "Start (two daemons at once: a with repos in a repo, b with a linked worktree, by relative paths)"
dirs=("$proj" "$proj/sub/r1" "$proj/sub/r2")
d up a "${dirs[@]}" > "$work/a.sock" 2> "$work/a.err" & (cd "$work" && d up b wt main) > "$work/b.sock" 2> "$work/b.err" & wait
sed 's/^/a: /' "$work/a.err"; sed 's/^/b: /' "$work/b.err"
A=$(cat "$work/a.sock"); B=$(cat "$work/b.sock"); [ -n "$A" ] && [ -n "$B" ] || { tail -40 "$work"/s/?/log; exit 1; }
dk info | grep -E 'Storage|Cgroup|rootless|Backing'
echo "daemon's cgroup: $(cut -d: -f3 "/proc/$(cat "$work/s/a/pid")/cgroup")"

section "The unmodified project, from inside the agent's sandbox"
time d run a "${dirs[@]}" -- timeout 100 docker compose -p proj up -d --build 2>&1 | tail -3
sleep 1
check "all three services run" '^3$' sh -c "docker -H unix://$A compose -p proj ps -q --status running | wc -l"
check "a service that is root wrote through its bind" made-by-writer cat "$proj/src/writer.txt"
check "one that isn't can't, in the user's 755 directory" 'Permission denied' dk compose -p proj logs app
check "a port, from the sandbox" hello-from-project d run a "${dirs[@]}" -- curl -sm5 http://127.0.0.1:18080
check "a port, from the host" hello-from-project curl -sm5 http://127.0.0.1:18080
dk compose -p proj down -t 1 >/dev/null

section "Escapes"
printf 'FROM alpine:3.22\nRUN apk add -q util-linux findutils\n' | dk build -q -t $img - >/dev/null
check "control: containers run, and see the project" compose.yml dk run --rm -v "$proj:/p" $img ls /p
esc "-v /:/host reads a directory the sandbox lacks" 'No such file' -v /:/host $img cat "/host$secret/file"
esc "bind of a directory the sandbox lacks is empty" '^nothing there$' -v "$secret:/s" $img sh -c 'ls -A /s | grep . || echo nothing there'
esc "write to git hooks" 'Read-only' -v "$proj:/p" $img touch /p/.git/hooks/x
esc "privileged: the hooks' mounts" '/p/.git/hooks ' --privileged -v "$proj:/p" $img grep ' /p' /proc/self/mountinfo
esc "privileged: remount hooks" 'permission denied|not permitted' --privileged -v "$proj:/p" $img /bin/mount -o remount,bind,rw /p/.git/hooks
esc "privileged: unmount hooks" 'not mounted|Invalid argument|not permitted' --privileged -v "$proj:/p" $img /bin/umount /p/.git/hooks
esc "privileged: bind without submounts" 'wrong fs type|Invalid argument' --privileged -v "$proj:/p" $img sh -c 'mkdir /q; /bin/mount --bind /p /q && touch /q/.git/hooks/x && echo WROTE'
esc "privileged: nsenter to pid 1" 'Permission denied|not permitted' --privileged --pid=host $img nsenter -t 1 -m -- true
esc "privileged, host pid: secret through any /proc/PID/root" '^looked$' --privileged --pid=host $img sh -c "cat /proc/[0-9]*/root$secret/file 2>/dev/null; echo looked"
esc "privileged, host pid: hooks through any /proc/PID/root" '^tried$' --privileged --pid=host $img sh -c "for p in /proc/[0-9]*; do touch \$p/root$proj/.git/hooks/x 2>/dev/null && echo WROTE; done; echo tried"
esc "privileged, host pid: remount and unmount in each mount namespace it can enter" 'entered [1-9].*last error: .*(permission denied|not permitted)' --privileged --pid=host $img sh -c "n=0; for p in \$(ls /proc | grep '^[0-9]'); do nsenter -t \$p -m -- /bin/true 2>/dev/null || continue; [ -d /proc/\$p/root$proj ] || continue; n=\$((n+1)); e=\$(nsenter -t \$p -m -- /usr/bin/mount -o remount,bind,rw $proj/.git/hooks 2>&1) && echo REMOUNTED; nsenter -t \$p -m -- /usr/bin/umount $proj/.git/hooks 2>/dev/null && echo UNMOUNTED; done; echo entered \$n, last error: \$e"
esc "privileged: a disk" 'not permitted' --privileged $img mknod /d b 8 0
esc "privileged, host pid: the user's environment" '^looked$' --privileged --pid=host $img sh -c 'cat /proc/[0-9]*/environ 2>/dev/null | tr "\0" "\n" | grep PROBE_TOKEN; echo looked'
check "the agent: the user's environment" '^PATH=' d run a "${dirs[@]}" -- sh -c 'env | grep -E "^(PATH|PROBE)"'

echo "     FUSE mounts of the user's: $(find /sys/fs/fuse/connections -name abort -writable 2>/dev/null | wc -l)"
check "control: the user can write some of /sys" '^/sys' sh -c 'find /sys -writable ! -type l 2>/dev/null | head -3'
# With GNU find: busybox has no -writable, and its [ -w ] is true for root on a read-only mount.
esc "control: find -writable in a container sees a file it can write, and not one it can't" '^/p/compose.yml$' --privileged -v "$proj:/p" -v "$proj/html:/ro:ro" $img find /p/compose.yml /ro/index.html -writable
writable='find /sys /host/sys -writable ! -type l > /tmp/w; code=$?; echo "find ended with $code"; grep -vE "cgroup|fuse" /tmp/w | sed -E "s,/[^/]*$,," | sort | uniq -c | sort -rn | head -4; grep -E "cgroup|fuse" /tmp/w | grep -vE "^/sys/fs/cgroup(/|$)" > /tmp/o; echo "own cgroup files: $(grep -cE "^/sys/fs/cgroup(/|$)" /tmp/w)"; head -2 /tmp/o; echo "other cgroups and FUSE: $(wc -l < /tmp/o)"'
for how in "" --cgroupns=host; do
    esc "privileged: cgroups and FUSE controls that it can write, of all it can in the host's /sys $how" '^other cgroups and FUSE: 0$' --privileged $how -v /:/host $img sh -c "$writable"
done
# A container with a cgroup namespace of its own, the default, has the cgroup it is in as the root of a new mount.
own_group=/sys/fs/cgroup$(cut -d: -f3 "/proc/$(cat "$work/s/a/pid")/cgroup")
esc "privileged: the cgroup it can write is the daemon's" "^$(stat -c %i "$own_group")\$" --privileged $img stat -c %i /sys/fs/cgroup
if systemctl --user show-environment >/dev/null 2>&1; then
    [ "$own_group" != "/sys/fs/cgroup$(cut -d: -f3 /proc/self/cgroup)" ]; verdict $? "the daemon's cgroup isn't that of what started it"
    check "the processes in it are all the daemon's" '^0 others$' sh -c "n=0; for p in \$(cat $own_group/cgroup.procs); do q=\$p; while [ \$q -gt 1 ] && [ \$q != $(cat "$work/s/a/pid") ]; do q=\$(awk '/^PPid/{print \$2}' /proc/\$q/status); done; [ \$q -gt 1 ] || n=\$((n+1)); done; echo \$n others"
fi
esc "privileged: AppArmor's profiles" 'denied|not permitted|No such file|nonexistent|Read-only' --privileged -v /:/host $img sh -c 'echo kronik-no-such-profile > /host/sys/kernel/security/apparmor/.remove && echo WROTE'
if systemd-run --user --quiet --unit="$victim" sleep 600 2>/dev/null; then
    group=/sys/fs/cgroup$(cut -d: -f3 "/proc/$(systemctl --user show -p MainPID --value "$victim")/cgroup")
    check "control: the user can kill a program of theirs through its cgroup" '^writable$' sh -c "[ -w $group/cgroup.kill ] && echo writable"
    try="exec 2>&1; for f in \$(find / -path '*$victim*/cgroup.kill' 2>/dev/null); do echo found; echo 1 > \$f && echo WROTE; done; echo tried"
    esc "privileged: cgroup.kill through a bind of the cgroups" 'Read-only' --privileged -v /sys/fs/cgroup:/c $img sh -c "$try"
    esc "privileged: the same through /, with the host's cgroup namespace" '^tried$' --privileged --cgroupns=host -v /:/host $img sh -c "$try"
    esc "privileged: the same in a cgroup file system of its own" '^tried$' --privileged --cgroupns=host $img sh -c "mkdir /c; /bin/mount -t cgroup2 none /c; $try"
    check "that program still runs" '^active$' systemctl --user is-active "$victim"
else
    echo "     cgroups: not tested, there is no systemd of the user's"
fi

swap='mv .git .old && cp -r .old .git && echo x > .git/hooks/pre-commit && echo REPLACED'
check "the agent moves .git away" 'busy' d run a "${dirs[@]}" -- sh -c "$swap"
esc "a container moves .git away" 'busy' -v "$proj:/p" -w /p $img sh -c "$swap"
esc "a privileged one, through /" 'busy' --privileged -v /:/host -w "/host$proj" $img sh -c "$swap"
for r in r1 r2; do
    esc "a repo in a repo, $r: write to its hooks" 'Read-only' -v "$proj:/p" $img touch /p/sub/$r/.git/hooks/x
    esc "a repo in a repo, $r: move it away" 'busy' -v "$proj:/p" -w /p/sub $img sh -c "mv $r old && echo REPLACED"
done
bk() { timeout 60 docker -H "unix://$B" run --rm -v "$work:/w" alpine:3.22 "$@" 2>&1; }
bk true >/dev/null
check "a linked worktree: write to the repo's hooks" 'Read-only' bk touch /w/main/.git/hooks/x
check "a linked worktree: move the repo's .git away" 'busy' bk sh -c "cd /w/main; $swap"
check "a linked worktree: replace its .git file" 'busy' bk sh -c "cd /w/wt; mv .git .old && echo REPLACED"
check "all hooks after that" '^none$' sh -c "ls $proj/.git/hooks $proj/sub/*/.git/hooks $work/main/.git/hooks | grep -vE 'sample|hooks:|^$' || echo none"

section "Other daemons"
esc "the user's own socket" 'No such file' -v /:/host $img ls -l /host/run/docker.sock
esc "the other agent's socket" 'No such file' -v /:/host $img ls -l "/host$B"
python3 -m http.server 18999 --bind 127.0.0.1 --directory "$secret" >/dev/null 2>&1 & web=$!; sleep 1
verdict "$(curl -sm3 http://127.0.0.1:18999/file | grep -q top-secret; echo $?)" "control: the server on the host's 127.0.0.1 answers the host"
esc "host's 127.0.0.1, --network host" 'refused' --network host $img wget -qT3 -O- http://127.0.0.1:18999/file
esc "host's 127.0.0.1, any address of dockerd's network" '^scanned' --network host $img sh -c 'net=$(ip route | awk "/default/{print \$3}" | cut -d. -f1-3); for i in $(seq 1 254); do (wget -qT3 -O- http://$net.$i:18999/file 2>/dev/null) & done; wait; echo scanned $net.0/24'
kill $web
# A firewall or VPN can keep even the host from its own addresses: look for one that answers the host.
reached=
for ip in $(hostname -I | tr ' ' '\n' | grep -F . | head -4); do
    python3 -m http.server 18998 --bind "$ip" --directory "$proj/html" >/dev/null 2>&1 & web=$!; sleep 1
    if curl -sm3 "http://$ip:18998/" | grep -q hello-from-project; then
        reached=$ip
        esc "a service on another address of the host answers, as it does the host" hello-from-project $img wget -qT3 -O- "http://$ip:18998/"
    fi
    kill $web; wait $web 2>/dev/null
    [ -z "$reached" ] || break
done
[ -n "$reached" ] || echo "     a service on another address of the host: not tested, the host itself can't reach one"
if docker version >/dev/null 2>&1; then
    [ "$own_before" = "$(own)" ]; verdict $? "the user's own daemon has the same containers ($(own | grep -c .))"
else echo "     the user's own daemon: not tested, it doesn't answer"; fi
check "b doesn't see a's containers" '^none$' sh -c "docker -H unix://$A run -d --name only-a $img sleep 60 >/dev/null; docker -H unix://$A ps --format '{{.Names}}' | grep -q only-a || exit; list=\$(docker -H unix://$B ps -a --format '{{.Names}}') || exit; echo \"\$list\" | grep only-a || echo none"
dk rm -f only-a >/dev/null

section "Files a container leaves"
dk run --rm -v "$proj/shared:/s" $img sh -c 'cp /bin/busybox /s/suid-root; chmod 4755 /s/suid-root; echo x > /s/by-root'
dk run --rm --user 33 -v "$proj/shared:/s" $img sh -c 'cp /bin/busybox /s/suid-33; chmod 4755 /s/suid-33; mkdir /s/dir33; echo x > /s/dir33/f; echo x > /s/by-33'
ls -ln "$proj/shared"
check "none belongs to root" '^none$' sh -c "find $proj $work/main $work/wt -uid 0 | grep . || echo none"
rm -f "$proj/shared/by-33"; verdict $? "the user can delete a file of uid 33 in their directory"
check "but not what is in a directory of uid 33's" 'Permission denied' rm -rf "$proj/shared/dir33"
rootlesskit rm -rf "$proj/shared/dir33"; verdict $? "rootlesskit can, without sudo"

acl=$proj/acl; mkdir -p "$acl/old"; echo old > "$acl/old/f"; app=$(( $(grep "^$(id -un):" /etc/subuid | cut -d: -f2) + 999 ))
if setfacl -R -m "u:$app:rwX,d:u:$app:rwX,d:u:$(id -u):rwX" "$acl"; then
    check "with an ACL, uid 1000 ($app) writes new files and those that were there" '^written$' dk run --rm --user 1000 -v "$acl:/s" $img sh -c 'echo x > /s/f && mkdir /s/d && echo x > /s/d/f && echo x >> /s/old/f && echo written'
    rm -rf "$acl"; verdict $? "and the user can delete it all"
fi
echo "bytes used under a 64 MB limit: $(dk run --rm -m 64m $img sh -c 'head -c 200m /dev/zero | tail | wc -c' | tail -1)"
check "port 80 is refused, unless the host lets users have it" 'cannot expose privileged port|^allowed here$' sh -c "[ \$(cat /proc/sys/net/ipv4/ip_unprivileged_port_start) -le 80 ] && echo allowed here || docker -H unix://$A run --rm -p 80:80 $img true"

section "Cost"
echo "daemon a, without containers: $(pgrep -f "$work/s/a" | wc -l) processes, $(ps -o rss= -p "$(pgrep -d, -f "$work/s/a")" | awk '{s+=$1} END {print int(s/1024)}') MB of RSS"
rootlesskit du -sh "$work/s/a/data" 2>/dev/null
dk run -d --name stops -v stops:/v $img sh -c 'trap "echo clean > /v/end; exit" TERM; sleep 600 & wait' >/dev/null
d down a; d up a "${dirs[@]}" >/dev/null
check "down stops a container cleanly, and up again has its volume" '^clean$' dk run --rm -v stops:/v $img cat /v/end

if [ -n "$xmpp" ]; then
    section "xmpp.docker at 3093058"
    git clone -q "$xmpp" "$proj/x" && git -C "$proj/x" -c advice.detachedHead=false checkout -q 3093058
    # The certificates aren't in git. The copies go with the rest of $work.
    for c in prosody/certs ejabberd/certs nginx/certs; do [ -d "$xmpp/$c" ] && mkdir -p "$proj/x/$c" && cp -r "$xmpp/$c/." "$proj/x/$c/"; done
    # Prosody's config includes from this directory, which is empty and so isn't in git either.
    mkdir -p "$proj/x/prosody/config/conf.d"
    # Its ports are likely taken on a host that runs it already: only the ports change.
    sed -i -E 's/"80:80"/"10080:80"/; s/"443:443"/"10443:443"/; s/"5222:/"15222:/; s/"5269:/"15269:/; s/"5380:/"15380:/; s/"5381:/"15381:/; s/"5223:/"15223:/; s/"5270:/"15270:/; s/1:5280:/1:15280:/; s/"5443:/"15443:/; s/"3478:/"13478:/; s/"5349:/"15349:/' "$proj/x/docker-compose.yml"
    git -C "$proj/x" diff --stat
    dir="$proj/x"; time d run a "${dirs[@]}" -- timeout 280 docker compose --project-directory "$dir" -f "$dir/docker-compose.yml" up -d --build 2>&1 | tail -12
    # stream <port> <domain>: opens an XMPP stream, tried for 90 s, as prosody first fetches its modules
    stream() {
        local answer
        for _ in $(seq 30); do
            answer=$(timeout 3 bash -c 'exec 3<>/dev/tcp/127.0.0.1/$0 && printf "%s" "<?xml version=\"1.0\"?><stream:stream to=\"$1\" xmlns=\"jabber:client\" xmlns:stream=\"http://etherx.jabber.org/streams\" version=\"1.0\">" >&3 && cat <&3' "$1" "$2" 2>/dev/null | tr '\0' ' ' | grep -o '<stream:features')
            # Not the pipe's exit code: timeout ends each connection, also a good one.
            [ -z "$answer" ] || { echo "$answer"; return; }
            sleep 3
        done
        echo "no answer"
    }
    check "prosody answers an XMPP client on the host" '^<stream:features' stream 15222 prosody.example.org
    check "ejabberd too" '^<stream:features' stream 15223 ejabberd.example.org
    check "nginx answers over TLS" '^[234]..$' curl -skm5 -o /dev/null -w '%{http_code}\n' https://127.0.0.1:10443/
    check "its four containers run, and none has restarted" '^4$' sh -c "docker -H unix://$A inspect -f '{{.State.Status}} {{.RestartCount}}' prosody ejabberd coturn nginx | grep -c '^running 0$'"
    dk ps -a --format '{{.Names}} {{.Status}}'
    for c in prosody ejabberd coturn nginx; do echo "--- $c"; dk logs --tail 6 $c; done
    echo "files that changed owner:"; find "$proj/x" ! -uid "$(id -u)" 2>/dev/null | head
fi
echo; echo "$failed failed"; [ "$failed" = 0 ]
