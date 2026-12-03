# Pyor for Claude Code

Open the working changes of the current git repository as a **local pre-PR
review** in the [Pyor](https://pyor.review) desktop app, before a PR exists.

<p align="center">
  <img src="https://raw.githubusercontent.com/Pyor-review/pyor-cli/main/assets/pyor-review.png" alt="A Pyor local pre-PR review: changes grouped by AI into labelled folders, with an inline hint pointing at a risk, and a Send to Claude button." width="900">
</p>

## Install

```sh
/plugin marketplace add Pyor-review/pyor-cli
/plugin install pyor@pyor
```

## Commands

- **`/pyor:review`** — the primary command, AI-reviewed by default. A panel of
  fresh sub-agents reads the diff across three lenses (correctness, simplicity,
  security) and hands Pyor **file groups** and short **inline hints**. The
  reviewers get no context from the calling session, so the review isn't biased
  by whoever wrote the code. After you read and comment in Pyor, **Send to
  Claude** pushes your comments back into the session that opened it.
- **`/pyor:review plain`** — skip the panel and just open the diff.

Takes an optional grouping intent: `importance` (default), `walkthrough`, or
`custom "<instruction>"`.

The diff is measured against the branch's open PR base (read with the `gh` CLI),
else the default branch, so a stacked PR is reviewed against its parent. Pass
`--base <branch>` (local or `origin/`) to choose
another. On a slow network, reading the PR can delay
the start by up to 5 seconds.

## Review row

<p align="center">
  <img src="https://raw.githubusercontent.com/Pyor-review/pyor-cli/main/assets/review-row.png" alt="The Pyor review row above the Claude Code prompt: the review title marked Listening, with Full review, Plain, Archive and Open in Pyor buttons." width="880">
</p>

In Claude Code versions that run mods, a row above the prompt follows the
current branch's review: its title and status (**Not started**, **Listening**,
**Not listening** or **Archived**, plus **app closed**), with **Full review**,
**Plain**, **Archive** and **Open in Pyor** buttons. It works on macOS, Windows
and Linux, and stays hidden outside a git branch or before Pyor has been
launched. The title, **Archive** and **Archived** need a Pyor app that writes
`~/.pyor/review-state.json`.

To hide the row and keep `/pyor:review`, turn off **Show the review row** in the
terminal's `/config`, or set it in `~/.claude/settings.json`:

```json
{ "pluginConfigs": { "pyor@pyor": { "options": { "show_review_row": false } } } }
```

### What the row runs and sends

The row is a mod (`hooks/register.tsx`). It starts one program, the plugin's own
`node <plugin folder>/scripts/row.mjs`: when a session starts, every 15 seconds
after that, with `open` or `archive --session <id>` when you press **Open in
Pyor** or **Archive**, and once more after an archive to refresh the row. Before Pyor has been launched, that script stops there.
Otherwise it runs:

- `git`, to find the repository, branch and base.
- `gh pr view`, to read the branch's PR base when no review has recorded one, at
  most once every five minutes for each repository and branch. `gh` contacts GitHub with your own sign-in.
- The system URL opener (`open`, `xdg-open` or `cmd /c start`), only when you
  press **Open in Pyor** or **Archive**.

Under `~/.pyor` it reads the review context and state files, the review records
(all of them, to find this branch's base) and the listener files. It writes one
cached base per repository and branch to `row-base/`. Once the app confirms an
**Archive**, it overwrites that review's listener files to release them. It also
checks whether the app and listener processes are still running (signal 0).

The mod makes no network request of its own. The opener passes a `pyor://` link
to the app on your machine: for **Open in Pyor**, the repository path, branch,
base, session id, title, agent name, CLI version and install method; for
**Archive**, the review id.

It runs a slash command only when you press a button: `/pyor:review` for **Full
review** and `/pyor:review plain` for **Plain**. Those commands do their own
work: the full review checks the npm registry for a newer CLI, and its sub-agents
read your diff, which goes to the model like anything else in your session.

With the row turned off, the mod does none of the above. The plugin's other hooks
(`hooks/hooks.json`) still run.

## Skill

`skills/pyor-review` is the same flow for any other agent (Codex, Cursor, Amp,
Gemini CLI, Windsurf, Zed). It drives the same agent-neutral CLI.

## Requirements

- The **Pyor desktop app**, which registers the `pyor://` URL scheme and renders
  the review. Get it at [pyor.review](https://pyor.review).
- `git` and `node` (>= 18) on your PATH.

The CLI itself sends your code nowhere: it resolves git state locally and
hands the app a `pyor://` deep link.

## Links

- Source and issues: [Pyor-review/pyor-cli](https://github.com/Pyor-review/pyor-cli)
- MIT licensed.
