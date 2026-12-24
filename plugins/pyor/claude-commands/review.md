---
description: Open the current branch's changes as an AI-reviewed local pre-PR review in Pyor (add `plain` to skip AI)
argument-hint: "[importance | walkthrough | custom <instruction> | plain] [--base <branch>]"
allowed-tools: Read
---

The primary way to open the working changes of the current git repository as a
**local pre-PR review** in the Pyor desktop app. **By default it authors an AI
review** — file grouping + inline hints — so the reviewer reads a pre-analyzed
diff (ADR 0032). No API key, no in-app model run.

**You do NOT author the review yourself.** You orchestrate a panel of **fresh
sub-agents** that author it with **no context from this session** — they see
only the diff, so the review isn't biased by whoever wrote the code (an author
reviewing their own work shares its blind spots). Your job is to launch them,
merge their output, and do the mechanical hand-off.

Arguments (optional):
- A grouping intent — `importance` (default), `walkthrough`, or
  `custom "<instruction>"`. Example: `/pyor:review walkthrough`.
- **`plain`** (or `fast`) — skip the AI panel and just open the diff for a quick
  read.
- **`--base <branch>`**: the branch to diff against, passed on to step 0 or 1.
  Leave it out unless the user gives one, or you know the branch's parent (you
  branched it off another feature branch). Without it the base is the branch's
  open PR base (via `gh`), else the default branch.

## 0. Plain opt-out

If the argument is `plain` or `fast`, do NOT run the panel — just open a plain
review:

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/pyor-local-review.mjs" --agent claude [--base <branch>]
```

If it rejects `--base`, relay its message and stop. If it exits non-zero saying Pyor is not installed, relay its message: the user
installs it themselves (**never install it for them**), launches Pyor
once, and re-runs. Otherwise tell the user the review is opening in Pyor (head
vs base, as printed) with no AI review. Skipping the panel skips the *analysis*, not the round-trip: the
script prints a `session <id>` line, so **park a background wait on it** (step 5)
and answer whatever they send with `reply` (step 6). Then stop — do not run the
panel. Otherwise, run the AI flow below in order.

## 1. Prepare

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/pyor-ai-review.mjs" prepare --intent <intent> [--custom "<text>"] [--base <branch>]
```

Parse the JSON on stdout.

- If `ok:false` and `error`: relay it and stop (not a git repo / detached HEAD /
  unknown `--base`).
- If `contextPresent:false` — **Pyor isn't set up.** Tell the user Pyor isn't
  installed (or hasn't been launched yet) and point them to
  https://pyor.review/download to install it themselves — **never install it
  for them**.

  Then ask them to **launch Pyor once** so it writes its review context, and
  **re-run prepare** (loop until `contextPresent:true`). If they'd rather not
  install, stop.
- If `ok:true` — keep `sessionId`, `repo`, `head`, `base`, `revision`,
  `basePromptVersion`, `intent`, `customText`, and `context`. `sessionId` is
  **stable per review** — re-running `prepare` for the same repo/head/base
  returns the same id, so a `wait` you already parked stays valid.
- `update` set (a newer pyor-cli is out): before step 2, tell the user once,
  in one line: `pyor-cli <update.latest> is out (you have <update.current>)`,
  and offer to update now, not now, or never for that release. Carry on with
  the review meanwhile, and act on their answer when it comes.
  - Update now: run `update.command`. When it is null, tell them to update the
    Pyor plugin in Claude Code instead. The new version loads the next time
    they start Claude Code in this folder; an open review carries on by itself
    then, so there is no need to run `/pyor:review` again.
  - Never for that release: run `node "${CLAUDE_PLUGIN_ROOT}/scripts/pyor-ai-review.mjs" skip-update <update.latest>`.

## 2. Open in Pyor now

Open the review **before** the panel runs, so the reviewer watches it happen
instead of waiting. Give it a short human **title** (≤ ~8 words) describing
what this session is about: its topic/goal, not the branch name (e.g.
"Session-authored review aids" or "Fix promo-code expiry"). Pyor shows it
instead of the raw branch slug.

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/pyor-ai-review.mjs" open \
  --session <sessionId> --repo <repo> --head <head> --base <base> \
  --title "<short session title>" --agent claude
```

Without `--aids`, Pyor opens on the diff and shows "Claude is reviewing" in the
toolbar and the runs dock until the hand-off lands (step 4).

**Park both listeners (step 5) now**, before the panel, so Pyor shows the session
as listening while the reviewer reads. Then tell the user the review is open and
filling in live.

A note or a vote can arrive before the hand-off. Handle it (steps 5 and 6),
re-park whichever listener returned, and still finish steps 3 and 4. If a note
asks for a code change, say so in a reply without `--addressed`, so the panel
and the `revision` match the diff. Make the change after step 4 (or after
reporting `--failed`), then send a second `reply` with `--addressed`.

## 3. Generate the aids (delegate to a fresh panel)

Launch the sub-agents below with the **Task tool**. A Task sub-agent gets a
clean context window — it does NOT inherit this conversation. **Keep it that
way:** each sub-agent prompt must contain ONLY the repo path, the relevant
system prompt from `context`, the output schema, and the intent — never any of
this session's reasoning, intent, or "why the code is written this way." Tell
each sub-agent to **gather the diff itself** (`git diff <base>...<head>`, plus
`git diff <head>` and `git status --porcelain` for uncommitted, reading changed
files as needed) and return ONLY the JSON. Run the hint reviewers in parallel
(one message, multiple Task calls).

Substitute the real values (`<base>`, `<head>`, `<repo>`, `context.*`) into each
sub-agent's prompt before launching.

### 3a. Hints — a 3-lens review panel

Launch **three** fresh reviewers. Each gets `context.hintsSystem` **verbatim as
its system guidance** (it owns the schema, caps, taxonomy, in-hunk anchoring,
and never-post rule) **plus** its one-line lens focus, and returns:
```
{ "hints": [ { "path": str,   // exact path from the diff
               "line": int,    // 1-based line in the NEW (head) file, INSIDE a changed hunk
               "type": "bug"|"security"|"risk"|"complexity"|"test-gap",
               "severity": "info"|"warn"|"high",
               "title": str, "body": str, "guideline": str | null } ] }
```

- **Correctness lens** — "Focus on correctness: logic errors, edge cases, state
  and async bugs, error handling/propagation, and missing test coverage. Prefer
  types bug / risk / test-gap."
- **Simplicity lens** — "Focus on simplicity (the Ponytail lens): over-
  engineering, reinvented stdlib/native features, dead flexibility, and code
  that could be materially shorter. Prefer type complexity. Never flag input
  validation, error handling that prevents data loss, security, a11y, or a lone
  smoke test as over-engineering."
- **Security lens** — "Focus on security: exploitable input handling, injection,
  auth/authz gaps, secret exposure, and unsafe file/network/deserialization.
  Prefer types security / risk."

Anchor rule (state it to each): anchor every hint to a NEW-side line INSIDE a
changed hunk — the diff collapses unchanged regions, so an out-of-hunk anchor is
hidden and wasted.

**Stream each reviewer as it returns.** The moment one reviewer's JSON comes
back, write it to a temp file (`mktemp`) and push it to the open review, so its
hints appear in the diff while the others are still reading:

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/pyor-ai-review.mjs" progress \
  --session <sessionId> --hints <that reviewer's tempfile>
```

If the panel fails and you will not hand anything off, say so instead, so the
review stops showing a run that is never coming:

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/pyor-ai-review.mjs" progress \
  --session <sessionId> --failed "<one-line reason>"
```

**Merge (mechanical, you do it — no code context needed):** concatenate the
three hint arrays; **dedupe** — when two hints share the same `path` + `line` (or
are clearly the same issue), keep one (highest severity, most specific body);
then **cap to the contract**: at most **3 per file** and **12 total**, keeping
highest severity first. That merged array is `hints`.

### 3b. Grouping — one fresh agent

Launch **one** fresh agent with `context.grouping[intent]` as its system guidance
(for `custom`, take `context.grouping.customTemplate` and replace
`__PYOR_CUSTOM_INSTRUCTION__` with `customText`). It returns:
```
{ "groups": [ { "name": str (2–4 words),
                "description": str (one sentence),
                "detail": str (3–5 sentences),
                "kind": "important" | "noise",
                "files": [str] } ] }   // exact diff paths; every changed file in exactly one group
```

### 3c. Assemble the hand-off

Write it to a temp file (use `mktemp`), shaped exactly:
```json
{
  "basePromptVersion": <basePromptVersion from prepare>,
  "revision": "<revision from prepare>",
  "intent": "<intent>",
  "customText": "<customText or omit>",
  "grouping": { ...the grouping agent's object... },
  "hints": { "hints": [ ...the merged, deduped, capped hints... ] }
}
```

## 4. Hand off to Pyor

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/pyor-ai-review.mjs" open \
  --aids <tempfile> --session <sessionId> \
  --repo <repo> --head <head> --base <base> \
  --title "<short session title>" --agent claude
```

This replaces the streamed hints with the merged set and adds the grouping.
Then tell the user the review is ready (head vs base) with your grouping +
hints. They can read it, leave comments, and click **"Send to Claude"** to send
the comments back here. Mention that **Send notes as I save them** (in the
caret next to that button) is on, so each note is delivered the moment they
save it. With it off, each note has its own **Send to Claude** button.

## 5. Wait for feedback (park)

The AI flow parks these in step 2: after step 4, leave the running ones be.
There are **two listeners**, each **as its own background command**
(`run_in_background: true`): `wait` for the reviewer's notes, and
`wait --votes` for vote requests from Pyor's review panel. Each blocks until
its kind of message arrives, then exits with it. The task-completion
notification wakes you the instant one lands, so you can do other work
meanwhile without babysitting a poll. Two listeners, so that a vote never ends
the one holding the reviewer's notes.

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/pyor-ai-review.mjs" wait --session <sessionId>
```

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/pyor-ai-review.mjs" wait --session <sessionId> --votes
```

Both hold with **no deadline**. A review is read on human time, and a wait is
free while it idles. Pass `--timeout <seconds>` if you want a bounded one.
When you re-park, re-park only the listener that returned; the other is still
running.

**Keep this out of the conversation.** Listeners, re-parks, votes and session
ids are yours to handle: do it without announcing, explaining or summing it up.
After a note, one line on what you changed or answered is enough, since the
reviewer reads the full reply in Pyor. Bring up Pyor itself only when the user
asks, when something failed and they have to act, or when notes wait on a review
no session is handling.

- `status:"received"` (from `wait`) — work through the returned `feedback`
  (its `commentsMarkdown` is reviewer notes to address) as the user directs,
  answer each one with `reply` (step 6), and then **park a fresh
  `wait` on the same `sessionId`**. The reviewer is usually still reading, and
  their next note has nowhere to land without it.
- `status:"vote"` (from `wait --votes`) — Pyor's review panel ran beside you,
  and asks you to vote on the merged hints, as each of its reviewers does.
  `vote.ask` holds the instruction and the findings. Judge them yourself,
  against the code you already know. Vote once on every index listed
  in `<vote-on>`. Write the ballot to a temp file with your file tool, shaped
  `{ "votes": [ { "index": 0, "vote": "AGREE", "duplicateOf": null, "comment": "why" } ] }`
  (`vote` is `AGREE`, `DISAGREE` or `DUPLICATE`; a `DUPLICATE` sets
  `duplicateOf` to the index it repeats), then send it:

  ```bash
  node "${CLAUDE_PLUGIN_ROOT}/scripts/pyor-ai-review.mjs" ballot --session <sessionId> --vote <vote.id> --votes <tempfile>
  ```

  If `ballot` says what is wrong with the file, fix it and send it again; if it
  says the vote is no longer open, drop it. Then park a fresh `wait --votes`.
  If a plain `wait` ever returns a vote (no `--votes`
  listener ran on this review in the last half hour), ballot it the same way,
  then park both listeners.
- `status:"pending"` — only possible when you passed `--timeout`. Re-park the
  listener that returned it on the same `sessionId`. Comments are buffered on
  disk, so even if no `wait` was in flight when they sent, the next `wait`
  returns them immediately. If the user says they sent comments and you didn't
  react, run `wait` again.
- `status:"unanswered"` (from `wait`): you ran it before replying to the notes
  in `comments`, and nothing is listening. Reply to each (step 6), then run
  `wait` again. It parks the second time even if you leave one unanswered.
- `status:"superseded"` — a newer listener of the same kind on the same
  `sessionId` took over (a re-run, or another session on this branch). Only one
  `wait` consumes a session's notes and only one `wait --votes` its votes, so
  this one stepped aside: do **not** re-arm it. A `wait` and a `wait --votes`
  never supersede each other. Archiving the review from the row above the
  prompt ends both the same way.

A restart ends both listeners. The Claude session that runs `open` or `wait`
on a review owns it (the plugin records this), and only the owner is told to
re-arm it:

- When the owning session resumes or compacts with a listener missing, the
  SessionStart hook lists the review with the re-arm command for each missing
  listener: run those first thing. A review with no owner recorded is listed
  for any resumed session.
- When reviewer notes are waiting on a review this session owns and nothing is
  listening, the UserPromptSubmit hook says so when the user sends a prompt:
  re-arm `wait` and handle the notes before the prompt.
- A brand-new session re-arms nothing. If notes are waiting on the checked-out
  branch's review, the hook adds one line saying so. Mention it, and pick the
  review up (park the listeners on that session) only if the user asks.

Because `sessionId` is stable per review (step 1), re-running `prepare` mid-flow
(e.g. after fixing a launch issue) does **not** orphan a parked `wait` — it's the
same session.

## 6. Reply to each note

Every note in `commentsMarkdown` carries an `id:` in its heading. Once you have
acted on one, or worked out the answer to its question, answer it back into
Pyor so the reply renders under the reviewer's own comment, right where they
wrote it. Always pass `--body -` and pipe the
reply on stdin, so the shell leaves backticks and quotes alone:

````bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/pyor-ai-review.mjs" reply \
  --session <sessionId> --comment <id from the heading> \
  --addressed --body - <<'EOF'
> Should this retry on 429 too?

Yes. `fetchPage` now retries a 429 with the same backoff as a 5xx
(`src/api/client.ts:42`):

```ts
if (res.status === 429 || res.status >= 500) return retry(attempt + 1);
```
EOF
````

- `--addressed` marks the note done. It greys out in Pyor and drops out of every
  later hand-off, so the next `wait` returns only what is still open. Leave it
  off when you are answering a question or disagreeing rather than fixing.
- A note that opens with an AI hint quoted under `>` (its bold title, then its
  text) asks about that hint. The quote, including any code in it, is context;
  the reviewer's text below it is the request. Answer the question, change code
  only when that text asks for a change, and leave off `--addressed` while you
  are only answering. A note that is only the quote is a hint sent as is: work
  through it like any other note. Fix it and reply with `--addressed`, or say
  why you would leave the code alone.
- When the note ends on a question back to the reviewer (two ways to fix it,
  or whether to fix it at all), add up to three `--suggest "<answer>"` flags.
  Pyor shows each as a one-click reply under yours, so keep them short (under
  200 characters, longer ones are dropped), in the
  reviewer's voice, and distinct: `--suggest "Rename it to loadUser" --suggest
  "Keep the name"`. Skip them when nothing is being asked.

Pyor renders the reply as GitHub-flavored markdown, like a comment in a PR
thread. Write it that way:

- When the note asks more than one thing, quote each part with `>` and answer
  under it.
- Put code longer than a name in a fenced block tagged with its language.
- Point at code as `path:line`.
- Keep it short. Say what you did or why you didn't, then stop.

Reply to **every** note you were sent, one call each, before parking the next
`wait`. A note with no reply reads as ignored.

### Answer the hints themselves

When the user asks you here to work through the hints you raised ("address all
the hints"), answer each one in Pyor too, or it still reads as unanswered
there. Use `--hint` in place of `--comment`, with the hint's `path:line` from
your hand-off, in single quotes so the shell leaves it alone:

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/pyor-ai-review.mjs" reply --session <sessionId> --hint '<path:line>' \
  --addressed --body - <<'EOF'
Fixed: `user.name` falls back to the login (`src/user.ts:12`).
EOF
```

Pyor puts the reply on the note already linked to that hint, or opens one. Send
one per hint, including those you decided against: say why, and leave off
`--addressed`. When two hints share a line, pass `path:line title`. One that
matches no hint is refused with the hints to pick from. Hints from an earlier
hand-off are refused too: tell the user which ones, so they can send those from
Pyor. Notes keep `--comment`.

Do not commit, push, or create a PR — this is a pre-PR read.
