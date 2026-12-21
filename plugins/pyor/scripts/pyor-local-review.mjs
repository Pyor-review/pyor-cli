#!/usr/bin/env node
// Open the current git working changes as a Pyor local pre-PR review (ADR 0030).
//
// Fires a `pyor://local-review?path=&worktree=&head=&base=&session=` deep link
// that the Pyor desktop app handles; the app finds or creates the matching local
// review and opens it, ready to read. Self-contained and repo-agnostic — shared
// git + deep-link helpers live in lib.mjs (also used by /pyor:ai-review).
//
// The link carries a session id even though this path authors no AI aids: the
// id is what makes the review's "Send to Claude" button exist, and a plain read
// is exactly the case where the reviewer has notes to send back. It prints on
// stdout as `session <id>` so the caller can park a `wait` on it.
//
// Usage:
//   node pyor-local-review.mjs             open the review in Pyor
//   node pyor-local-review.mjs --agent <a>  name the agent driving the session
//   node pyor-local-review.mjs --base <branch> diff against this instead of the PR or default base
//   node pyor-local-review.mjs --print     print the deep link, do not open
//   node pyor-local-review.mjs --selftest  run the built-in assertions

import { strict as assert } from 'node:assert';
import {
  fs,
  os,
  path,
  INSTALL_URL,
  resolveRepoHead,
  reviewBase,
  buildDeepLink,
  openUrl,
  computeSessionId,
  readReviewContext,
  reviewContextPath,
  recordReview,
  flag,
  installKind,
  withLinkToken,
} from './lib.mjs';

function selftest() {
  assert.match(
    buildDeepLink({ path: '/r/p', head: 'b/x', base: 'main' }),
    /^pyor:\/\/local-review\?path=%2Fr%2Fp&worktree=%2Fr%2Fp&head=b%2Fx&base=main&cli=\d+\.\d+\.\d+&install=/,
  );
  assert.equal(installKind('/Users/a/.claude/plugins/cache/pyor/pyor/0.9.0/scripts/lib.mjs'), 'claude-plugin');
  assert.equal(installKind('/Users/a/.npm/_npx/123/node_modules/pyor-review/plugins/pyor/scripts/lib.mjs'), 'npx');
  assert.equal(installKind('/usr/local/lib/node_modules/pyor-review/plugins/pyor/scripts/lib.mjs'), 'npm');
  const u = new URL(
    buildDeepLink({ path: '/a b', worktree: '/wt', head: 'feat', base: 'dev' }),
  );
  assert.equal(u.searchParams.get('path'), '/a b');
  assert.equal(u.searchParams.get('worktree'), '/wt');
  assert.equal(u.searchParams.get('head'), 'feat');
  // A plain open carries the session id too, so the review Pyor opens offers
  // "Send to Claude" the way an AI-authored one does. It is the same
  // deterministic id the AI flow derives, so both address one inbox per review.
  const session = computeSessionId('/r', 'b/x', 'main');
  const plain = new URL(
    buildDeepLink({ path: '/r', head: 'b/x', base: 'main', session }),
  );
  assert.equal(plain.searchParams.get('session'), session);
  assert.equal(plain.searchParams.get('aids'), null);
  const link = plain.href;
  assert.equal(withLinkToken(link, ''), link);
  assert.equal(new URL(withLinkToken(link, 'a&b')).searchParams.get('token'), 'a&b');
  assert.equal(withLinkToken('pyor://local-review-archive?id=r1', 't'), 'pyor://local-review-archive?id=r1');
  if (process.platform !== 'win32') selftestOpenFailure(link);
  console.log('selftest ok');
}

/** A failed open must not print the token. The stub PATH keeps the real opener out of reach. */
function selftestOpenFailure(link) {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'pyor-open-'));
  ['open', 'xdg-open'].forEach((name) =>
    fs.writeFileSync(path.join(bin, name), '#!/bin/sh\nexit 3\n', { mode: 0o755 }),
  );
  const { PATH, PYOR_LINK_TOKEN } = process.env;
  Object.assign(process.env, { PATH: bin, PYOR_LINK_TOKEN: 'secret' });
  try {
    assert.throws(() => openUrl(link), /^Error: (xdg-)?open failed \(3\)$/);
  } finally {
    process.env.PATH = PATH;
    if (PYOR_LINK_TOKEN === undefined) delete process.env.PYOR_LINK_TOKEN;
    else process.env.PYOR_LINK_TOKEN = PYOR_LINK_TOKEN;
    fs.rmSync(bin, { recursive: true, force: true });
  }
}

function main() {
  const argv = process.argv.slice(2);
  if (argv.includes('--selftest')) return selftest();

  let repo, head, base;
  try {
    ({ repo, head } = resolveRepoHead(process.cwd()));
    base = reviewBase(repo, head, argv);
  } catch (e) {
    console.error(e.message);
    process.exitCode = 1;
    return;
  }
  const session = computeSessionId(repo, head, base);
  const agent = flag(argv, 'agent');
  const url = buildDeepLink({ path: repo, head, base, session, agent });
  if (argv.includes('--print')) {
    console.log(url);
    return;
  }
  if (!readReviewContext()) {
    console.error(
      `Pyor is not installed, or has not been launched yet (${reviewContextPath()} is missing).\n` +
        `Install it from ${INSTALL_URL}, then launch Pyor once and re-run.`,
    );
    process.exitCode = 1;
    return;
  }
  console.log(`Opening Pyor local review: ${head} vs ${base}`);
  console.log(`session ${session}`);
  try {
    recordReview({ session, repo, head, base, agent });
    openUrl(url);
  } catch (e) {
    console.error(`Could not open Pyor: ${e.message}`);
    process.exitCode = 1;
  }
}

main();
