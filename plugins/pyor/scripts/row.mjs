#!/usr/bin/env node
// Backs the review row above the Claude Code prompt (hooks/register.tsx).
//
//   row.mjs                          print the current branch's review state as JSON
//   row.mjs open                     open that review in Pyor
//   row.mjs archive --session <id>   archive it, and release its parked waits

import { strict as assert } from 'node:assert';
import {
  fs,
  os,
  path,
  buildDeepLink,
  computeSessionId,
  flag,
  openUrl,
  pyorDir,
  readReviewContext,
  readReviewState,
  recordedAgent,
  recordedBase,
  recordReview,
  resolveRepoHead,
  reviewBase,
  reviewPath,
  reviewStatePath,
  waiterAlive,
  waiterPath,
} from './lib.mjs';

// long enough for a cold app launch
const ARCHIVE_TIMEOUT_MS = 25_000;
const PR_BASE_TTL_MS = 5 * 60_000;

/** A state file written before the last boot names a pid the OS may have reused. */
function running(pid) {
  if (fs.statSync(reviewStatePath()).mtimeMs < Date.now() - os.uptime() * 1000) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
}

/** An app too old to write the state file leaves only what `open` recorded,
 * with the app's own fields unknown. */
function reviewStatus(session) {
  const state = readReviewState();
  const entry = state?.reviews?.[session];
  return {
    exists: state ? !!entry : fs.existsSync(reviewPath(session)),
    reviewId: entry?.id ?? null,
    title: entry?.title ?? null,
    archivedAt: entry?.archivedAt ?? null,
    listening: waiterAlive(session),
    appRunning: state ? running(state.pid) : null,
  };
}

/** The row polls, so the PR lookup behind `reviewBase` is asked once per TTL. */
function cachedBase(repo, head) {
  const file = path.join(pyorDir(), 'row-base', computeSessionId(repo, head, ''));
  const written = fs.statSync(file, { throwIfNoEntry: false })?.mtimeMs ?? 0;
  if (Date.now() - written < PR_BASE_TTL_MS) return fs.readFileSync(file, 'utf8');
  const base = reviewBase(repo, head, []);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, base);
  return base;
}

function current(cwd) {
  const { repo, head } = resolveRepoHead(cwd);
  const base = recordedBase(repo, head) ?? cachedBase(repo, head);
  return { repo, head, base, session: computeSessionId(repo, head, base) };
}

function row() {
  // no review context: Pyor was never launched here, so there is nothing to show
  if (!readReviewContext()) return { isRepo: false };
  let review;
  try {
    review = current(process.cwd());
  } catch {
    return { isRepo: false };
  }
  const { head, base, session } = review;
  return { isRepo: true, head, base, session, ...reviewStatus(session) };
}

function open() {
  const { repo, head, base, session } = current(process.cwd());
  // no aids: the app already took the hand-off, and a leftover progress file reads as a running panel
  openUrl(
    buildDeepLink({
      path: repo,
      head,
      base,
      session,
      title: reviewStatus(session).title ?? undefined,
      agent: recordedAgent(session) ?? 'claude',
    }),
  );
}

/** A wait whose lease names another pid steps aside as `superseded`. The record
 * stays, so an unarchived review can be listened to again. */
function release(session) {
  ['notes', 'votes']
    .map((channel) => waiterPath(session, channel))
    .filter((file) => fs.existsSync(file))
    .forEach((file) => fs.writeFileSync(file, '0'));
}

/** The session's entry once `id` is no longer its open review; null on timeout. */
async function archived(session, id, deadline) {
  const state = readReviewState();
  const entry = state?.reviews?.[session];
  if (state && (entry?.id !== id || entry.archivedAt)) return { entry };
  if (Date.now() >= deadline) return null;
  await new Promise((r) => setTimeout(r, 250));
  return archived(session, id, deadline);
}

/** Holds until the app records it: a sent link is not an archived review. */
async function archive(session, send = openUrl, timeoutMs = ARCHIVE_TIMEOUT_MS) {
  const id = readReviewState()?.reviews?.[session]?.id;
  if (!id) throw new Error('Pyor has no review to archive for this branch.');
  send(`pyor://local-review-archive?${new URLSearchParams({ id })}`);
  const after = await archived(session, id, Date.now() + timeoutMs);
  if (!after) throw new Error('Pyor has not confirmed it yet. Check the app.');
  // another open review on the same session keeps its listeners
  if (!after.entry || after.entry.archivedAt) release(session);
}

async function selftest() {
  const realDir = process.env.PYOR_DIR;
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'pyor-row-'));
  process.env.PYOR_DIR = sandbox;
  try {
    const session = computeSessionId('/selftest', 'b/row', 'main');
    const write = (file, text) => {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, text);
    };
    const stateFile = path.join(sandbox, 'review-state.json');
    const save = (entry, pid = process.pid) => write(stateFile, JSON.stringify({ pid, reviews: { [session]: entry } }));
    assert.equal(reviewStatus(session).exists, false);
    write(reviewPath(session), '{}');
    assert.deepEqual(
      [reviewStatus(session).exists, reviewStatus(session).appRunning],
      [true, null],
      'with no state file, the record from `open` stands in',
    );
    save({ id: 'r1', title: 'T' });
    write(waiterPath(session), String(process.pid));
    assert.deepEqual(reviewStatus(session), {
      exists: true,
      reviewId: 'r1',
      title: 'T',
      archivedAt: null,
      listening: true,
      appRunning: true,
    });
    save({ id: 'r1' }, 2 ** 31 - 1);
    assert.equal(reviewStatus(session).appRunning, false);
    await assert.rejects(archive(session, () => {}, 0), /not confirmed/);
    assert.equal(reviewStatus(session).listening, true, 'an unconfirmed archive leaves the wait parked');
    const sent = [];
    await archive(session, (url) => {
      sent.push(url);
      save({ id: 'r1', archivedAt: 'now' });
    });
    assert.deepEqual(sent, ['pyor://local-review-archive?id=r1']);
    assert.equal(reviewStatus(session).listening, false);
    assert.equal(fs.readFileSync(waiterPath(session), 'utf8'), '0');
    assert.equal(fs.existsSync(reviewPath(session)), true, 'an unarchived review can be re-armed');
    save({ id: 'r2' });
    write(waiterPath(session), String(process.pid));
    await archive(session, () => save({ id: 'r1b' }));
    assert.equal(reviewStatus(session).listening, true, 'another open review keeps its wait');
    save({ id: 'r1' });
    fs.utimesSync(stateFile, new Date(0), new Date(0));
    assert.equal(reviewStatus(session).appRunning, false, 'a state file from before boot');
    recordReview({ session, repo: '/selftest', head: 'b/row', base: 'origin/parent' });
    assert.equal(recordedBase('/selftest', 'b/row'), 'origin/parent');
    assert.equal(recordedBase('/selftest', 'b/other'), undefined);
  } finally {
    if (realDir === undefined) delete process.env.PYOR_DIR;
    else process.env.PYOR_DIR = realDir;
    fs.rmSync(sandbox, { recursive: true, force: true });
  }
  console.log('selftest ok');
}

const argv = process.argv.slice(2);
try {
  if (argv[0] === '--selftest') await selftest();
  else if (argv[0] === 'open') open();
  else if (argv[0] === 'archive') await archive(flag(argv, 'session'));
  else console.log(JSON.stringify(row()));
} catch (e) {
  console.error(e.message);
  process.exitCode = 1;
}
