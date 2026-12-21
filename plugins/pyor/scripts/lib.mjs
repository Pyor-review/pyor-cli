// Shared helpers for the Pyor Claude Code commands (ADR 0030, ADR 0032).
// Repo resolution, the deep-link builder, the working-tree revision token, and
// the on-device ~/.pyor channel paths. Kept in one place so /pyor:local-review
// and /pyor:ai-review can't drift on the URL or token contracts.

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { VERSION } from './version.mjs';

export function git(args, cwd, env) {
  return execFileSync('git', args, {
    cwd,
    env: env ?? process.env,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
  }).trim();
}

export function branchExists(repo, name) {
  try {
    git(['rev-parse', '--verify', '--quiet', `refs/heads/${name}`], repo);
    return true;
  } catch {
    return false;
  }
}

/** Resolve the base branch to diff against: origin's default when set, else the
 * first conventional default that exists, else `main`. Never the head branch. */
export function resolveBase(repo, head) {
  try {
    const ref = git(['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'], repo);
    const name = ref.replace(/^origin\//, '');
    if (name && name !== head && branchExists(repo, name)) return name;
  } catch {
    // no origin/HEAD — fall through
  }
  const candidate = ['main', 'master', 'trunk', 'develop'].find(
    (b) => b !== head && branchExists(repo, b),
  );
  return candidate ?? 'main';
}

/** The open PR's base branch, or null (no PR, `gh` or network). */
function openPrBase(repo) {
  try {
    const raw = execFileSync('gh', ['pr', 'view', '--json', 'baseRefName,state'], {
      cwd: repo,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 5000,
    });
    const pr = JSON.parse(raw);
    return pr.state === 'OPEN' ? pr.baseRefName : null;
  } catch {
    return null;
  }
}

function commitExists(repo, ref) {
  try {
    git(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], repo);
    return true;
  } catch {
    return false;
  }
}

/** The ref leaving the fewest commits to review, first on a tie; one holding all of `head` ranks last. */
function closestRef(repo, head, refs) {
  return refs
    .filter((ref) => commitExists(repo, ref))
    .map((ref) => ({ ref, ahead: Number(git(['rev-list', '--count', `${ref}..${head}`], repo)) }))
    .sort((a, b) => (a.ahead || Infinity) - (b.ahead || Infinity))[0]?.ref;
}

/** `ref` as a local or `origin/` branch name, the two shapes Pyor handles. */
function branchName(repo, ref) {
  try {
    const full = git(['rev-parse', '--verify', '--quiet', '--symbolic-full-name', ref], repo);
    return /^refs\/(?:heads\/|remotes\/(?=origin\/))(.+)$/.exec(full)?.[1];
  } catch {
    return undefined;
  }
}

/** `--base`, else the open PR's base, else `resolveBase`. */
export function reviewBase(repo, head, argv, prBase = openPrBase) {
  const joined = argv.find((arg) => arg.startsWith('--base='));
  if (joined !== undefined || argv.includes('--base')) {
    const requested = joined?.slice('--base='.length) ?? flag(argv, 'base');
    const named = requested && branchName(repo, requested);
    if (named) return named;
    throw new Error(
      requested
        ? `--base ${requested} is not a local or origin branch. Fetch it, or check the name.`
        : '--base needs a branch, like --base origin/parent-branch.',
    );
  }
  const pr = prBase(repo);
  const found = pr && pr !== head && closestRef(repo, head, [pr, `origin/${pr}`]);
  return found || resolveBase(repo, head);
}

/** { repo, head } for the cwd, or throws a friendly message. */
export function resolveRepoHead(cwd) {
  let repo, head;
  try {
    repo = git(['rev-parse', '--show-toplevel'], cwd);
    head = git(['rev-parse', '--abbrev-ref', 'HEAD'], repo);
  } catch {
    throw new Error('Not a git repository (or git is not installed).');
  }
  if (head === 'HEAD') {
    throw new Error('Detached HEAD: check out a branch before opening a review.');
  }
  return { repo, head };
}

/** The AI revision token (ADR 0032) — the exact value the Pyor app also
 * computes, so a session's aids cache-hit. It is the head SHA folded with a
 * content hash of the FULL working tree (committed HEAD + all uncommitted,
 * including untracked, minus gitignored), captured via a throwaway index so
 * the user's real index is untouched. Both sides MUST run this identical
 * sequence — a divergence silently misses the cache. Falls back to the head
 * SHA alone if the tree hash can't be taken. */
export function computeRevision(repo) {
  const headSha = git(['rev-parse', 'HEAD'], repo);
  try {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pyor-idx-'));
    const env = { ...process.env, GIT_INDEX_FILE: path.join(dir, 'index') };
    git(['read-tree', 'HEAD'], repo, env); // seed with committed state
    git(['add', '-A'], repo, env); // overlay every working-tree change
    const tree = git(['write-tree'], repo, env);
    fs.rmSync(dir, { recursive: true, force: true });
    return `${headSha}:${tree}`;
  } catch {
    return headSha;
  }
}

/** Build the `pyor://local-review` deep link. Extends ADR 0030 with the ADR
 * 0032 aids + session + title params, and the agent driving the session. Pure;
 * URLSearchParams encodes paths/branches. */
export function buildDeepLink({ path: repoPath, worktree, head, base, aids, session, title, agent }) {
  const q = new URLSearchParams({ path: repoPath, worktree: worktree ?? repoPath, head, base });
  if (aids) q.set('aids', aids);
  if (session) q.set('session', session);
  if (title) q.set('title', title);
  if (agent) q.set('agent', agent);
  // Pyor compares these with npm's latest and offers the update.
  q.set('cli', VERSION);
  q.set('install', installKind(fileURLToPath(import.meta.url)));
  return `pyor://local-review?${q.toString()}`;
}

/** How this copy was installed, read off its own path: decides the update command Pyor shows. */
export function installKind(scriptPath) {
  const p = scriptPath.replaceAll('\\', '/');
  if (p.includes('/.claude/plugins/')) return 'claude-plugin';
  if (p.includes('/.codex/')) return 'codex-plugin';
  if (p.includes('/_npx/')) return 'npx';
  return 'npm';
}

/** Adds the secret Pyor hands the agents it starts, so their reviews open without the folder prompt.
 * Applied when a link fires, not in `buildDeepLink`: built links are printed to the agent's transcript. */
export function withLinkToken(url, token = process.env.PYOR_LINK_TOKEN) {
  if (!token || !url.startsWith('pyor://local-review?')) return url;
  return `${url}&${new URLSearchParams({ token })}`;
}

/** Open a URL with the OS handler (fires the deep link → focuses/launches the
 * Pyor app). Cross-platform; quotes the `&`-laden URL on Windows so cmd does
 * not split it. */
export function openUrl(link) {
  const url = withLinkToken(link);
  const win = process.platform === 'win32';
  const opener = win
    ? { cmd: 'cmd', args: ['/c', 'start', '""', `"${url}"`] }
    : process.platform === 'darwin'
      ? { cmd: 'open', args: [url] }
      : { cmd: 'xdg-open', args: [url] };
  try {
    execFileSync(opener.cmd, opener.args, {
      windowsVerbatimArguments: win,
      stdio: 'ignore',
    });
  } catch (e) {
    // Node's own message quotes the arguments, token included.
    throw new Error(`${opener.cmd} failed (${e.code ?? e.status ?? e.signal})`);
  }
}

// Pyor's app keeps the same mapping in its shared/pyorCli.ts.
const UPDATE_COMMANDS = {
  'claude-plugin': 'claude plugin marketplace update pyor && claude plugin update pyor@pyor',
  npm: 'npm i -g pyor-review@latest',
};

/** True when `a` is a later x.y.z release than `b`. */
export function isNewer(a, b) {
  const parts = (v) => String(v).split('-')[0].split('.').map(Number);
  const [x, y] = [parts(a), parts(b)];
  const i = [0, 1, 2].find((k) => (x[k] ?? 0) !== (y[k] ?? 0));
  return i !== undefined && (x[i] ?? 0) > (y[i] ?? 0);
}

const skipPath = () => path.join(pyorDir(), 'cli-update-skip');

/** Stop offering `version`; a later release is offered again. */
export function skipUpdate(version) {
  fs.mkdirSync(pyorDir(), { recursive: true });
  fs.writeFileSync(skipPath(), version);
}

/** npm's newer release of pyor-review, unless the user skipped it, with the
 * command that updates this install (null: only the agent's plugin screen can).
 * Null when up to date or offline: it never holds up a review. */
export async function cliUpdate() {
  try {
    const res = await fetch('https://registry.npmjs.org/pyor-review/latest', {
      signal: AbortSignal.timeout(2000),
    });
    const latest = res.ok ? (await res.json()).version : null;
    const skipped = fs.existsSync(skipPath()) ? fs.readFileSync(skipPath(), 'utf8').trim() : null;
    if (!latest || !isNewer(latest, VERSION) || skipped === latest) return null;
    const install = installKind(fileURLToPath(import.meta.url));
    return { current: VERSION, latest, command: UPDATE_COMMANDS[install] ?? null };
  } catch {
    return null;
  }
}

/** PYOR_DIR overrides the channel root. Only the selftest sets it, so a test
 * run never touches the real queues sitting in a user's home. */
export function pyorDir() {
  return process.env.PYOR_DIR || path.join(os.homedir(), '.pyor');
}

export function reviewContextPath() {
  return path.join(pyorDir(), 'review-context.json');
}

/** The session nonce that keys the Send-to-Claude round-trip (ADR 0032).
 * DETERMINISTIC per review `(repo, head, base)` so re-running `prepare` returns
 * the SAME id — a parked `wait` stays valid across a re-prepare instead of being
 * orphaned on a dead session. Shaped as a canonical 8-4-4-4-12 uuid (the app's
 * deep-link parser requires exactly that; it doesn't check RFC version bits). */
export function computeSessionId(repo, head, base) {
  // `x` and `origin/x` are one review: the picked ref can change between runs.
  const name = base.replace(/^origin\//, '');
  const h = createHash('sha256').update(`${repo}\0${head}\0${name}`).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
}

/** Which repo and branch a session reviews, so `status` can find the review
 * from a folder above the repo, and which agent drives it. */
export function reviewPath(sessionId) {
  return path.join(pyorDir(), 'reviews', `${sessionId}.json`);
}

/** Keeps the owner the plugin's hook recorded: a re-open from the same Claude session must not drop it. */
export function recordReview({ session, repo, head, base, agent }) {
  let owner;
  try {
    owner = JSON.parse(fs.readFileSync(reviewPath(session), 'utf8')).owner;
  } catch {
    // first open
  }
  fs.mkdirSync(path.dirname(reviewPath(session)), { recursive: true });
  fs.writeFileSync(reviewPath(session), JSON.stringify({ session, repo, head, base, agent, owner }));
}

/** The base of the newest review opened on this branch, `--base` ones included. */
export function recordedBase(repo, head) {
  const dir = path.dirname(reviewPath('x'));
  const names = fs.existsSync(dir) ? fs.readdirSync(dir).filter((n) => n.endsWith('.json')) : [];
  return names
    .flatMap((name) => {
      try {
        const file = path.join(dir, name);
        const record = JSON.parse(fs.readFileSync(file, 'utf8'));
        const matches = record.repo === repo && record.head === head && record.base;
        return matches ? [{ base: record.base, at: fs.statSync(file).mtimeMs }] : [];
      } catch {
        return [];
      }
    })
    .sort((a, b) => b.at - a.at)[0]?.base;
}

export function reviewStatePath() {
  return path.join(pyorDir(), 'review-state.json');
}

/** What the app mirrors for the CLI: `{ pid, reviews: { <session>: { id, title, archivedAt } } }`.
 * Null when it never wrote one, or the file is unreadable. */
export function readReviewState() {
  try {
    return JSON.parse(fs.readFileSync(reviewStatePath(), 'utf8'));
  } catch {
    return null;
  }
}

/** The agent `open` named for this session, so its replies carry that name. */
export function recordedAgent(session) {
  try {
    return JSON.parse(fs.readFileSync(reviewPath(session), 'utf8')).agent;
  } catch {
    return undefined;
  }
}

export function inboxPath(sessionId) {
  return path.join(pyorDir(), 'inbox', `${sessionId}.json`);
}

/** The waiter lease: the pid of the one `wait` allowed to consume a channel,
 * `notes` (the inbox) or `votes` (panel vote requests). The newest wait on a
 * channel always takes it, so a stale one (its session closed, or the command
 * re-run) steps aside instead of competing. It outlives its wait on purpose:
 * `status` reads it as "this review was being listened to", and the app reads
 * the notes lease to show whether the session is listening. */
export function waiterPath(session, channel = 'notes') {
  return `${channel === 'votes' ? votePath(session) : inboxPath(session)}.waiter`;
}

/** A live wait on a channel (this session's, or another one's on the same
 * branch) already owns it: re-arming would only take it away from that wait. */
export function waiterAlive(session, channel = 'notes') {
  try {
    const pid = Number(fs.readFileSync(waiterPath(session, channel), 'utf8'));
    if (!Number.isInteger(pid) || pid <= 0) return false;
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
}

/** A panel vote Pyor asks of this session. It sits beside the inbox so it
 * never replaces a queued hand-off; `wait` claims it the same way. */
export function votePath(sessionId) {
  return path.join(pyorDir(), 'inbox', `${sessionId}.vote.json`);
}

/** The session's answer to that vote, which the app reads and removes. */
export function ballotPath(sessionId) {
  return path.join(pyorDir(), 'replies', `${sessionId}.ballot.json`);
}

/** Where `open` stages the aids hand-off for the app to read. Under ~/.pyor
 * (home-derived, so identical for the app and for a CLI whose TMPDIR a coding
 * harness has sandboxed) rather than os.tmpdir(), whose divergence made the
 * app's read gate silently reject the file. */
export function aidsPath(sessionId) {
  return path.join(pyorDir(), 'aids', `${sessionId}.json`);
}

/** The return leg of the round-trip: replies the agent writes back so the app
 * can render them on the reviewer's own notes. The agent appends, the app
 * drains. Mirrors `inboxPath` in the opposite direction. */
export function repliesPath(sessionId) {
  return path.join(pyorDir(), 'replies', `${sessionId}.json`);
}

/** Append one reply op to a session's queue, creating it on first write.
 *
 * Two hazards, both of which lose an answer silently:
 *   - the app drains by rename, so the write must land whole. Write a temp file
 *     and rename it into place, never edit the queue where it is read from.
 *   - the read-modify-write below is not atomic on its own, so two replies
 *     racing would drop one. A create-exclusive lock file serialises them.
 */
export function appendReplyOp(sessionId, op) {
  const file = repliesPath(sessionId);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const release = acquireLock(`${file}.lock`);
  try {
    let ops = [];
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (Array.isArray(parsed)) ops = parsed;
    } catch {
      // absent or malformed - start a fresh queue
    }
    ops.push(op);
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(ops, null, 2));
    fs.renameSync(tmp, file);
    return ops.length;
  } finally {
    release();
  }
}

/** Exclusive lock via create-if-absent, which is atomic on every platform we
 * run on. Spins briefly, then takes the lock anyway: a stale file from a killed
 * process must not wedge every future reply. */
export function acquireLock(lockPath, timeoutMs = 2000) {
  const started = Date.now();
  for (;;) {
    try {
      fs.closeSync(fs.openSync(lockPath, 'wx'));
      break;
    } catch {
      if (Date.now() - started >= timeoutMs) break;
      // Busy-wait: the critical section is one small read and write, so a
      // sleep primitive is not worth a dependency here.
    }
  }
  return () => fs.rmSync(lockPath, { force: true });
}

/** The value after `--name`. A bare flag token is never a value, so a missing
 * value cannot swallow the flag that follows it; text such as a `--body` that
 * starts with dashes still reads as text. */
export function flag(argv, name) {
  const i = argv.indexOf(`--${name}`);
  const value = i >= 0 ? argv[i + 1] : undefined;
  return value && /^--[a-z][a-z-]*$/.test(value) ? undefined : value;
}

/** Every value of a repeatable flag, each read the way `flag` reads one. */
export function flags(argv, name) {
  return argv.flatMap((token, i) => (token === `--${name}` ? [flag(argv.slice(i), name)] : [])).filter(Boolean);
}

export const INSTALL_URL = 'https://pyor.review/download';

/** Read + parse ~/.pyor/review-context.json, or null if absent/unreadable.
 * Its presence is the app's install + first-launch signal (ADR 0032). */
export function readReviewContext() {
  try {
    return JSON.parse(fs.readFileSync(reviewContextPath(), 'utf8'));
  } catch {
    return null;
  }
}

export { fs, os, path };
