#!/usr/bin/env node
// /pyor:ai-review (ADR 0032) — mechanical primitives for the AI variant of the
// local-review command. The *analysis* (grouping + hints) is authored by the
// Claude Code session itself; this script only does the deterministic parts:
//
//   prepare  → resolve repo/head/base + revision token + a session nonce, and
//              hand back the review-context (base prompt + settings) the app
//              exported. Exits early if the app isn't installed/launched.
//   open     → fire the pyor://local-review deep link carrying the aids file +
//              the session nonce, launching/focusing Pyor. Without --aids it
//              opens at once on a live progress file the app follows.
//   progress → stream a reviewer's hints into that live file, or mark the
//              review failed, while the panel is still working.
//   wait     → park, polling ~/.pyor/inbox/<session>.json for the comments the
//              reviewer sends back, and print them once they arrive.
//              `--votes` parks for a panel vote request Pyor asks of the
//              session instead; plain `wait` takes those too until a
//              `--votes` listener has been parked on the review.
//   ballot   → answer that vote request.
//   status   → which of this branch's reviews are missing a listener, so a new
//              or compacted session can re-arm (the SessionStart hook), and
//              whether notes sit unclaimed (the UserPromptSubmit hook).
//   own      → PreToolUse/PostToolUse hook: record the Claude session that runs
//              `open` or `wait` on a review as its owner, so the hooks above
//              speak only to it.
//
// The agent orchestrates: prepare → open → wait (parked in the background) →
// (generate aids, progress after each reviewer) → open --aids. See
// claude-commands/review.md.

import { strict as assert } from 'node:assert';
import {
  fs,
  os,
  path,
  git,
  resolveRepoHead,
  reviewBase,
  computeRevision,
  computeSessionId,
  buildDeepLink,
  openUrl,
  INSTALL_URL,
  readReviewContext,
  reviewContextPath,
  inboxPath,
  votePath,
  ballotPath,
  aidsPath,
  appendReplyOp,
  repliesPath,
  acquireLock,
  recordReview,
  reviewPath,
  flag,
  flags,
  cliUpdate,
  isNewer,
  skipUpdate,
  recordedAgent,
  waiterPath,
  waiterAlive,
  readReviewState,
} from './lib.mjs';
import { randomUUID } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';


function out(obj) {
  process.stdout.write(JSON.stringify(obj) + '\n');
}


async function prepare(argv) {
  let repo, head, base;
  try {
    ({ repo, head } = resolveRepoHead(process.cwd()));
    base = reviewBase(repo, head, argv);
  } catch (e) {
    out({ ok: false, error: e.message });
    process.exitCode = 1;
    return;
  }
  const context = readReviewContext();
  if (!context) {
    // Absent file = Pyor not installed, or installed but never launched. The
    // agent asks the user to install from INSTALL_URL and to
    // launch Pyor once, then re-runs prepare.
    out({
      ok: false,
      contextPresent: false,
      installUrl: INSTALL_URL,
      contextPath: reviewContextPath(),
    });
    return;
  }
  const intent = flag(argv, 'intent') ?? context.defaultIntent ?? 'importance';
  out({
    ok: true,
    contextPresent: true,
    sessionId: computeSessionId(repo, head, base),
    repo,
    head,
    base,
    revision: computeRevision(repo),
    basePromptVersion: context.basePromptVersion,
    intent,
    customText: flag(argv, 'custom'),
    context,
    update: await cliUpdate(),
  });
}

/** Stop offering one pyor-cli release: `skip-update <version>`. */
function skipUpdateCmd(argv) {
  const version = argv[1];
  if (!version || !/^\d+\.\d+\.\d+/.test(version)) {
    out({ ok: false, error: 'skip-update needs a version, like 0.11.0' });
    process.exitCode = 1;
    return;
  }
  skipUpdate(version);
  out({ ok: true, skipped: version });
}

function open(argv) {
  const aidsIn = flag(argv, 'aids');
  const session = flag(argv, 'session');
  const repo = flag(argv, 'repo');
  const head = flag(argv, 'head');
  const base = flag(argv, 'base');
  const title = flag(argv, 'title');
  const agent = flag(argv, 'agent');
  if (!session || !repo || !head || !base) {
    out({ ok: false, error: 'open needs --session --repo --head --base' });
    process.exitCode = 1;
    return;
  }
  // Re-materialize the agent's aids under ~/.pyor (the app's read gate trusts
  // that dir). Do NOT stage in os.tmpdir(): a coding harness that sandboxes
  // TMPDIR gives this CLI a different os.tmpdir() than the app's, so the app
  // silently rejects the file and the review opens with no grouping/hints.
  // ~/.pyor is home-derived, so both sides agree. Parse first to fail loudly on
  // malformed aids instead of in the app.
  const aids = aidsPath(session);
  try {
    const raw = aidsIn ? fs.readFileSync(aidsIn, 'utf8') : JSON.stringify({ progress: {} });
    JSON.parse(raw);
    withAidsLock(session, () => writeAids(session, raw));
  } catch (e) {
    out({ ok: false, error: `Unreadable or invalid aids file: ${e.message}` });
    process.exitCode = 1;
    return;
  }
  const url = buildDeepLink({ path: repo, head, base, aids, session, title, agent });
  try {
    recordReview({ session, repo, head, base, agent });
    openUrl(url);
    out({ ok: true, url });
  } catch (e) {
    out({ ok: false, error: `Could not open Pyor: ${e.message}` });
    process.exitCode = 1;
  }
}

/** Reviewers finish together, so their `progress` calls race each other and
 * the final `open --aids`: every read-modify-write of the file holds this. */
function withAidsLock(session, fn) {
  const release = acquireLock(`${aidsPath(session)}.lock`);
  try {
    return fn();
  } finally {
    release();
  }
}

/** Write the aids file whole: the app polls it while the panel works. */
function writeAids(session, raw) {
  const file = aidsPath(session);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, raw);
  fs.renameSync(tmp, file);
}

/** Add one reviewer's hints to the live progress file, or mark it failed. A
 * finished hand-off already on file wins: progress never overwrites it. */
function progress(argv) {
  const session = flag(argv, 'session');
  const hintsIn = flag(argv, 'hints');
  const failed = flag(argv, 'failed');
  if (!session || (!hintsIn && !failed)) {
    out({ ok: false, error: 'progress needs --session and --hints or --failed' });
    process.exitCode = 1;
    return;
  }
  try {
    const added = hintsIn ? readHints(hintsIn) : [];
    const result = withAidsLock(session, () => {
      let current = {};
      try {
        current = JSON.parse(fs.readFileSync(aidsPath(session), 'utf8'));
      } catch {
        // no live file yet: start one
      }
      if (current.revision) return { ok: true, status: 'finished' };
      const live = current.progress ?? {};
      const hints = [...(live.hints ?? []), ...added];
      writeAids(session, JSON.stringify({ progress: { ...live, hints, ...(failed ? { failed } : {}) } }));
      return { ok: true, hints: hints.length };
    });
    out(result);
  } catch (e) {
    out({ ok: false, error: `Could not record progress: ${e.message}` });
    process.exitCode = 1;
  }
}

/** A reviewer's output must be `{ "hints": [...] }`; anything else is a mistake
 * worth failing on rather than recording nothing and reporting ok. */
function readHints(file) {
  const hints = JSON.parse(fs.readFileSync(file, 'utf8')).hints;
  if (!Array.isArray(hints)) throw new Error(`${file} is not shaped { "hints": [...] }`);
  return hints;
}

async function wait(argv) {
  const session = flag(argv, 'session');
  if (!session) {
    out({ ok: false, error: 'wait needs --session' });
    process.exitCode = 1;
    return;
  }
  // Meant to run as a BACKGROUND command (see review.md step 5): it blocks until
  // the user clicks "Send to Claude", then exits with the feedback — the
  // harness's task-completion notification IS the push that wakes the agent, no
  // babysitting.
  //
  // Plain `wait` leaves votes to a `--votes` listener that ran recently: a vote must not end the notes wait.
  //
  // Waits with NO deadline by default. A review is read on human time: a
  // deadline only ever fired on a reviewer who was still reading, and its exit
  // relied on the agent noticing `pending` and re-arming, which is exactly the
  // step that got skipped. Pass `--timeout <seconds>` for a bounded wait (0 also
  // means no limit). The poll idles at one `stat` per interval, and the process
  // dies with the shell that owns it.
  const timeoutMs = parseTimeout(flag(argv, 'timeout'));
  const channel = argv.includes('--votes') ? 'votes' : 'notes';
  const started = Date.now();
  // Pyor reads a parked notes wait as "the session is done with what it took".
  const unanswered = channel === 'notes' ? takeOwed(session) : [];
  if (unanswered.length > 0) {
    out({ ok: true, status: 'unanswered', comments: unanswered });
    return;
  }
  claimWaiter(session, channel);
  for (;;) {
    // One consumer per channel. A wait parked earlier (a re-run, or another
    // session on the same branch: the id is deterministic) would otherwise
    // swallow the next payload and the reviewer's note would reach nobody.
    if (!waiterIsMine(session, channel)) {
      out({ ok: true, status: 'superseded' });
      return;
    }
    touchWaiter(session, channel);
    const takesVotes = channel === 'votes' || !voteListenerRecent(session);
    const result = (takesVotes && takeVote(session)) || (channel === 'notes' && takeNotes(session));
    if (result) {
      out({ ok: true, ...result });
      return;
    }
    if (timeoutMs > 0 && Date.now() - started >= timeoutMs) {
      out({ ok: true, status: 'pending' });
      return;
    }
    await new Promise((r) => setTimeout(r, pollDelay(Date.now() - started)));
  }
}

function takeVote(session) {
  const vote = openVote(session, claim(votePath(session)));
  return vote ? { status: 'vote', vote } : undefined;
}

function takeNotes(session) {
  // Claim by rename before reading. The app writes the inbox atomically, but
  // read-then-delete still lets a second delivery land between the two and
  // be removed unread. Renaming takes the payload out of the path the app
  // publishes to, so the next one starts a fresh file.
  const file = inboxPath(session);
  const claimed = `${file}.claimed`;
  try {
    fs.renameSync(file, claimed);
  } catch {
    // nothing queued yet
  }
  let feedback;
  try {
    feedback = JSON.parse(fs.readFileSync(claimed, 'utf8'));
    fs.rmSync(claimed, { force: true });
  } catch {
    // not there, or unreadable: leave a corrupt claim behind rather than
    // dropping feedback that exists nowhere else.
    if (fs.existsSync(claimed)) {
      fs.renameSync(claimed, `${file}.corrupt`);
    }
    return undefined;
  }
  try {
    // Pyor reads a stamp newer than the lease as "the session is on these notes".
    fs.writeFileSync(`${file}.taken`, '');
  } catch {
    // the stamp only sharpens Pyor's status row
  }
  writeOwed(session, unansweredNotes(feedback));
  return { status: 'received', feedback };
}

const owedPath = (session) => `${inboxPath(session)}.owed`;

/** The notes in a hand-off whose last word is not the agent's: id and that word. */
function unansweredNotes(feedback) {
  try {
    return JSON.parse(feedback.commentsJson)
      .comments.filter((c) => c.replies?.at(-1)?.authoredBy !== 'agent')
      .map((c) => ({ id: c.id, body: c.replies?.at(-1)?.body ?? c.body }));
  } catch {
    return [];
  }
}

function readOwed(session) {
  try {
    return JSON.parse(fs.readFileSync(owedPath(session), 'utf8'));
  } catch {
    return [];
  }
}

function writeOwed(session, notes) {
  try {
    fs.writeFileSync(owedPath(session), JSON.stringify(notes));
  } catch {
    // only costs the reminder to reply
  }
}

/** Cleared as it is read, so a wait refuses once: a note left unanswered on purpose cannot block it. */
function takeOwed(session) {
  const owed = readOwed(session);
  fs.rmSync(owedPath(session), { force: true });
  return owed;
}

/** A claimed vote request, kept open with the indexes it asks about so `ballot`
 * can refuse an incomplete ballot. A malformed request is dropped: the app then
 * counts the session as sitting the vote out. */
function openVote(session, request) {
  const vote = request?.vote;
  const targets = typeof vote?.ask === 'string' && vote.ask.match(/<vote-on>(\[[\d,\s]*\])<\/vote-on>/);
  if (typeof vote?.id !== 'string' || !targets) return undefined;
  const open = openVotePath(session);
  fs.mkdirSync(path.dirname(open), { recursive: true });
  fs.writeFileSync(open, JSON.stringify({ id: vote.id, targets: JSON.parse(targets[1]) }));
  return vote;
}

const openVotePath = (session) => `${ballotPath(session)}.open`;

/** Why `votes` does not answer `open`, or undefined when it does: one vote on each listed index and no other. */
function ballotProblem(votes, open) {
  const indexes = votes.map((v) => v.index);
  const missing = open.targets.filter((t) => !indexes.includes(t));
  const extra = indexes.filter((i, n) => !open.targets.includes(i) || indexes.indexOf(i) !== n);
  const badDuplicate = votes.find((v) => v.vote === 'DUPLICATE' && (!Number.isInteger(v.duplicateOf) || v.duplicateOf === v.index));
  if (missing.length) return `no vote on index ${missing.join(', ')}`;
  if (extra.length) return `index ${[...new Set(extra)].join(', ')} is not in <vote-on> or is voted twice`;
  if (badDuplicate) return `index ${badDuplicate.index} is DUPLICATE without the integer duplicateOf of another finding`;
  return undefined;
}

/** Take a file the app publishes by renaming it out of its path, then read it.
 * Undefined when nothing is there; null when what was there did not parse. */
function claim(file) {
  const claimed = `${file}.claimed`;
  try {
    fs.renameSync(file, claimed);
  } catch {
    return undefined;
  }
  try {
    return JSON.parse(fs.readFileSync(claimed, 'utf8'));
  } catch {
    return null;
  } finally {
    fs.rmSync(claimed, { force: true });
  }
}

/** Answer a panel vote: `ballot --session <id> --vote <request id> --votes
 * <file>`, the file shaped `{ "votes": [...] }` (a file, as `progress --hints`
 * takes: inline JSON trips the agent's shell checks). Each vote is
 * `{ index, vote: AGREE|DISAGREE|DUPLICATE, duplicateOf, comment }`. */
function ballot(argv) {
  const session = flag(argv, 'session');
  const id = flag(argv, 'vote');
  const file = flag(argv, 'votes');
  if (!session || !id || !file) {
    out({ ok: false, error: 'ballot needs --session, --vote and --votes <file>' });
    process.exitCode = 1;
    return;
  }
  let votes;
  try {
    votes = JSON.parse(fs.readFileSync(file, 'utf8')).votes;
    assert.ok(Array.isArray(votes), 'expected { "votes": [...] }');
    votes.forEach((v) => {
      assert.ok(Number.isInteger(v.index), 'each vote needs an integer index');
      assert.ok(['AGREE', 'DISAGREE', 'DUPLICATE'].includes(v.vote), 'vote is AGREE, DISAGREE or DUPLICATE');
    });
  } catch (e) {
    out({ ok: false, error: `Unreadable ballot: ${e.message}` });
    process.exitCode = 1;
    return;
  }
  let open;
  try {
    open = JSON.parse(fs.readFileSync(openVotePath(session), 'utf8'));
  } catch {
    open = null;
  }
  if (open?.id !== id) {
    out({ ok: false, error: `Vote ${id} is no longer open: Pyor went on without it. Re-park the listener that returned it.` });
    process.exitCode = 1;
    return;
  }
  const problem = ballotProblem(votes, open);
  if (problem) {
    out({ ok: false, error: `Ballot not sent: ${problem}. Fix the file and run ballot again.` });
    process.exitCode = 1;
    return;
  }
  const normalized = votes.map((v) => ({
    index: v.index,
    vote: v.vote,
    duplicateOf: Number.isInteger(v.duplicateOf) ? v.duplicateOf : null,
    comment: typeof v.comment === 'string' ? v.comment : '',
  }));
  const dest = ballotPath(session);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  const tmp = `${dest}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ id, votes: normalized }));
  fs.renameSync(tmp, dest);
  fs.rmSync(openVotePath(session), { force: true });
  out({ ok: true, votes: normalized.length });
}

const CHANNELS = ['notes', 'votes'];

function claimWaiter(session, channel) {
  fs.mkdirSync(path.dirname(waiterPath(session, channel)), { recursive: true });
  fs.writeFileSync(waiterPath(session, channel), String(process.pid));
}

/** The lease's mtime is when this review was last listened to: `status` ages
 * it from there, so a wait parked for days still counts as recent. */
function touchWaiter(session, channel) {
  const now = new Date();
  try {
    fs.utimesSync(waiterPath(session, channel), now, now);
  } catch {
    // lease gone: the next claim recreates it
  }
}

/** A missing or half-written lease reads as still ours: only another pid on
 * file means a newer wait took over. */
function waiterIsMine(session, channel) {
  try {
    const pid = Number(fs.readFileSync(waiterPath(session, channel), 'utf8'));
    return Number.isNaN(pid) || pid === process.pid;
  } catch {
    return true;
  }
}

const OPEN_REVIEW_MS = 7 * 24 * 60 * 60_000;
const VOTE_LISTENER_GRACE_MS = 30 * 60_000;

/** A `--votes` listener is parked, or polled within the grace an agent takes to ballot and re-park it. */
function voteListenerRecent(session) {
  if (waiterAlive(session, 'votes')) return true;
  const stat = fs.statSync(waiterPath(session, 'votes'), { throwIfNoEntry: false });
  return stat != null && Date.now() - stat.mtimeMs < VOTE_LISTENER_GRACE_MS;
}

/** Reviews needing a wait: the checked-out branch's, plus any in repos below the cwd.
 * `--hook` prints SessionStart context and `--prompt-hook` UserPromptSubmit
 * context, each scoped to the Claude session named in the hook's stdin, or
 * nothing when there is none. */
function status(argv) {
  const hook = argv.includes('--hook') ? 'start' : argv.includes('--prompt-hook') ? 'prompt' : undefined;
  const input = hook ? hookInput() : {};
  const asker = input.session_id;
  const reviews = openReviews(process.cwd(), asker);
  if (!hook) {
    out({ ok: true, reviews });
    return;
  }
  const script = process.argv[1];
  const rearm = (r, channel) => `\`node "${script}" wait --session ${r.session}${channel === 'votes' ? ' --votes' : ''}\``;
  const stranded = (r) => r.notesWaiting && r.rearm.includes('notes');
  if (hook === 'prompt') {
    const mine = reviews.filter((r) => stranded(r) && r.owner != null && r.owner === asker);
    if (mine.length === 0) return;
    const lines = mine.map((r) => `- ${r.repo} on ${r.head}: ${rearm(r, 'notes')}`);
    process.stdout.write(
      `Pyor reviewer notes are waiting with nothing listening:\n${lines.join('\n')}\n` +
        'Before anything else, run each command as its own background command. It returns the notes at once: ' +
        'handle them as /pyor:review steps 5 and 6 describe (answer each with `reply`, then park a fresh `wait`), ' +
        'then go on with this prompt. Do not mention the listeners to the user unless one fails.\n',
    );
    return;
  }
  const resumed = input.source === 'resume' || input.source === 'compact';
  const mine = resumed ? reviews.filter((r) => r.owner == null || r.owner === asker) : [];
  const left = reviews.filter((r) => !mine.includes(r) && r.onBranch && stranded(r));
  process.stdout.write(
    left
      .map((r) => `Pyor: reviewer notes are waiting on the review of ${r.head} (session ${r.session}). The user can ask this session to pick that review up.\n`)
      .join(''),
  );
  if (mine.length === 0) return;
  const lines = mine.map(
    (r) =>
      `- ${r.session}: ${r.repo} on ${r.head}${r.notesWaiting ? ', reviewer notes waiting' : ''}. ` +
      `Re-arm: ${r.rearm.map((c) => rearm(r, c)).join(' and ')}`,
  );
  process.stdout.write(
    `Pyor reviews still open with a listener missing:\n${lines.join('\n')}\n` +
      'Before anything else, run each re-arm command as its own background command, then handle what it ' +
      'returns as /pyor:review steps 5 and 6 describe (answer each note with `reply`, ballot each vote, then ' +
      're-park the listener that returned). Do not mention the listeners to the user unless one fails.\n',
  );
}

/** Claude Code pipes hook input as JSON on stdin; a hand-run status has none. */
function hookInput() {
  if (process.stdin.isTTY) return {};
  try {
    return JSON.parse(fs.readFileSync(0, 'utf8'));
  } catch {
    return {};
  }
}

// One shell command: the span to `--session` stops at `;`, `&` or `|` and at a newline that isn't a continuation.
const OWNING_COMMAND = /pyor-(?:ai-)?review(?:\.mjs)?(?:@\S+)?["']?\s+(?:open|wait)\b(?:[^;&|\n\\]|\\[\s\S])*?--session[=\s]+["']?([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})/g;

/** PreToolUse and PostToolUse on Bash: the Claude session that runs `open` or
 * `wait` on a review owns it, so only that session is told to re-arm it or claim its notes. */
function own() {
  const { session_id: owner, tool_input: toolInput } = hookInput();
  const command = toolInput?.command;
  if (typeof owner !== 'string' || typeof command !== 'string') return;
  for (const [, session] of command.matchAll(OWNING_COMMAND)) setOwner(session, owner);
}

function setOwner(session, owner) {
  try {
    const record = JSON.parse(fs.readFileSync(reviewPath(session), 'utf8'));
    if (record.owner === owner) return;
    fs.writeFileSync(reviewPath(session), JSON.stringify({ ...record, owner }));
  } catch {
    // no record (the review was never opened from this machine): nothing to own
  }
}

/** Reviews below the cwd, as the session `asker` sees them. `onBranch` marks
 * the checked-out branch's own review. */
function openReviews(cwd, asker) {
  const root = realpathOr(cwd);
  const here = checkoutOf(cwd);
  const state = readReviewState();
  return listReviews()
    .filter((r) => !state?.reviews?.[r.session]?.archivedAt)
    .filter((r) =>
      r.repo === here?.repo ? !here.head || r.head === here.head : r.repo.startsWith(root + path.sep),
    )
    .map((r) => ({ ...r, onBranch: r.repo === here?.repo && here.head != null, ...reviewState(r.session, { owner: r.owner, asker }) }))
    .filter((r) => r.open)
    .map(({ open, ...r }) => r);
}

/** The cwd's repo, and its branch unless HEAD is detached (mid-rebase). */
function checkoutOf(cwd) {
  try {
    const repo = git(['rev-parse', '--show-toplevel'], cwd);
    const head = git(['rev-parse', '--abbrev-ref', 'HEAD'], repo);
    return { repo, head: head === 'HEAD' ? undefined : head };
  } catch {
    return undefined;
  }
}

/** Recorded reviews, pruning those idle a week with nothing listening or waiting. */
function listReviews() {
  const dir = path.dirname(reviewPath('x'));
  const names = fs.existsSync(dir) ? fs.readdirSync(dir).filter((n) => n.endsWith('.json')) : [];
  return names.flatMap((name) => {
    const file = path.join(dir, name);
    try {
      const { session, repo, head, owner } = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (!session || !repo) return [];
      const { notesWaiting, recent } = reviewState(session);
      if (CHANNELS.some((c) => waiterAlive(session, c)) || notesWaiting || recent) return [{ session, repo, head, owner }];
      fs.rmSync(file, { force: true });
      return [];
    } catch {
      return [];
    }
  });
}

function realpathOr(p) {
  try {
    return fs.realpathSync(p);
  } catch {
    return p;
  }
}

/** Open = a listener (`notes` or `votes`) is missing, and notes wait in the
 * inbox, or the review saw activity (opened, or a wait listening) within the
 * last week and `asker` owns it. A review with no owner recorded counts as
 * anyone's. `rearm` names the missing listeners. The app never says a review
 * closed, so age is the only end. */
function reviewState(session, { owner, asker } = {}) {
  const notesWaiting = fs.existsSync(inboxPath(session));
  const recent = [...CHANNELS.map((c) => waiterPath(session, c)), reviewPath(session), aidsPath(session)].some((file) => {
    const stat = fs.statSync(file, { throwIfNoEntry: false });
    return stat != null && Date.now() - stat.mtimeMs < OPEN_REVIEW_MS;
  });
  const rearm = CHANNELS.filter((c) => !waiterAlive(session, c));
  const open = rearm.length > 0 && (notesWaiting || (recent && (owner == null || owner === asker)));
  return { open, notesWaiting, recent, rearm };
}

/** Minutes of waiting hinge on this, so anything that is not a finite positive
 * number means "no deadline" only when it was omitted. Junk is rejected loudly
 * rather than silently becoming an endless wait. */
function parseTimeout(raw) {
  if (raw == null) return 0;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) {
    out({ ok: false, error: `--timeout must be a non-negative number, got ${raw}` });
    process.exit(1);
  }
  return n * 1000;
}

/** Poll cadence: snappy while the reviewer is likely mid-read, relaxed once the
 * wait is measured in hours. Bounded either way — the reviewer's click still
 * lands within a few seconds. */
function pollDelay(elapsedMs) {
  return elapsedMs < 10 * 60_000 ? 1500 : 5000;
}

/** The one hint of the last hand-off that `ref` names, by title, `path:line`, or both.
 * Throws with the hints to choose from: a reply that names none would be lost. */
function stagedHint(session, ref) {
  let aids = {};
  try {
    aids = JSON.parse(fs.readFileSync(aidsPath(session), 'utf8'));
  } catch {
    // no hand-off yet: nothing to match
  }
  const hints = aids.hints?.hints ?? aids.progress?.hints ?? [];
  const at = (h) => `${h.path}:${h.line}`;
  const same = (title) => title?.trim().toLowerCase() === ref.trim().toLowerCase();
  const found = hints.filter((h) => [at(h), `${at(h)} ${h.title}`].includes(ref) || same(h.title));
  if (found.length === 1) return found[0];
  const listed = (found.length ? found : hints).map((h) => `${at(h)} ${h.title}`).join('; ');
  throw new Error(`${found.length ? 'Several hints match' : 'No hint matches'} "${ref}". Pass one of these. ${listed || 'This session has handed off no hints'}`);
}

/** Answer one note the reviewer left, or one hint this session raised (Pyor
 * opens a note for it when there is none): a reply rendered under it in Pyor,
 * and/or the addressed flag that retires it from the next hand-off.
 *
 * `--body -` (or an omitted `--body` on a pipe) reads the reply from stdin, so
 * a multi-paragraph markdown answer doesn't have to survive shell quoting. */
function reply(argv) {
  const session = flag(argv, 'session');
  const commentId = flag(argv, 'comment');
  const hintRef = flag(argv, 'hint');
  if (!session || !commentId === !hintRef) {
    out({ ok: false, error: 'reply needs --session and one of --comment or --hint' });
    process.exitCode = 1;
    return;
  }
  const bodyFlag = flag(argv, 'body');
  const body =
    bodyFlag && bodyFlag !== '-'
      ? bodyFlag
      : readStdin();
  const addressed = argv.includes('--addressed');
  if (!body && !addressed) {
    out({ ok: false, error: 'reply needs a --body, --addressed, or both' });
    process.exitCode = 1;
    return;
  }
  const suggestions = flags(argv, 'suggest');
  try {
    const queued = appendReplyOp(session, {
      id: randomUUID(),
      ...(hintRef ? { hint: stagedHint(session, hintRef) } : { commentId }),
      body: body || null,
      addressed,
      ...(suggestions.length > 0 ? { suggestions } : {}),
      author: flag(argv, 'author') ?? recordedAgent(session) ?? 'claude',
      createdAt: new Date().toISOString(),
    });
    writeOwed(session, readOwed(session).filter((n) => n.id !== commentId));
    out({ ok: true, queued, file: repliesPath(session) });
  } catch (e) {
    out({ ok: false, error: `Could not queue the reply: ${e.message}` });
    process.exitCode = 1;
  }
}

/** Empty on a terminal — a bare `--addressed` with no pipe must not hang
 * waiting for input that is never coming. */
function readStdin() {
  if (process.stdin.isTTY) return '';
  try {
    return fs.readFileSync(0, 'utf8').trim();
  } catch {
    return '';
  }
}

async function selftest() {
  const url = buildDeepLink({
    path: '/r',
    head: 'b/x',
    base: 'main',
    aids: '/tmp/a.json',
    session: 'abc',
    agent: 'codex',
  });
  const u = new URL(url);
  assert.equal(u.searchParams.get('path'), '/r');
  assert.equal(u.searchParams.get('aids'), '/tmp/a.json');
  assert.equal(u.searchParams.get('session'), 'abc');
  assert.equal(u.searchParams.get('agent'), 'codex');
  // computeRevision against this very repo returns "<sha>:<tree>".
  const rev = computeRevision(process.cwd());
  assert.match(rev, /^[0-9a-f]{7,40}(:[0-9a-f]{7,40})?$/i);
  // Session id: stable per review (so a re-prepare keeps a parked wait valid),
  // varies by review, and matches the app's strict 8-4-4-4-12 deep-link parser.
  const s = computeSessionId('/r', 'b/x', 'main');
  assert.equal(s, computeSessionId('/r', 'b/x', 'main'));
  assert.notEqual(s, computeSessionId('/r', 'b/y', 'main'));
  assert.match(s, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  // Aids stage under ~/.pyor/aids (home-derived), not os.tmpdir() — so the app's
  // read gate accepts it even when a coding harness sandboxes TMPDIR.
  assert.ok(aidsPath('abc').endsWith(path.join('.pyor', 'aids', 'abc.json')));
  // A missing value reads as missing, not as the next flag.
  assert.equal(flag(['--session', '--hints', 'f'], 'session'), undefined);
  assert.equal(flag(['--body', '-'], 'body'), '-');
  assert.equal(flag(['--body', '--- see below'], 'body'), '--- see below');
  assert.deepEqual(flags(['--suggest', 'Rename it', '--suggest', 'Keep it'], 'suggest'), [
    'Rename it',
    'Keep it',
  ]);
  assert.deepEqual(flags(['--suggest', '--addressed'], 'suggest'), []);
  assert.equal(isNewer('0.10.0', '0.9.0'), true);
  assert.equal(isNewer('0.9.0', '0.10.0'), false);
  assert.equal(isNewer('0.10.0', '0.10.0'), false);
  assert.equal(isNewer('1.0.0', '0.99.9'), true);
  // wait holds with no deadline unless one is asked for; junk is rejected.
  assert.equal(parseTimeout(undefined), 0);
  assert.equal(parseTimeout('90'), 90_000);
  // Everything below writes to the channel root, so point it at a throwaway
  // and put it back: a test run must never touch a real user's queues.
  const realDir = process.env.PYOR_DIR;
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'pyor-selftest-'));
  process.env.PYOR_DIR = sandbox;
  try {
    // Reply ops queue under <root>/replies and accumulate in write order.
    const rs = computeSessionId('/selftest', 'b/replies', 'main');
    appendReplyOp(rs, { id: '1', commentId: 'c1', body: 'first', addressed: false });
    assert.equal(appendReplyOp(rs, { id: '2', commentId: 'c1', addressed: true }), 2);
    const queued = JSON.parse(fs.readFileSync(repliesPath(rs), 'utf8'));
    assert.deepEqual(queued.map((o) => o.id), ['1', '2']);
    // The newest waiter owns the session; an earlier one sees itself replaced.
    const ws = computeSessionId('/selftest', 'b/wait', 'main');
    claimWaiter(ws, 'notes');
    assert.equal(waiterIsMine(ws, 'notes'), true);
    fs.writeFileSync(waiterPath(ws), String(process.pid + 1));
    assert.equal(waiterIsMine(ws, 'notes'), false);
    assert.equal(waiterIsMine(ws, 'votes'), true, 'the vote lease is its own');
    // A review needs re-arming while a lease is fresh or notes wait, unless live
    // waits hold both channels; a week idle ends it.
    const deadPid = String(2 ** 31 - 1);
    const old = new Date(Date.now() - OPEN_REVIEW_MS - 1000);
    fs.writeFileSync(waiterPath(ws), deadPid);
    assert.deepEqual(reviewState(ws), { open: true, notesWaiting: false, recent: true, rearm: ['notes', 'votes'] });
    fs.writeFileSync(waiterPath(ws), String(process.pid));
    assert.deepEqual(reviewState(ws), { open: true, notesWaiting: false, recent: true, rearm: ['votes'] });
    fs.writeFileSync(waiterPath(ws, 'votes'), String(process.pid));
    assert.equal(reviewState(ws).open, false);
    fs.writeFileSync(waiterPath(ws), deadPid);
    fs.writeFileSync(waiterPath(ws, 'votes'), deadPid);
    fs.utimesSync(waiterPath(ws), old, old);
    fs.utimesSync(waiterPath(ws, 'votes'), old, old);
    assert.equal(reviewState(ws).open, false);
    fs.writeFileSync(inboxPath(ws), '{}');
    assert.deepEqual(reviewState(ws), { open: true, notesWaiting: true, recent: false, rearm: ['notes', 'votes'] });
    assert.equal(reviewState(computeSessionId('/selftest', 'b/none', 'main')).open, false);
    // A review recorded in a repo below the cwd is found from the parent folder,
    // not from a sibling that shares its prefix, and is pruned once stale.
    const parent = fs.realpathSync(sandbox);
    const app = path.join(parent, 'app');
    const child = computeSessionId(app, 'b/child', 'main');
    recordReview({ session: child, repo: app, head: 'b/child' });
    // The agent `open` named is what an unattributed reply is signed with.
    recordReview({ session: rs, repo: '/selftest', head: 'b/replies', agent: 'codex' });
    assert.equal(recordedAgent(rs), 'codex');
    assert.deepEqual(openReviews(parent).map((r) => r.session), [child]);
    assert.deepEqual(openReviews(path.join(parent, 'app-other')), []);
    fs.utimesSync(reviewPath(child), old, old);
    assert.deepEqual(openReviews(parent), []);
    assert.equal(fs.existsSync(reviewPath(child)), false);
    // Stacked bases, and re-arming from inside the repo.
    const stack = path.join(parent, 'stack');
    fs.mkdirSync(path.join(stack, 'sub'), { recursive: true });
    const commit = ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '--allow-empty', '--no-verify', '-qm', 'c'];
    [['init', '-qb', 'main'], commit, ['checkout', '-qb', 'feature-a'], commit, ['checkout', '-qb', 'feature-b'], commit,
      ['update-ref', 'refs/remotes/origin/remote-only', 'feature-a']].forEach((args) => git(args, stack));
    const baseFor = (argv, pr = null) => reviewBase(stack, 'feature-b', argv, () => pr);
    assert.equal(baseFor([]), 'main');
    assert.equal(baseFor([], 'feature-a'), 'feature-a');
    assert.equal(baseFor([], 'remote-only'), 'origin/remote-only');
    // Of a parent's two refs, the closer one wins.
    [['heads/stale', 'main'], ['remotes/origin/stale', 'feature-a'], ['heads/unpushed', 'feature-a'],
      ['remotes/origin/unpushed', 'main'], ['remotes/origin/feature-a', 'feature-a']]
      .forEach(([ref, at]) => git(['update-ref', `refs/${ref}`, at], stack));
    assert.equal(baseFor([], 'stale'), 'origin/stale');
    assert.equal(baseFor([], 'unpushed'), 'unpushed');
    assert.equal(baseFor([], 'not-fetched'), 'main');
    assert.equal(baseFor([], 'feature-b'), 'main');
    git(['update-ref', 'refs/heads/swallowed', 'feature-b'], stack);
    git(['update-ref', 'refs/remotes/origin/swallowed', 'feature-a'], stack);
    assert.equal(baseFor([], 'swallowed'), 'origin/swallowed');
    assert.equal(baseFor(['--base', 'origin/remote-only'], 'main'), 'origin/remote-only');
    assert.equal(baseFor(['--base', 'refs/heads/feature-a']), 'feature-a');
    assert.equal(baseFor(['--base=feature-a']), 'feature-a');
    assert.throws(() => baseFor(['--base', 'HEAD~1']), /not a local or origin branch/);
    assert.throws(() => baseFor(['--base=']), /needs a branch/);
    assert.equal(computeSessionId(stack, 'b', 'origin/main'), computeSessionId(stack, 'b', 'main'));
    assert.throws(() => baseFor(['--base', 'nope']), /not a local or origin branch/);
    assert.throws(() => baseFor(['--base', '--intent']), /needs a branch/);
    const stacked = computeSessionId(stack, 'feature-b', 'feature-a');
    recordReview({ session: stacked, repo: stack, head: 'feature-b' });
    const parentReview = computeSessionId(stack, 'feature-a', 'main');
    recordReview({ session: parentReview, repo: stack, head: 'feature-a' });
    [stack, path.join(stack, 'sub')].forEach((cwd) =>
      assert.deepEqual(openReviews(cwd).map((r) => r.session), [stacked]),
    );
    // An old record survives while notes wait; a detached HEAD offers the whole repo.
    fs.utimesSync(reviewPath(stacked), old, old);
    fs.writeFileSync(inboxPath(stacked), '{}');
    git(['checkout', '-q', '--detach'], stack);
    assert.deepEqual(openReviews(stack).map((r) => r.session).sort(), [stacked, parentReview].sort());
    // Progress accumulates hints, and never overwrites a finished hand-off.
    const ps = computeSessionId('/selftest', 'b/progress', 'main');
    const lens = path.join(sandbox, 'lens.json');
    fs.writeFileSync(lens, JSON.stringify({ hints: [{ path: 'a', line: 1 }] }));
    writeAids(ps, JSON.stringify({ progress: {} }));
    progress(['--session', ps, '--hints', lens]);
    progress(['--session', ps, '--hints', lens]);
    const live = JSON.parse(fs.readFileSync(aidsPath(ps), 'utf8'));
    assert.equal(live.progress.hints.length, 2);
    const bare = path.join(sandbox, 'bare.json');
    fs.writeFileSync(bare, JSON.stringify([{ path: 'a', line: 1 }]));
    assert.throws(() => readHints(bare));
    writeAids(ps, JSON.stringify({ revision: 'r' }));
    progress(['--session', ps, '--failed', 'late']);
    assert.equal(JSON.parse(fs.readFileSync(aidsPath(ps), 'utf8')).revision, 'r');
    // A reply names a hint by title or place, and an unknown or shared title is refused with the choices.
    const two = [{ path: 'a', line: 1, title: 'Null name' }, { path: 'b', line: 2, title: 'Dup' }, { path: 'c', line: 3, title: 'Dup' }];
    writeAids(ps, JSON.stringify({ revision: 'r', hints: { hints: two } }));
    assert.deepEqual([stagedHint(ps, 'null name'), stagedHint(ps, 'a:1')], [two[0], two[0]]);
    assert.throws(() => stagedHint(ps, 'Dup'), /Several hints match.*b:2 Dup; c:3 Dup/);
    assert.deepEqual(stagedHint(ps, 'b:2 Dup'), two[1]);
    assert.throws(() => stagedHint(ps, 'nope'), /No hint matches/);
    const answer = (...args) => JSON.parse(spawnSync(process.execPath, [process.argv[1], 'reply', '--session', ps, ...args], { encoding: 'utf8', input: '' }).stdout);
    assert.equal(answer('--hint', 'b:2', '--body', 'Fixed.', '--addressed').ok, true);
    assert.equal(answer('--hint', 'nope', '--body', 'x').ok, false);
    assert.equal(answer('--hint', 'b:2', '--comment', 'c', '--body', 'x').ok, false);
    const [op, ...rest] = JSON.parse(fs.readFileSync(repliesPath(ps), 'utf8'));
    assert.deepEqual([op.hint, op.commentId, op.body, rest.length], [two[1], undefined, 'Fixed.', 0]);
    // A vote request is claimed once, and the ballot lands whole for the app.
    const vs = computeSessionId('/selftest', 'b/vote', 'main');
    fs.mkdirSync(path.dirname(votePath(vs)), { recursive: true });
    const request = { vote: { id: 'v1', ask: 'vote\n<vote-on>[0,2]</vote-on>' } };
    fs.writeFileSync(votePath(vs), JSON.stringify(request));
    assert.deepEqual(openVote(vs, claim(votePath(vs))), request.vote);
    assert.equal(claim(votePath(vs)), undefined);
    // A request with no <vote-on> is dropped rather than handed to the agent.
    assert.equal(openVote(vs, { vote: { id: 'v0', ask: 'vote' } }), undefined);
    assert.equal(openVote(vs, null), undefined);
    const votesFile = path.join(sandbox, 'votes.json');
    const send = (votes, vote = 'v1') => {
      fs.writeFileSync(votesFile, JSON.stringify({ votes }));
      process.exitCode = 0;
      ballot(['--session', vs, '--vote', vote, '--votes', votesFile]);
      const sent = process.exitCode !== 1;
      process.exitCode = 0;
      return sent;
    };
    const agree = (index) => ({ index, vote: 'AGREE', comment: 'real' });
    assert.equal(send([agree(0)]), false, 'a listed index has no vote');
    assert.equal(send([agree(0), agree(2), agree(0)]), false, 'an index voted twice');
    assert.equal(send([agree(0), agree(1)]), false, 'an index not in <vote-on>');
    assert.equal(send([agree(0), { index: 2, vote: 'DUPLICATE', comment: '' }]), false, 'DUPLICATE with no target');
    assert.equal(send([agree(0), { index: 2, vote: 'MAYBE' }]), false, 'unknown vote');
    assert.equal(send([agree(0), agree(2)], 'v9'), false, 'a vote that is not open');
    assert.equal(send([agree(0), { index: 2, vote: 'DUPLICATE', duplicateOf: 0, comment: 'same' }]), true);
    assert.deepEqual(JSON.parse(fs.readFileSync(ballotPath(vs), 'utf8')), {
      id: 'v1',
      votes: [
        { index: 0, vote: 'AGREE', duplicateOf: null, comment: 'real' },
        { index: 2, vote: 'DUPLICATE', duplicateOf: 0, comment: 'same' },
      ],
    });
    assert.equal(send([agree(0), agree(2)]), false, 'the vote closes once its ballot is sent');
    await listenerTests(sandbox, deadPid);
    // The queue is written whole: no temp or lock file outlives the append.
    const leftovers = fs
      .readdirSync(path.dirname(repliesPath(rs)))
      .filter((f) => f.endsWith('.tmp') || f.endsWith('.lock'));
    assert.deepEqual(leftovers, []);
  } finally {
    if (realDir === undefined) delete process.env.PYOR_DIR;
    else process.env.PYOR_DIR = realDir;
    fs.rmSync(sandbox, { recursive: true, force: true });
  }
  process.stdout.write('selftest ok\n');
}

/** Real `wait` processes and the hooks, against the sandbox `selftest` set up. */
async function listenerTests(sandbox, deadPid) {
  const script = process.argv[1];
  const children = [];
  const until = async (check, what) => {
    for (const end = Date.now() + 10_000; !check(); ) {
      assert.ok(Date.now() < end, `timed out waiting for ${what}`);
      await new Promise((r) => setTimeout(r, 50));
    }
  };
  const park = (session, ...args) => {
    const child = spawn(process.execPath, [script, 'wait', '--session', session, ...args]);
    children.push(child);
    let stdout = '';
    child.stdout.on('data', (d) => (stdout += d));
    const done = new Promise((r) => child.on('exit', () => r(stdout && JSON.parse(stdout))));
    return { child, done };
  };
  const leased = (session, channel, child) => () => {
    try {
      return fs.readFileSync(waiterPath(session, channel), 'utf8') === String(child.pid);
    } catch {
      return false;
    }
  };
  const askVote = (session, id) =>
    fs.writeFileSync(votePath(session), JSON.stringify({ vote: { id, ask: '<vote-on>[0]</vote-on>' } }));
  try {
    // Both listeners park side by side; a vote ends only `--votes`.
    const ls = computeSessionId('/selftest', 'b/listeners', 'main');
    const notes = park(ls);
    await until(leased(ls, 'notes', notes.child), 'the notes lease');
    const votes = park(ls, '--votes');
    await until(leased(ls, 'votes', votes.child), 'the vote lease');
    askVote(ls, 'v-split');
    assert.equal((await votes.done).status, 'vote');
    assert.equal(notes.child.exitCode, null, 'the notes listener is still parked');
    assert.ok(leased(ls, 'notes', notes.child)(), 'and still holds its lease');
    fs.writeFileSync(inboxPath(ls), JSON.stringify({ commentsMarkdown: 'n' }));
    const got = await notes.done;
    assert.equal(got.status, 'received', 'neither listener superseded the other');
    assert.equal(got.feedback.commentsMarkdown, 'n');
    const mtime = (f) => fs.statSync(f).mtimeMs;
    assert.ok(mtime(`${inboxPath(ls)}.taken`) >= mtime(waiterPath(ls)), 'the take is stamped after the last poll');
    // A wait ahead of the reply is refused once, then parks; a reply clears it.
    const owe = () => {
      const commentsJson = JSON.stringify({ comments: [{ id: 'c1', body: 'why?' }, { id: 'c2', replies: [{ authoredBy: 'agent' }] }] });
      fs.writeFileSync(inboxPath(ls), JSON.stringify({ commentsJson }));
      return park(ls).done;
    };
    assert.equal((await owe()).status, 'received');
    assert.deepEqual(await park(ls).done, { ok: true, status: 'unanswered', comments: [{ id: 'c1', body: 'why?' }] });
    assert.equal((await owe()).status, 'received');
    spawnSync(process.execPath, [script, 'reply', '--session', ls, '--comment', 'c1', '--body', 'done']);
    fs.writeFileSync(inboxPath(ls), JSON.stringify({ commentsMarkdown: 'next' }));
    assert.equal((await park(ls).done).status, 'received');
    // A plain wait leaves votes to a `--votes` listener that just returned one.
    const held = park(ls);
    await until(leased(ls, 'notes', held.child), 'the held notes lease');
    askVote(ls, 'v-held');
    await new Promise((r) => setTimeout(r, 3500));
    assert.ok(fs.existsSync(votePath(ls)), 'the vote waits for a --votes listener');
    assert.equal(held.child.exitCode, null);
    fs.writeFileSync(inboxPath(ls), JSON.stringify({ commentsMarkdown: 'held' }));
    assert.equal((await held.done).status, 'received');
    fs.rmSync(votePath(ls));
    // An agent that hasn't parked `--votes` in half an hour gets votes from a plain wait.
    const stale = new Date(Date.now() - 31 * 60_000);
    fs.utimesSync(waiterPath(ls, 'votes'), stale, stale);
    const alone = park(ls);
    await until(leased(ls, 'notes', alone.child), 'the lone notes lease');
    askVote(ls, 'v-alone');
    assert.equal((await alone.done).vote.id, 'v-alone');
    // A second `--votes` supersedes the first, and leaves the notes listener be.
    const keep = park(ls);
    await until(leased(ls, 'notes', keep.child), 'the notes lease again');
    const first = park(ls, '--votes');
    await until(leased(ls, 'votes', first.child), 'the first vote lease');
    park(ls, '--votes');
    assert.equal((await first.done).status, 'superseded');
    assert.equal(keep.child.exitCode, null);

    // Hooks speak for the Claude session that owns a review, read off stdin.
    const repo = path.join(fs.realpathSync(sandbox), 'hooked');
    fs.mkdirSync(repo);
    git(['init', '-qb', 'feature'], repo);
    git(['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '--allow-empty', '--no-verify', '-qm', 'c'], repo);
    const run = (args, input = {}, cwd = repo) =>
      spawnSync(process.execPath, [script, ...args], { cwd, input: JSON.stringify(input), encoding: 'utf8' }).stdout;
    const start = (source, session_id = 'me') => run(['status', '--hook'], { session_id, source });
    const prompt = (session_id = 'me') => run(['status', '--prompt-hook'], { session_id, prompt: 'hi' });
    const hs = computeSessionId(repo, 'feature', 'main');
    const rearmNotes = new RegExp(`wait --session ${hs}\x60`);
    recordReview({ session: hs, repo, head: 'feature' });
    fs.writeFileSync(waiterPath(hs), deadPid);
    // No owner recorded: any resumed session re-arms it; startup stays quiet without notes.
    assert.match(start('resume', 'anyone'), rearmNotes);
    assert.equal(start('startup'), '');
    assert.equal(prompt('anyone'), '', 'an unowned review is never claimed from a prompt');
    // Running `open` or `wait` on it takes ownership; a later `open` elsewhere takes it over.
    const own = (session_id, command) => run(['own'], { session_id, tool_name: 'Bash', tool_input: { command } });
    own('me', `node "/p/scripts/pyor-ai-review.mjs" open \\\n  --session ${hs} --repo "${repo}" --head feature --base main`);
    assert.equal(JSON.parse(fs.readFileSync(reviewPath(hs), 'utf8')).owner, 'me');
    const owner = () => JSON.parse(fs.readFileSync(reviewPath(hs), 'utf8')).owner;
    recordReview({ session: hs, repo, head: 'feature' });
    assert.equal(owner(), 'me', 're-opening keeps the owner');
    own('other', `node /p/scripts/pyor-ai-review.mjs reply --session ${hs} --comment c --addressed`);
    own('other', `node /p/scripts/pyor-ai-review.mjs wait --help; node /p/scripts/pyor-ai-review.mjs ballot --session ${hs}`);
    own('other', `grep "pyor-review wait" notes.txt && echo --session ${hs}`);
    assert.equal(owner(), 'me', 'only open or wait on that session takes ownership');
    own('npx', `npx -y pyor-review@0.15.0 wait --session ${hs}`);
    assert.equal(owner(), 'npx');
    own('other', `pyor-review wait --session=${hs} --votes`);
    assert.equal(JSON.parse(fs.readFileSync(reviewPath(hs), 'utf8')).owner, 'other');
    own('me', `node "/p/scripts/pyor-ai-review.mjs" wait --session ${hs}`);
    // A recent review with no notes is listed for its owner only.
    assert.match(start('resume'), rearmNotes);
    assert.match(start('compact'), rearmNotes);
    assert.equal(start('resume', 'other'), '', "another session's review is not re-armed");
    assert.equal(start('startup'), '');
    assert.deepEqual(JSON.parse(run(['status'])).reviews, [], 'a hand-run status lists only reviews with notes waiting');
    assert.equal(prompt(), '', 'no notes waiting');
    // Notes waiting with no notes listener.
    fs.writeFileSync(inboxPath(hs), '{}');
    assert.match(prompt(), rearmNotes);
    assert.doesNotMatch(prompt(), /--votes/);
    assert.equal(prompt('other'), '', "another session's notes are never claimed");
    const otherResumed = start('resume', 'other');
    assert.doesNotMatch(otherResumed, /wait --session/);
    assert.match(otherResumed, /reviewer notes are waiting on the review of feature/);
    for (const source of ['startup', 'clear', 'fork', undefined]) {
      const heads = start(source, 'other');
      assert.match(heads, /reviewer notes are waiting on the review of feature/);
      assert.doesNotMatch(heads, /wait --session/, `${source} re-arms nothing`);
      assert.equal(heads.trim().split('\n').length, 1);
    }
    assert.equal(run(['status', '--hook'], { session_id: 'other', source: 'startup' }, path.dirname(repo)), '',
      'no heads-up from a parent folder');
    // A live notes listener will take them; SessionStart still re-arms votes for the owner.
    fs.writeFileSync(waiterPath(hs), String(process.pid));
    assert.equal(prompt(), '');
    assert.equal(start('startup', 'other'), '');
    const resumed = start('resume');
    assert.match(resumed, new RegExp(`wait --session ${hs} --votes`));
    assert.doesNotMatch(resumed, rearmNotes);
  } finally {
    children.forEach((c) => c.kill());
  }
}

const argv = process.argv.slice(2);
const cmd = argv[0];
if (cmd === '--selftest') await selftest();
else if (cmd === 'prepare') await prepare(argv);
else if (cmd === 'skip-update') skipUpdateCmd(argv);
else if (cmd === 'open') open(argv);
else if (cmd === 'progress') progress(argv);
else if (cmd === 'reply') reply(argv);
else if (cmd === 'ballot') ballot(argv);
else if (cmd === 'wait') await wait(argv);
else if (cmd === 'status') status(argv);
else if (cmd === 'own') own();
else {
  process.stderr.write(
    'usage: pyor-ai-review.mjs prepare|open|progress|wait|reply|ballot|status|own|skip-update|--selftest\n',
  );
  process.exitCode = 1;
}
