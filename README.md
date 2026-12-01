# Coral

Coral is a small library for apps that run on your own Mac and keep their data there. It gives a Bun program a SQLite store that copies itself before each schema upgrade, a web server that only this Mac can reach, and a dark React UI kit.

Sponge is the first app built on it. It keeps one reading list and link memory across every Claude Code and Codex session on a Mac: the links people and agents send, open and save, who did it, when, and what was said around each one. Agents search it with the `oh-sponge` command, and people read it as a page that it serves on the Mac.

## Try Sponge on made-up sessions

You need [Bun](https://bun.sh) 1.3.14 on macOS or Linux. This run reads nine made-up sessions and leaves your own transcripts alone:

```sh
git clone https://github.com/hraness/coral.git && cd coral
bun install --frozen-lockfile
demo=$(mktemp -d)
export OH_SPONGE_TRANSCRIPTS=$demo/transcripts OH_SPONGE_DB=$demo/sponge.sqlite OH_SPONGE_CONFIG=$demo/sponge.json
bun scripts/demo-transcripts.ts $demo/transcripts
bun apps/sponge/src/cli.ts index
bun apps/sponge/src/cli.ts search crdt talk
```

The search finds the talk that "you" sent three weeks earlier, with the sentence it came in:

```text
1. youtube.com/watch?v=Kp7wZ2rN4xA
   https://www.youtube.com/watch?v=Kp7wZ2rN4xA
   video · youtube.com · you sent it 21d ago in “Local-first sync design”
   “Watch this before we pick a sync design: https://www.youtube.com/watch?v=Kp7wZ2rN4xA, the talk on CRDTs for local-first apps”
```

`bun apps/sponge/src/cli.ts serve` shows the same store as a reading-list page on 127.0.0.1, and `--help` lists every command.

## Use it on your own sessions

Without those variables, Sponge reads the transcripts in `~/.claude/projects` and `~/.codex/sessions`, and in the folders that `CLAUDE_CONFIG_DIR` and `CODEX_HOME` name. It keeps its store in `~/.local/share/oh/sponge/sponge.sqlite` and its settings in `~/.config/oh/sponge.json`. `search` and `recent` read new transcript lines first, for up to about two seconds.

- `bun apps/sponge/src/build.ts --compile OUT` builds one program with the page inside it, which needs no Bun or source to run.
- [`apps/sponge/SKILL.md`](apps/sponge/SKILL.md) teaches an agent the commands. Install it as a skill for Claude Code or Codex.

An agent's sandbox often lets a session read your files and write only in its working folder and the temporary folders. Sponge works there too:

- `search`, `recent`, `show`, `stats`, `report` and `export` read the store and change no file near it.
- `add`, `archive`, `unarchive`, `rename` and `feedback` answer `Handed in`. They leave a small record in a private temporary folder, and the next `oh-sponge` that runs outside the sandbox applies it. A search is counted the same way.
- `index`, `prune`, `import` and `serve` run outside the sandbox.

## What Sponge keeps

- The reading list holds the links a person sent or saved and the links agents sent a person in their replies. A person's own work stays off it: their pull requests, CI runs, previews, dashboards and sites.
- Those links stay for good. Own work stays 14 days and everything else agents mentioned or opened 30 days. Both windows are settings.
- Everything stays on your Mac. Sponge makes no network requests, and its page answers only on 127.0.0.1 under a secret path.
- Before Sponge stores an address or the sentence around it, it replaces credentials it recognizes, such as API keys, tokens in queries and passwords in addresses.
- The store still holds sentences from your sessions, so treat it like the transcripts it comes from.

## The library

`packages/coral` exports:

- `@hraness/coral/sqlite`: a store with numbered migrations that copies the file before each upgrade, and that a program without write access to its folder can still read
- `@hraness/coral/drop`: a private temporary folder where a program that may not write a store leaves records, with files, for one that may. The reader checks each one as untrusted input
- `@hraness/coral/hlc`: hybrid logical clocks
- `@hraness/coral/serve`: `serveLocal`, a Bun server that answers only on 127.0.0.1 under a secret path, checks `Host`, `Origin` and `Sec-Fetch-Site`, accepts only JSON writes and sends a strict content security policy
- `@hraness/coral/ui` and `@hraness/coral/ui/tokens.css`: dark design tokens and a few React parts

It isn't published to npm. Use it as a workspace package, as `apps/sponge` does.

## Check it

`bun run typecheck` and `bun test` run every check. The tests build their own transcripts and stores. [docs/rfc/0001-sponge.md](docs/rfc/0001-sponge.md) explains Sponge's design, and [docs/evidence](docs/evidence/README.md) holds the measurements behind it.

## License

MIT. To report a vulnerability, see [SECURITY.md](SECURITY.md).
