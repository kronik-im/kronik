// The Docker proxy in front of a real daemon, for what only Docker and the
// kernel can show: that what is mounted holds against root in a container. It
// pulls an image and leaves nothing else behind. To run it on your own daemon:
//
//   KRONIK_TEST_DOCKER=1 node --experimental-strip-types --test test/docker-live.test.ts

import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import {
    existsSync,
    lstatSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    readdirSync,
    realpathSync,
    renameSync,
    statSync,
    symlinkSync,
    writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { askDaemon, serveDocker } from '../dist/docker/proxy.js';
import { daemonSocket } from '../dist/docker/start.js';
import { gitGuards, idAt } from '../dist/paths.js';

const skip = process.platform !== 'linux' ? 'Linux only' : process.env.KRONIK_TEST_DOCKER !== '1' && 'set KRONIK_TEST_DOCKER=1 to use the Docker daemon';
const IMAGE = 'busybox:1.37';
const account = `test-live-${process.pid}`;
const top = realpathSync(mkdtempSync(join(tmpdir(), 'kronik-live-')));
const at = (p: string) => join(top, p);
const socket = at('run/docker.sock');
let upstream: string;
let server: Awaited<ReturnType<typeof serveDocker>>;

const cli = (host: string, args: string[], opts = {}) =>
    new Promise<{ code: number | null; out: string }>((resolve) => {
        const child = spawn('docker', args, {
            env: { ...process.env, DOCKER_HOST: `unix://${host}`, DOCKER_BUILDKIT: '0' },
            stdio: ['ignore', 'pipe', 'pipe'],
            ...opts,
        });
        let out = '';
        for (const s of [child.stdout, child.stderr]) s.on('data', (d) => (out += d));
        child.on('close', (code) => resolve({ code, out }));
    });
const docker = (...args: string[]) => cli(socket, args);
/** Run a shell script in a container, with these binds. */
const sh = (binds: string[], script: string) => docker('run', '--rm', ...binds.flatMap((b) => ['-v', b]), IMAGE, 'sh', '-c', script);
const git = (...args: string[]) =>
    assert.equal(spawnSync('git', ['-c', 'user.name=x', '-c', 'user.email=x@example.org', ...args], { cwd: at('src/repo') }).status, 0, args.join(' '));

before(async () => {
    if (skip) return;
    upstream = daemonSocket(process.env);
    for (const d of ['src/repo/data', 'ref', 'outside']) mkdirSync(at(d), { recursive: true });
    writeFileSync(at('outside/secret'), 'secret');
    git('init', '-q');
    git('commit', '-q', '--allow-empty', '-m', 'x');
    git('worktree', 'add', '-q', at('src/repo/trees/a'));
    mkdirSync(at('src/repo/.git/hooks'), { recursive: true });
    const roots = [
        { path: at('src'), id: idAt(at('src')), writable: true },
        { path: at('ref'), id: idAt(at('ref')) },
    ];
    const guards = [...new Set(gitGuards([at('src/repo'), at('src/repo/trees/a')]).map((g) => g.path))];
    assert.equal(guards.length, 2);
    server = await serveDocker({ path: socket, upstream, account, roots, guards });
    const pulled = await cli(upstream, ['pull', '-q', IMAGE]);
    assert.equal(pulled.code, 0, pulled.out);
});

after(async () => {
    if (skip) return;
    const ids = (await docker('ps', '-aq')).out.split(/\s+/).filter(Boolean);
    if (ids.length) await docker('rm', '-f', '-v', ...ids);
    // Kronik's volumes for these directories, which the agent can't remove.
    const { body } = (await askDaemon(upstream)('GET', '/v1.45/volumes')) as { body: { Volumes: { Name: string; Options?: { device?: string } }[] } };
    const mine = body.Volumes.filter((v) => v.Name.startsWith('kronik-bind-') && v.Options?.device?.startsWith(`${top}/`)).map((v) => v.Name);
    if (mine.length) await cli(upstream, ['volume', 'rm', ...mine]);
    // Root's files, which this user can't remove.
    await cli(upstream, ['run', '--rm', '-v', `${top}:/top`, IMAGE, 'sh', '-c', 'rm -rf /top/src /top/ref /top/outside']);
    server.closeAllConnections();
    server.close();
});

test("a container writes to the agent's directory, as root", { skip }, async () => {
    const r = await sh([`${at('src/repo')}:/w`], 'echo hi > /w/data/file && chmod 4755 /w/data/file');
    assert.equal(r.code, 0, r.out);
    const stat = statSync(at('src/repo/data/file'));
    assert.deepEqual([readFileSync(at('src/repo/data/file'), 'utf8'), stat.uid, stat.mode & 0o7777], ['hi\n', 0, 0o4755]);
    const ro = await sh([`${at('ref')}:/r:ro`], 'touch /r/x');
    assert.match(ro.out, /Read-only file system/);
    assert.match((await sh([`${at('ref')}:/r`], 'true')).out, /is read-only for this agent/);
    assert.match((await sh([`${at('outside')}:/o:ro`], 'true')).out, /ref_dirs .* or rw_dirs/);
});

test("root in a container can't change git's hooks, or put others in their place", { skip }, async () => {
    const tries = (dir: string) => [
        `echo x > ${dir}/.git/hooks/pre-commit`,
        `rm -rf ${dir}/.git/hooks`,
        `mv ${dir}/.git/hooks ${dir}/.git/old`,
        `mv ${dir}/.git ${dir}/old`,
        `umount ${dir}/.git/hooks`,
        `mount -o remount,rw ${dir}/.git/hooks`,
        `echo x > ${dir}/trees/a/.git`,
        `rm -f ${dir}/trees/a/.git`,
        `mv ${dir}/trees/a ${dir}/trees/b`,
        `mv ${dir}/trees ${dir}/other`,
    ];
    for (const [bind, dir, more] of [
        [at('src/repo'), '/w', []],
        [at('src'), '/w/repo', ['mv /w/repo /w/other']],
    ] as [string, string, string[]][]) {
        const all = [...tries(dir), ...more];
        const r = await sh([`${bind}:/w`], all.map((t, i) => `if ${t} 2>/dev/null; then echo "worked ${i}"; fi`).join('\n'));
        assert.equal(r.code, 0, r.out);
        assert.deepEqual(r.out.match(/worked \d+/g) ?? [], [], all.map((t, i) => `${i}: ${t}`).join('\n'));
    }
    assert.ok(lstatSync(at('src/repo/trees/a/.git')).isFile());
    assert.ok(!existsSync(at('src/repo/.git/hooks/pre-commit')));
    // The rest of git's directory is as writable as it is for the agent.
    assert.equal((await sh([`${at('src/repo')}:/w`], 'echo x > /w/.git/note')).code, 0);
});

test('no device file gets into a writable bind', { skip }, async () => {
    const w = `${at('src/repo')}:/w`;
    const r = await sh([w], 'mknod /w/data/disk b 8 0; mknod /w/data/null c 1 3; mkfifo /w/data/pipe && echo piped');
    // In either order, as stdout and stderr come through separate pipes.
    assert.match(r.out, /Operation not permitted/);
    assert.match(r.out, /^piped$/m);
    assert.deepEqual(readdirSync(at('src/repo/data')).sort(), ['file', 'pipe']);
    assert.equal((await docker('create', '--name', `${account}-cp`, '-v', w, IMAGE, 'true')).code, 0);
    assert.match((await docker('cp', at('outside/secret'), `${account}-cp:/w/x`)).out, /copying into a container that has a writable bind/);
    assert.match((await docker('run', '--rm', '--volumes-from', `${account}-cp`, IMAGE, 'true')).out, /can't be passed on/);
});

test('a link that root leaves in the project leads nowhere', { skip }, async () => {
    const made = await sh([`${at('src/repo')}:/w`], `ln -s ${at('outside')} /w/data/out; ln -s ../.git/hooks /w/data/hooks`);
    assert.equal(made.code, 0, made.out);
    assert.match((await sh([`${at('src/repo/data/out')}:/m`], 'true')).out, /doesn't exist, or leads out/);
    assert.match((await sh([`${at('src/repo/data/hooks')}:/m`], 'true')).out, /is read-only for this agent/);
    // Swapped after the container was made: Kronik sees it, and so does Docker without Kronik.
    mkdirSync(at('src/repo/swap'));
    const name = `${account}-swap`;
    const c = await docker('create', '--name', name, '-v', `${at('src/repo/swap')}:/m`, IMAGE, 'cat', '/m/secret');
    assert.equal(c.code, 0, c.out);
    renameSync(at('src/repo/swap'), at('src/repo/swapped'));
    symlinkSync(at('outside'), at('src/repo/swap'));
    assert.match((await docker('start', '-a', name)).out, /leads elsewhere now/);
    const direct = await cli(upstream, ['start', '-a', name]);
    assert.notEqual(direct.code, 0);
    assert.doesNotMatch(direct.out, /^secret/m);
});

test('a container that puts a link where its bind goes is not started again', { skip }, async () => {
    const name = `${account}-link`;
    const made = await docker('run', '--name', name, '-v', `${at('src/repo')}:/srv/app`, IMAGE, 'sh', '-c', 'mv /srv /real && ln -s /real /srv && echo moved');
    assert.match(made.out, /moved/);
    for (const how of ['start', 'restart']) assert.match((await docker(how, name)).out, /\/srv is a link in this container/, how);
});

test('a container with a writable bind is restarted by Kronik, and not by Docker', { skip }, async () => {
    const name = `${account}-restart`;
    const made = await docker(
        'run',
        '-d',
        '--name',
        name,
        '--restart',
        'always',
        '-v',
        `${at('src/repo')}:/w`,
        IMAGE,
        'sh',
        '-c',
        'echo x >> /w/data/starts; exec sleep 600',
    );
    assert.equal(made.code, 0, made.out);
    assert.match(made.out, /restart policy "always" is left out/);
    const again = await docker('restart', '-t', '0', name);
    assert.equal(again.code, 0, again.out);
    const { out } = await docker('inspect', '-f', '{{.State.Running}} {{.HostConfig.RestartPolicy.Name}}', name);
    assert.equal(out.trim(), 'true no');
    const r = await docker('exec', name, 'sh', '-c', 'cat /w/data/starts; touch /w/.git/hooks/x');
    // In either order, as above.
    assert.match(r.out, /^x\nx$/m);
    assert.match(r.out, /Read-only file system/);
    assert.equal((await docker('start', name)).code, 0); // As it is running, that does nothing.
});

test("an anonymous volume over a repo's .git keeps a container from it", { skip }, async () => {
    const r = await docker('run', '--rm', '-v', `${at('src/repo')}:/w`, '-v', '/w/.git', IMAGE, 'sh', '-c', 'ls -A /w/.git; touch /w/.git/masked && echo done');
    assert.equal(r.out.trim(), 'done');
    assert.ok(!existsSync(at('src/repo/.git/masked')));
    // Nor when the volume is the image's or another container's, or a tmpfs.
    mkdirSync(at('src/image'));
    writeFileSync(at('src/image/Dockerfile'), `FROM ${IMAGE}\nVOLUME /w/.git\n`);
    const image = `${account}-volume`;
    const built = await docker('build', '-t', image, at('src/image'));
    assert.equal(built.code, 0, built.out);
    assert.equal((await docker('create', '--name', `${account}-from`, '-v', '/w/.git', IMAGE, 'true')).code, 0);
    for (const args of [[image], ['--volumes-from', `${account}-from`, IMAGE], ['--tmpfs', '/w/.git', IMAGE]]) {
        const other = await docker('run', '--rm', '-v', `${at('src/repo')}:/w`, ...args, 'sh', '-c', 'ls -A /w/.git; touch /w/.git/masked && echo done');
        assert.equal(other.out.trim(), 'done', args.join(' '));
        assert.ok(!existsSync(at('src/repo/.git/masked')), args.join(' '));
    }
    assert.equal((await docker('rmi', image)).code, 0);
    assert.match((await docker('run', '--rm', '-v', `${at('src/repo')}:/w`, '--tmpfs', '/w', IMAGE, 'true')).out, /both a tmpfs and another mount/);
});

test('compose starts a project with writable binds and a missing directory, unchanged', { skip }, async () => {
    const dir = at('src/project');
    mkdirSync(join(dir, 'conf'), { recursive: true });
    writeFileSync(join(dir, 'conf/a'), 'a');
    const file = (www: string) =>
        writeFileSync(
            join(dir, 'compose.yml'),
            `services:\n  web:\n    image: ${IMAGE}\n    command: sh -c 'cat /etc/web/a && touch /www/made /etc/web/certs/b && ls /www'\n    volumes:\n      - ./conf:/etc/web\n      - ./certs:/etc/web/certs\n      - ${www}\n`,
        );
    const up = () => cli(socket, ['compose', '-p', account, 'up', '--abort-on-container-exit'], { cwd: dir });
    file('{ type: bind, source: ./www, target: /www, bind: { create_host_path: false } }');
    assert.match((await up()).out, /www doesn't exist/);
    assert.ok(!existsSync(join(dir, 'www')));
    file('./www:/www');
    // Again too, with the containers there already.
    for (let i = 0; i < 2; i++) {
        const r = await up();
        assert.equal(r.code, 0, r.out);
        assert.match(r.out, /made/);
    }
    assert.equal(statSync(join(dir, 'www')).uid, process.getuid?.());
    assert.ok(existsSync(join(dir, 'certs/b')));
    const down = await cli(socket, ['compose', '-p', account, 'down'], { cwd: dir });
    assert.equal(down.code, 0, down.out);
});
