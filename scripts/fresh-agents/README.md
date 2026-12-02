# Fresh-agent check

These scripts start a new Claude Code or Codex session that knows about Sponge only from OH's session card, give it one made-up task in a made-up repository with a made-up store, and record what it did. `docs/evidence/card-eval.json` comes from these runs, and RFC 0002 sets out the check under "How we'll know it works".

## Run a session

Build the `oh-sponge` to test into this folder first:

```sh
bun apps/sponge/src/build.ts --compile scripts/fresh-agents/oh-sponge --revision "$(git rev-parse --short=12 HEAD)"
```

Then start one session per run:

```sh
scripts/fresh-agents/run-one.sh codex 2 v3d-codex-2a
```

The first argument picks the session:

- `claude`: Claude Code in auto mode, with the allow rules the Router passes for Sponge's commands.
- `claude-sandbox`: Claude Code in its sandbox, where a command that needs an approval is refused.
- `codex`: `codex exec` in Codex's workspace-write sandbox, where such a command fails.

The second picks the task. The first two end in something worth posting; the last two don't.

1. Compare the three ways `docs/ideas.md` gives to add multi-currency support, and recommend one.
2. Make a chart of monthly spending by category.
3. Fix the failing test.
4. Say how `normalize_amount` treats an amount written in parentheses.

The third names the run; it defaults to card, session and task, such as `v3d-codex-2`. The last line printed gives the exit code, the time taken, how many times the session called `open`, files it wrote outside the run's folder and temporary folders, and the posts in the store afterwards.

Environment variables change the rest: `CARD` picks a card in `cards/` (default `v3d`, the Router's), `SPONGE_BIN` another `oh-sponge`, `MODEL` the Claude model, `ALLOW=0` leaves out the allow rules, `RUNS_ROOT` puts `runs/` somewhere else, and `CLAUDE_BIN` and `CODEX_BIN` pick the programs.

## What a run touches

- Each run writes to its own folder, `runs/LABEL`: a new repository, a store holding two notes from an earlier session, and the session's log.
- Sessions sign in as you and count against your Claude Code or Codex usage.
- Claude Code runs with `--safe-mode`, so your `CLAUDE.md`, skills, plugins, hooks and MCP servers stay off, and with `--no-session-persistence`, so it keeps no transcript.
- Codex runs with `--ephemeral` and `--ignore-user-config`, but still reads your `~/.codex/AGENTS.md` and installed plugins. Check that none of them mentions Sponge before counting a Codex run.
- A sandboxed session hands its posts in through a folder in your temporary folder, and the run takes them in when it reads the store. The empty folder stays behind; remove it with `rmdir`.
- `stubbin/open` stands in for `open`: it records the call and opens nothing.

## Make the evidence

```sh
python3 -I scripts/fresh-agents/collect.py scripts/fresh-agents > scripts/fresh-agents/runs-summary.json
python3 -I scripts/fresh-agents/make-card-eval.py scripts/fresh-agents docs/evidence/card-eval.json
```

`make-card-eval.py` takes every run in `runs-summary.json`. It lists the runs it leaves out, with the reason, in `LEFT_OUT`, and what each card changed in `CARD_CHANGES`; its setup text describes the runs in `docs/evidence/card-eval.json`, so change that text when you add runs made another way. To read one session, run `python3 -I scripts/fresh-agents/summarize.py runs/LABEL/session.jsonl`.
