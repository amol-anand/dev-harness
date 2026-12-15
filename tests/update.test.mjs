import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  mkdtempSync, writeFileSync, mkdirSync, rmSync, readFileSync, existsSync, utimesSync, chmodSync, symlinkSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { updateHarness, autoUpdateDue, scheduleAutoUpdate, updatePaths } from '../lib/update.mjs';

let tmp;
let n = 0;
const g = (dir, ...a) => execFileSync('git', ['-C', dir, '-c', 'user.email=t@t', '-c', 'user.name=t', ...a], { encoding: 'utf8' }).trim();

before(() => {
  tmp = mkdtempSync(join(tmpdir(), 'dh-update-'));
  process.env.GIT_CONFIG_GLOBAL = join(tmp, '.gitconfig');
  process.env.GIT_CONFIG_NOSYSTEM = '1';
  delete process.env.COPILOT_HOME;
  delete process.env.DEV_HARNESS_CONFIG;
});

after(() => rmSync(tmp, { recursive: true, force: true }));

// origin repo + an install checkout cloned from it; the stub install.sh logs its arguments next to the checkout
function setup({ detach = true, state = true } = {}) {
  const dir = join(tmp, String(n += 1));
  const origin = join(dir, 'origin');
  const root = join(dir, 'install');
  const home = join(dir, 'home');
  mkdirSync(origin, { recursive: true });
  mkdirSync(home);
  g(origin, 'init', '-q', '-b', 'main');
  writeFileSync(join(origin, 'install.sh'), '[ -e "${0%/*}/../fail" ] && exit 3\nprintf "%s\\n" "$0" > "${0%/*}/../script.log"\ncommand -v node > "${0%/*}/../node.log"\nprintf "%s\\n" "$*|${COPILOT_HOME:-}${DEV_HARNESS_CONFIG:-}" >> "${0%/*}/../calls.log"\n');
  chmodSync(join(origin, 'install.sh'), 0o755);
  g(origin, 'add', '.');
  g(origin, 'commit', '-q', '-m', 'one');
  execFileSync('git', ['clone', '-q', origin, root]);
  if (detach) g(root, 'checkout', '-q', '--detach');
  const head = g(root, 'rev-parse', 'HEAD');
  if (state) writeFileSync(updatePaths(home).state, JSON.stringify({ rev: head, args: ['--no-claude'], env: { COPILOT_HOME: '/saved' } }));
  const push = (msg = 'next') => { writeFileSync(join(origin, `${msg}.txt`), msg); g(origin, 'add', '.'); g(origin, 'commit', '-q', '-m', msg); return g(origin, 'rev-parse', 'HEAD'); };
  const calls = () => (existsSync(join(dir, 'calls.log')) ? readFileSync(join(dir, 'calls.log'), 'utf8') : '');
  return { dir, origin, root, home, head, push, calls };
}

test('up to date: nothing is installed', () => {
  const f = setup();
  const r = updateHarness({ root: f.root, home: f.home });
  assert.equal(r.status, 'current');
  assert.equal(f.calls(), '');
});

test('new commit on origin: detached checkout moves and install.sh replays the saved options and directories', () => {
  const f = setup();
  const next = f.push();
  const r = updateHarness({ root: f.root, home: f.home, auto: true });
  assert.equal(r.status, 'updated', r.message);
  assert.equal(g(f.root, 'rev-parse', 'HEAD'), next);
  assert.equal(g(f.root, 'branch', '--show-current'), '');
  assert.equal(f.calls(), '--no-claude|/saved\n');
  assert.ok(!existsSync(updatePaths(f.home).lock));
});

test('a directory that was not set at install time is not taken from the current environment', () => {
  const f = setup();
  writeFileSync(updatePaths(f.home).state, JSON.stringify({ rev: f.head, args: ['--no-claude'] }));
  f.push();
  process.env.COPILOT_HOME = '/ambient';
  process.env.DEV_HARNESS_CONFIG = '/ambient-config.json';
  try {
    assert.equal(updateHarness({ root: f.root, home: f.home }).status, 'updated');
  } finally {
    delete process.env.COPILOT_HOME;
    delete process.env.DEV_HARNESS_CONFIG;
  }
  assert.equal(f.calls(), '--no-claude|\n');
});

test('install.sh is re-run through the path it was installed from when that is the same checkout', () => {
  const f = setup();
  const link = join(f.dir, 'link');
  symlinkSync(f.root, link);
  const script = () => readFileSync(join(f.dir, 'script.log'), 'utf8').trim();
  writeFileSync(updatePaths(f.home).state, JSON.stringify({ rev: '', harness: link, args: [] }));
  assert.equal(updateHarness({ root: f.root, home: f.home }).status, 'updated');
  assert.equal(script(), join(link, 'install.sh'));
  writeFileSync(updatePaths(f.home).state, JSON.stringify({ rev: '', harness: f.origin, args: [] }));
  assert.equal(updateHarness({ root: f.root, home: f.home }).status, 'updated');
  assert.equal(script(), join(f.root, 'install.sh'));
});

test('install.sh gets the node it found last time, or the running one if that is gone', () => {
  const f = setup();
  const fake = join(f.dir, 'fakebin', 'node');
  mkdirSync(dirname(fake));
  writeFileSync(fake, '');
  chmodSync(fake, 0o755);
  const used = () => readFileSync(join(f.dir, 'node.log'), 'utf8').trim();
  writeFileSync(updatePaths(f.home).state, JSON.stringify({ rev: '', node: fake, args: [] }));
  assert.equal(updateHarness({ root: f.root, home: f.home }).status, 'updated');
  assert.equal(used(), fake);
  writeFileSync(updatePaths(f.home).state, JSON.stringify({ rev: '', node: join(f.dir, 'gone', 'node'), args: [] }));
  assert.equal(updateHarness({ root: f.root, home: f.home }).status, 'updated');
  assert.equal(used(), join(dirname(process.execPath), 'node'));
});

test('a clean main branch is fast-forwarded and stays on main', () => {
  const f = setup({ detach: false });
  const next = f.push();
  assert.equal(updateHarness({ root: f.root, home: f.home }).status, 'updated');
  assert.equal(g(f.root, 'rev-parse', 'HEAD'), next);
  assert.equal(g(f.root, 'branch', '--show-current'), 'main');
});

test('failed install is retried on the next run without moving again', () => {
  const f = setup();
  const next = f.push();
  writeFileSync(join(f.dir, 'fail'), '');
  const r = updateHarness({ root: f.root, home: f.home });
  assert.equal(r.status, 'failed');
  assert.match(r.message, /install\.sh exited 3/);
  assert.equal(g(f.root, 'rev-parse', 'HEAD'), next);
  rmSync(join(f.dir, 'fail'));
  assert.equal(updateHarness({ root: f.root, home: f.home }).status, 'updated');
  assert.equal(f.calls(), '--no-claude|/saved\n');
});

test('skips leave the checkout untouched', () => {
  const branch = setup({ detach: false });
  g(branch.root, 'switch', '-q', '-c', 'feature');
  branch.push();
  assert.match(updateHarness({ root: branch.root, home: branch.home }).message, /on branch feature/);

  const dirty = setup();
  dirty.push();
  writeFileSync(join(dirty.root, 'install.sh'), 'changed');
  assert.match(updateHarness({ root: dirty.root, home: dirty.home }).message, /local changes/);
  assert.equal(g(dirty.root, 'rev-parse', 'HEAD'), dirty.head);

  const diverged = setup();
  diverged.push();
  writeFileSync(join(diverged.root, 'local.txt'), 'x');
  g(diverged.root, 'add', '.');
  g(diverged.root, 'commit', '-q', '-m', 'local');
  const local = g(diverged.root, 'rev-parse', 'HEAD');
  assert.match(updateHarness({ root: diverged.root, home: diverged.home }).message, /not behind origin\/main/);
  assert.equal(g(diverged.root, 'rev-parse', 'HEAD'), local);

  const bisect = setup();
  bisect.push();
  g(bisect.root, 'bisect', 'start');
  assert.match(updateHarness({ root: bisect.root, home: bisect.home }).message, /in progress/);
  assert.equal(g(bisect.root, 'rev-parse', 'HEAD'), bisect.head);

  const broken = setup();
  broken.push();
  writeFileSync(join(broken.root, '.git', 'index'), 'not an index');
  assert.match(updateHarness({ root: broken.root, home: broken.home }).message, /git status failed/);
  assert.equal(g(broken.root, 'rev-parse', 'HEAD'), broken.head);

  const plain = join(tmp, 'plain');
  mkdirSync(plain, { recursive: true });
  assert.match(updateHarness({ root: plain, home: branch.home }).message, /not a git checkout/);

  for (const f of [branch, dirty, diverged, bisect, broken]) assert.equal(f.calls(), '');
});

test('auto mode waits until install.sh has saved its options', () => {
  const f = setup({ state: false });
  f.push();
  const r = updateHarness({ root: f.root, home: f.home, auto: true });
  assert.equal(r.status, 'skipped');
  assert.equal(g(f.root, 'rev-parse', 'HEAD'), f.head);
  assert.equal(updateHarness({ root: f.root, home: f.home }).status, 'updated');
  assert.equal(f.calls(), '|\n');
});

test('an unreadable state file fails instead of installing with default options', () => {
  const f = setup();
  f.push();
  for (const bad of ['{"rev":', '{"args":"--no-claude"}', '{"args":[],"env":{"COPILOT_HOME":null}}']) {
    writeFileSync(updatePaths(f.home).state, bad);
    const r = updateHarness({ root: f.root, home: f.home });
    assert.equal(r.status, 'failed', bad);
    assert.match(r.message, /can't read/);
  }
  assert.equal(g(f.root, 'rev-parse', 'HEAD'), f.head);
  assert.equal(f.calls(), '');
});

test('a running update holds the lock; a stale lock is taken over', () => {
  const f = setup();
  f.push();
  const { lock } = updatePaths(f.home);
  mkdirSync(lock);
  assert.match(updateHarness({ root: f.root, home: f.home }).message, /another update is running/);
  const old = new Date(Date.now() - 11 * 60 * 1000);
  utimesSync(lock, old, old);
  assert.equal(updateHarness({ root: f.root, home: f.home }).status, 'updated');
  assert.ok(!existsSync(lock));
});

test('auto update runs at most hourly, only when on and after install.sh saved its options', () => {
  const home = join(tmp, 'sched');
  const root = join(tmp, 'sched-root');
  mkdirSync(join(root, 'bin'), { recursive: true });
  mkdirSync(home, { recursive: true });
  writeFileSync(join(root, 'bin', 'dev-harness'), '');
  const on = { update: { auto: true } };
  const p = updatePaths(home);
  assert.equal(autoUpdateDue(on, { home }), false);
  writeFileSync(p.state, '{}');
  assert.equal(autoUpdateDue({ update: { auto: false } }, { home }), false);
  assert.equal(autoUpdateDue(on, { home }), true);
  assert.equal(scheduleAutoUpdate(on, { root, home }), true);
  assert.ok(existsSync(p.stamp));
  assert.equal(scheduleAutoUpdate(on, { root, home }), false);
  assert.equal(autoUpdateDue(on, { home, now: Date.now() + 61 * 60 * 1000 }), true);
});
