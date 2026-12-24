---
name: pyor-review
description: Open the current git branch's working changes as an AI-reviewed local pre-PR review in the Pyor desktop app — file grouping + inline hints that point the reviewer at what matters. Works with any coding agent.
---

# pyor-review

Opens the working changes of the current git repository as a **local pre-PR
review** in the [Pyor](https://pyor.review) desktop app, before a PR exists. By
default it authors an **AI review** — file grouping + short inline hints — so the
reviewer reads a pre-analyzed diff.

The AI here is deliberately quiet: it **points the reviewer at what matters**
(groups to orient, a hint on a line worth a second look) and gets out of the
way. No summaries, no walls of generated text. You produce that analysis and
hand it to Pyor; Pyor renders it through its normal review UI.

## The CLI

Every step calls the `pyor-review` CLI, which does the deterministic parts (git
resolution, the working-tree revision token that must match the app, the deep
link, the feedback inbox). Run the copy that ships with this skill when there
is one, so the skill and the CLI stay on the same version:

- **Installed as the Pyor Claude Code plugin** (`../../scripts/pyor-ai-review.mjs`
  exists relative to this skill's directory):
  `node "<skill dir>/../../scripts/pyor-ai-review.mjs" <args>`, and
  `node "<skill dir>/../../scripts/pyor-local-review.mjs"` for the plain open.
- **Anywhere else**, from npm at this skill's version:
  `npx -y pyor-review@0.18.0 <args>`, and
  `npx -y --package pyor-review@0.18.0 pyor-local-review` for the plain open.

Below, `pyor-review` and `pyor-local-review` are shorthand for those commands.
Only `git` and `node` are required on the PATH.

## Arguments (optional)

- A grouping intent — `importance` (default), `walkthrough`, or
  `custom "<instruction>"`.
- `plain` (or `fast`) — skip the AI and just open the diff.
- `--base <branch>`: the branch to diff against, passed on to step 0 or 1. Leave
  it out unless the user gives one, or you know the branch's parent (you
  branched it off another feature branch). Without it the base is the branch's
  open PR base (via `gh`), else the default branch.

## 0. Plain opt-out

If the argument is `plain` or `fast`, skip the AI flow — open a plain review:

```bash
pyor-local-review --agent <you> [--base <branch>]
```

If it rejects `--base`, relay its message and stop. If it exits non-zero saying Pyor is not installed, relay its message: the user
installs it themselves (never install it for them), launches Pyor once,
and re-runs. Otherwise tell the user the review is opening (head vs base, as
printed). Skipping the AI
skips the *analysis*, not the round-trip: the script prints a `session <id>`
line, so park a `wait` on it (step 5) and answer what they send with `reply`
(step 6). Then stop — do not generate aids.

## 1. Prepare

```bash
pyor-review prepare --intent <intent> [--custom "<text>"] [--base <branch>]
```

Parse the JSON on stdout.

- `ok:false` with `error`: relay it and stop (not a git repo / detached HEAD /
  unknown `--base`).
- `contextPresent:false` — **Pyor isn't set up.** Ask the user to install it
  from https://pyor.review/download and **launch it once** so it writes its
  review context, then re-run prepare (loop until `contextPresent:true`).
- `ok:true` — keep `sessionId`, `repo`, `head`, `base`, `revision`,
  `basePromptVersion`, `intent`, `customText`, and `context`. The `sessionId` is
  **deterministic** for this repo+branch+base, so re-running prepare returns the same
  id and a review left open earlier can still receive feedback.
- `update` set (a newer pyor-cli is out): before step 2, tell the user once,
  in one line: `pyor-cli <update.latest> is out (you have <update.current>)`,
  and offer to update now, not now, or never for that release. Carry on with
  the review meanwhile, and act on their answer when it comes.
  - Update now: run `update.command`. When it is null, tell them to update the
    Pyor plugin in their agent instead. The new version loads the next time
    they start their agent in this folder; an open review carries on by itself
    then, so there is no need to run `/pyor:review` again.
  - Never for that release: run `pyor-review skip-update <update.latest>`.

## 2. Open in Pyor now

Open the review **before** generating anything, so the reviewer watches it fill
in instead of waiting. Give it a short human **title** (≤ ~8 words) describing
the session's topic/goal, not the branch name (e.g. "Fix promo-code expiry").

```bash
pyor-review open --session <sessionId> \
  --repo <repo> --head <head> --base <base> --title "<short title>" \
  --agent <you>
```

`--agent` is your own name in lowercase (`codex`, `cursor`, `gemini`), so Pyor
can say who is working on a note. Pass it on every `open` and on
`pyor-local-review`.

Without `--aids`, Pyor opens on the diff and shows "Claude is reviewing" until
the hand-off lands (step 4).

If your harness runs background commands, **park both listeners (step 5) now**,
before generating anything, so Pyor shows the session as listening while the
user reads.

Tell the user the review is open and filling in live.

A note or a vote can arrive before the hand-off. Handle it (steps 5 and 6),
re-park whichever listener returned, and still finish steps 3 and 4. If a note
asks for a code change, say so in a reply without `--addressed`, so the hints
and the `revision` match the diff. Make the change after step 4 (or after
reporting `--failed`), then send a second `reply` with `--addressed`.

## 3. Generate the aids

Produce two things from the diff: **grouping** (every changed file sorted into
labelled folders) and **hints** (a few short pointers to risks). Gather the diff
yourself — `git diff <base>...<head>`, plus `git diff <head>` and
`git status --porcelain` for uncommitted changes — and read changed files as
needed.

**Reviewer independence matters.** If your harness supports spawning fresh
sub-agents with a clean context (e.g. Claude Code's Task tool), delegate the
generation to them so the review isn't biased by whoever wrote the code — a hint
panel across three lenses (correctness, simplicity, security) plus one grouping
agent, then merge their output. If it doesn't, generate the aids inline in one
pass. Either way, feed each generator the relevant system prompt from `context`
(below) and have it return **only** JSON.

### 3a. Hints

Use `context.hintsSystem` as the system guidance (it owns the schema, caps,
taxonomy, in-hunk anchoring, and the never-post rule). Each hint:

```jsonc
{ "path": "exact/path/from/diff.ts",
  "line": 42,          // 1-based line in the NEW (head) file, INSIDE a changed hunk
  "type": "bug" | "security" | "risk" | "complexity" | "test-gap",
  "severity": "info" | "warn" | "high",
  "title": "short",
  "body": "one or two sentences",
  "guideline": "string or null" }
```

**Anchor rule:** every hint must anchor to a NEW-side line **inside a changed
hunk** — the diff collapses unchanged regions, so an out-of-hunk anchor is hidden
and wasted.

**Stream as you go.** Each time a batch of hints is ready (one reviewer's
output, or your own pass), write `{ "hints": [...] }` to a temp file and push it
to the open review, so the hints appear in the diff right away:

```bash
pyor-review progress --session <sessionId> --hints <tempfile>
```

If generation fails and nothing will be handed off, report it so the review
stops showing a run that is never coming:

```bash
pyor-review progress --session <sessionId> --failed "<one-line reason>"
```

If you ran a multi-lens panel: concatenate the arrays, **dedupe** (same
`path`+`line`, or clearly the same issue → keep the highest-severity, most
specific one), then **cap** to at most **3 per file** and **12 total**,
highest-severity first.

### 3b. Grouping

Use `context.grouping[intent]` as the system guidance. For `custom`, take
`context.grouping.customTemplate` and replace `__PYOR_CUSTOM_INSTRUCTION__` with
`customText`. It returns:

```jsonc
{ "groups": [ { "name": "2-4 words",
                "description": "one sentence",
                "detail": "3-5 sentences",
                "kind": "important" | "noise",
                "files": ["exact/diff/path"] } ] }   // every changed file in exactly one group
```

### 3c. Assemble the hand-off

Write it to a temp file (`mktemp`), shaped exactly:

```json
{
  "basePromptVersion": <basePromptVersion from prepare>,
  "revision": "<revision from prepare>",
  "intent": "<intent>",
  "customText": "<customText, or omit>",
  "grouping": { "groups": [ ... ] },
  "hints": { "hints": [ ... ] }
}
```

## 4. Hand off to Pyor

```bash
pyor-review open \
  --aids <tempfile> --session <sessionId> \
  --repo <repo> --head <head> --base <base> \
  --title "<short title>" --agent <you>
```

This replaces the streamed hints with the merged set and adds the grouping.
Then tell the user the review is ready, and that they can read it, comment, and
click **"Send to Claude"** to send their comments back to you. Mention that
**Send notes as I save them** (in the caret beside that button) is on, so each
note reaches you the moment they save it. With it off, each note has its own
**Send to Claude** button.

## 5. Wait for feedback

Listeners parked in step 2 are still running after step 4: leave them be.

```bash
pyor-review wait --session <sessionId>
```

```bash
pyor-review wait --session <sessionId> --votes
```

If your harness runs background commands, run **both**, each as its own
background command. `wait` blocks until the user's notes arrive and
`wait --votes` until Pyor's review panel asks for a vote; each one's exit is
the signal that wakes you. Two listeners, so that a vote never ends the one
holding the reviewer's notes. When you re-park, re-park only the listener that
returned. If you can't run background commands, run only `wait`, in the
foreground: unless a `wait --votes` ran on the review in the last half hour,
`wait` returns vote requests too.
Both hold with **no deadline**; pass `--timeout <seconds>` if you want a
bounded wait.

**Keep this out of the conversation.** Listeners, re-parks, votes and session
ids are yours to handle: do it without announcing, explaining or summing it up.
After a note, one line on what you changed or answered is enough, since the
reviewer reads the full reply in Pyor. Bring up Pyor itself only when the user
asks, or when something failed and they have to act.

- `status:"received"` — work through the returned
  `feedback.commentsMarkdown` as the user directs, reply to each note (step 6), then **park a fresh
  `wait`** on the same session. The reviewer is usually still reading, and their
  next note has nowhere to land without one.
- `status:"vote"` — Pyor's review panel ran beside you, and asks you to vote
  on the merged hints, as each of its reviewers does. `vote.ask` holds the
  instruction and the findings. Judge them yourself, against the code you
  already know. Vote once on every index listed
  in `<vote-on>`. Write the ballot to a temp file with your file tool, shaped
  `{ "votes": [ { "index": 0, "vote": "AGREE", "duplicateOf": null, "comment": "why" } ] }`
  (`vote` is `AGREE`, `DISAGREE` or `DUPLICATE`; a `DUPLICATE` sets
  `duplicateOf` to the index it repeats), then send it:

  ```bash
  pyor-review ballot --session <sessionId> --vote <vote.id> --votes <tempfile>
  ```

  If `ballot` says what is wrong with the file, fix it and send it again; if it
  says the vote is no longer open, drop it. Then re-park the listener that
  returned the vote.
- `status:"pending"` — only when you passed `--timeout`. Re-park the listener
  that returned it, or stop if the user is done. Comments are buffered on disk,
  so a send while no `wait` is running is picked up by the next `wait` on the
  same (deterministic) session.
- `status:"unanswered"`: you ran `wait` before replying to the notes in
  `comments`, and nothing is listening. Reply to each (step 6), then run `wait`
  again. It parks the second time even if you leave one unanswered.
- `status:"superseded"` — a newer listener of the same kind on the same session
  took over (a re-run, or another agent session on this branch). Only one
  `wait` consumes a session's notes and only one `wait --votes` its votes, so
  this one stepped aside: do not re-arm it. A `wait` and a `wait --votes` never
  supersede each other. Archiving the review from the row above the
  prompt ends both the same way.

A restart ends the listeners. At the start of a new session, run
`pyor-review status`. It lists the `reviews` with a listener missing, for this
branch or any repo below the current folder: those with notes waiting, plus
recent ones opened from an agent the plugin doesn't track. Each one's `rearm`
names the missing listeners (`notes` is `wait`, `votes` is `wait --votes`).
Re-arm them on its `session` before anything else. (In Claude Code, the
plugin's hooks scope this per session: a review belongs to the session that
ran `open` or `wait` on it, only that session is told to re-arm it on resume,
and a brand-new session only hears of notes waiting on its own branch.)

## 6. Reply to each note

Every note in `commentsMarkdown` carries an `id:` in its heading. Answer it back
into Pyor so your reply renders under the reviewer's own comment. Always pass
`--body -` and pipe the reply on stdin, so the shell leaves backticks and quotes
alone:

````bash
pyor-review reply --session <sessionId> --comment <id from the heading> \
  --addressed --body - <<'EOF'
> Should this retry on 429 too?

Yes. `fetchPage` now retries a 429 with the same backoff as a 5xx
(`src/api/client.ts:42`):

```ts
if (res.status === 429 || res.status >= 500) return retry(attempt + 1);
```
EOF
````

- `--addressed` marks the note done: it greys out in Pyor and drops out of every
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
pyor-review reply --session <sessionId> --hint '<path:line>' \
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

Do not commit, push, or open a PR — this is a pre-PR read.
