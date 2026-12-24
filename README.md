# pyor-cli

Agent tooling for [Pyor](https://pyor.review), the native home for GitHub code
review. Works with **Claude Code, Codex, Cursor, and any coding agent.**

<p align="center">
  <a href="https://youtu.be/bTvkZOHDKP4">
    <img src="assets/pyor-demo-thumb.jpg" alt="Demo video: a Pyor local pre-PR review with AI-grouped files and an inline hint on the diff. Click to watch on YouTube." width="900">
  </a>
  <br>
  <a href="https://youtu.be/bTvkZOHDKP4">Watch the 5-minute demo</a>: /pyor:review in Claude Code, notes in Pyor, fixes back in the branch.
</p>

Open your working changes as a **local pre-PR review** in the Pyor desktop app,
before a PR exists. `/pyor:review` has a panel of fresh sub-agents read the diff
and hand Pyor two things: **file groups** (the changes sorted into labelled
folders, important first) and **inline hints** (short pointers to risks worth a
look). No API key, no in-app model run.

The AI here is deliberately quiet: it **points you at what matters** and gets out
of the way. No summaries, no walls of generated text to wade through, just
groups to orient you and the occasional hint on a line worth a second look. You
read the actual code.

## Commands

- **`/pyor:review`**, the primary command. **Authors an AI review by default.**
  A panel of **fresh sub-agents** produces the file grouping + inline hints from
  the diff, then hands them to Pyor to render. The reviewers run with **no
  context from the calling session** (they see only the code, so the review
  isn't biased by whoever wrote it) across three lenses: correctness,
  simplicity, and security. After you read and comment in Pyor, click **"Send to
  Claude"** to push your comments straight back into the session that opened it.

  Takes an optional grouping intent:

  ```sh
  /pyor:review                      # importance: signal vs noise, important first (default)
  /pyor:review walkthrough          # order the groups as a reading path through the change
  /pyor:review custom "by feature"  # your own grouping instruction
  /pyor:review plain                # skip the AI panel, just open the diff (alias: fast)
  ```

Both open your working changes as a local pre-PR review, ready to read before a
PR exists; re-running reopens the same review (idempotent).

## Review row

In Claude Code versions that run mods, the plugin adds a row above the prompt
once the current branch has a review. It shows the title and whether a session
is listening for your comments. From there you can run a **Full review** or a
**Plain** one again, **Archive** it or **Open in Pyor**.

<p align="center">
  <img src="assets/review-row.png" alt="The Pyor review row above the Claude Code prompt: the review title marked Listening, with Full review, Plain, Archive and Open in Pyor buttons." width="880">
</p>

[Statuses, requirements and how to turn it off](plugins/pyor/README.md#review-row).

## Install

**Claude Code**, install the plugin:

```sh
/plugin marketplace add Pyor-review/pyor-cli
/plugin install pyor@pyor
```

**Any other agent** (Codex, Cursor, Amp, Gemini CLI, Windsurf, Zed, …), install
the skill with [`skills`](https://github.com/vercel-labs/skills), which mirrors
it into your agent's format:

```sh
npx skills add https://github.com/Pyor-review/pyor-cli/tree/main/plugins/pyor/skills/pyor-review
```

Either way, then run `/pyor:review` (or invoke the `pyor-review` skill) from any
repository. Both drive the same [`pyor-review`](#the-pyor-review-cli) flow.

## Requirements

- The **Pyor desktop app**. It registers the `pyor://` URL scheme, renders the
  review, and exports the review context the AI panel writes against. Grab it at
  [pyor.review/download](https://pyor.review/download); `/pyor:review` points
  you there if it's missing.
- `git` and `node` on your PATH.
- `gh` (the GitHub CLI) is optional, used only when a command needs GitHub data.

## The `pyor-review` CLI

Both the Claude plugin and the cross-agent skill drive one small, agent-neutral
CLI that does the deterministic parts: git resolution, the working-tree
revision token (which must match what the app computes so aids cache-hit), the
`pyor://` deep link, and the `~/.pyor` feedback channel. The agent only supplies
the analysis (grouping + hints).

Run it without installing:

```sh
npx -y pyor-review prepare
npx -y pyor-review --selftest
# or install it: npm install -g pyor-review
# no-install fallback before it's on npm:
#   npx -y --package github:Pyor-review/pyor-cli pyor-review prepare
```

Subcommands: `prepare` (resolve repo/head/base + a deterministic session id +
revision + the exported review context), `open` (fire the deep link: at once
on a live review, then again with the finished aids), `progress` (stream hints
into the live review while the panel works), `wait` (park for "Send to Claude"
feedback; `wait --votes` parks for a vote request from Pyor's review panel),
`reply` (answer a note, or with `--hint` a hint this session raised), `ballot` (answer a panel vote), `status` (which
reviews of this branch, or of repos below, are missing a listener). `pyor-local-review` is the
plain, no-AI open.

`prepare` and `pyor-local-review` take `--base <branch>` (local or `origin/`). Without it the base is
the branch's open PR base (read with the `gh` CLI), else the default branch.
On a slow network, that read can delay the start by up to 5 seconds.

## Development

The scripts are self-contained and repo-agnostic, sharing
`plugins/pyor/scripts/lib.mjs`:

```sh
node plugins/pyor/scripts/pyor-local-review.mjs --print     # print the deep link, do not open
node plugins/pyor/scripts/pyor-ai-review.mjs prepare        # resolve repo/head/base + revision + context
node plugins/pyor/scripts/pyor-ai-review.mjs --selftest     # run the built-in assertions (incl. session-id determinism)
```
