import { spawn, spawnSync } from 'node:child_process';
import {
  closeSync, existsSync, mkdirSync, openSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { HARNESS_HOME } from './config.mjs';

const BRANCH = 'main';
const CHECK_EVERY_MS = 60 * 60 * 1000;
const STALE_LOCK_MS = 10 * 60 * 1000;

export function updatePaths(home = HARNESS_HOME) {
  return {
    state: join(home, 'install-state.json'),
    stamp: join(home, 'update-check'),
    lock: join(home, 'update.lock'),
    log: join(home, 'update.log'),
  };
}

function git(root, args, timeout = 10000) {
  const r = spawnSync('git', ['-C', root, ...args], {
    encoding: 'utf8', timeout, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  });
  return { ok: r.status === 0, out: (r.stdout || '').trim() };
}

const ENV_KEYS = ['DEV_HARNESS_BIN', 'COPILOT_HOME', 'CLAUDE_CONFIG_DIR', 'DEV_HARNESS_CONFIG'];

// null = no state yet; throws when the file exists but can't be trusted, so its saved options are never guessed.
function readState(file) {
  let text;
  try {
    text = readFileSync(file, 'utf8');
  } catch (e) {
    if (e.code === 'ENOENT') return null;
    throw e;
  }
  const s = JSON.parse(text);
  const strings = (v) => Array.isArray(v) && v.every((a) => typeof a === 'string');
  const env = s?.env ?? {};
  if (!strings(s?.args) || typeof env !== 'object' || !strings(Object.values(env))) throw new Error('unexpected content');
  return {
    rev: typeof s.rev === 'string' ? s.rev : '',
    args: s.args,
    env: Object.fromEntries(ENV_KEYS.filter((k) => k in env).map((k) => [k, env[k]])),
    harness: typeof s.harness === 'string' ? s.harness : '',
    node: typeof s.node === 'string' ? s.node : '',
  };
}

const realpath = (p) => { try { return realpathSync(p); } catch { return ''; } };

const BUSY = ['BISECT_START', 'BISECT_LOG', 'rebase-merge', 'rebase-apply', 'MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD'];

function checkoutProblem(root, branch) {
  if (branch && branch !== BRANCH) return `on branch ${branch}; only a detached checkout or ${BRANCH} is updated`;
  const paths = git(root, ['rev-parse', ...BUSY.flatMap((n) => ['--git-path', n])]).out.split('\n');
  if (paths.some((p) => p && existsSync(resolve(root, p)))) return 'a bisect, rebase, merge, cherry-pick or revert is in progress';
  const status = git(root, ['status', '--porcelain', '--untracked-files=no']);
  if (!status.ok) return 'git status failed';
  if (status.out) return 'the checkout has local changes';
  return '';
}

const currentBranch = (root) => git(root, ['symbolic-ref', '-q', '--short', 'HEAD']).out;

function takeLock(lock, now) {
  try {
    mkdirSync(lock);
    return true;
  } catch {
    try {
      if (now - statSync(lock).mtimeMs < STALE_LOCK_MS) return false;
      rmSync(lock, { recursive: true, force: true });
      mkdirSync(lock);
      return true;
    } catch {
      return false;
    }
  }
}

const short = (sha) => sha.slice(0, 7);

/**
 * Fast-forward the harness checkout at `root` to origin/main and re-run install.sh when the checkout moved or the
 * last install was from another commit. Returns { status: 'updated'|'current'|'skipped'|'failed', message, output }.
 */
export function updateHarness({
  root, home = HARNESS_HOME, auto = false, now = Date.now(),
}) {
  const skipped = (why) => ({ status: 'skipped', message: `skipped: ${why}` });
  const failed = (why, output = '') => ({ status: 'failed', message: `failed: ${why}`, output });
  const p = updatePaths(home);
  let state;
  try {
    state = readState(p.state);
  } catch (e) {
    return failed(`can't read ${p.state} (${e.message}); re-run install.sh`);
  }
  if (auto && !state) return skipped('install.sh has not saved its options yet; run it once to turn on auto-update');
  const top = git(root, ['rev-parse', '--show-toplevel']);
  if (!top.ok || realpath(top.out) !== realpath(root)) return skipped(`${root} is not a git checkout`);
  const branch = currentBranch(root);
  const problem = checkoutProblem(root, branch);
  if (problem) return skipped(problem);
  mkdirSync(home, { recursive: true });
  if (!takeLock(p.lock, now)) return skipped('another update is running');
  try {
    if (!git(root, ['fetch', '--quiet', 'origin', BRANCH], 60000).ok) return failed(`git fetch origin ${BRANCH}`);
    const branchNow = currentBranch(root);
    if (branchNow !== branch) return skipped(`the checkout switched to ${branchNow || 'a detached HEAD'} during the update`);
    const problemNow = checkoutProblem(root, branchNow);
    if (problemNow) return skipped(problemNow);
    const head = git(root, ['rev-parse', 'HEAD']).out;
    const remote = git(root, ['rev-parse', 'FETCH_HEAD']).out;
    const moved = remote !== head;
    if (moved) {
      if (!git(root, ['merge-base', '--is-ancestor', head, remote]).ok) {
        return skipped(`${short(head)} is not behind origin/${BRANCH} (local commits?)`);
      }
      const move = branch ? ['merge', '--ff-only', '--quiet', remote] : ['checkout', '--quiet', '--detach', remote];
      if (!git(root, move, 60000).ok) return failed(`could not move ${short(head)} to ${short(remote)}`);
    } else if (state?.rev === head) {
      return { status: 'current', message: `up to date at ${short(head)}` };
    }
    // Prefer the node install.sh found last time: process.execPath has symlinks resolved (e.g. a versioned Homebrew
    // path) and would end up in the hook commands.
    const node = state?.node && existsSync(state.node) ? state.node : process.execPath;
    const env = { ...process.env, PATH: `${dirname(node)}:${process.env.PATH || ''}` };
    if (state) {
      for (const k of ENV_KEYS) delete env[k];
      Object.assign(env, state.env);
    }
    // Same checkout, but run through the path install.sh last ran from, so its links keep pointing there.
    const harness = state?.harness && realpath(state.harness) === realpath(root) ? state.harness : root;
    const r = spawnSync('bash', [join(harness, 'install.sh'), ...(state?.args || [])], {
      cwd: harness, encoding: 'utf8', timeout: 5 * 60 * 1000, stdio: ['ignore', 'pipe', 'pipe'], env,
    });
    const output = `${r.stdout || ''}${r.stderr || ''}`;
    const at = moved ? `${short(head)} → ${short(remote)}` : short(head);
    if (r.status !== 0) return failed(`install.sh exited ${r.status ?? r.signal} at ${at}`, output);
    return { status: 'updated', message: `updated ${at} and re-ran install.sh`, output };
  } finally {
    rmSync(p.lock, { recursive: true, force: true });
  }
}

export function autoUpdateDue(cfg, { home = HARNESS_HOME, now = Date.now() } = {}) {
  const p = updatePaths(home);
  if (!cfg.update?.auto || !existsSync(p.state)) return false;
  try {
    return now - statSync(p.stamp).mtimeMs >= CHECK_EVERY_MS;
  } catch {
    return true;
  }
}

/** Start `dev-harness update --auto` in the background at most once an hour. Never waits for it. */
export function scheduleAutoUpdate(cfg, { root, home = HARNESS_HOME } = {}) {
  if (!autoUpdateDue(cfg, { home })) return false;
  const p = updatePaths(home);
  writeFileSync(p.stamp, `${new Date().toISOString()}\n`);
  const log = openSync(p.log, 'w');
  try {
    spawn(process.execPath, [join(root, 'bin', 'dev-harness'), 'update', '--auto'], {
      cwd: root, detached: true, stdio: ['ignore', log, log],
    }).unref();
  } finally {
    closeSync(log);
  }
  return true;
}
