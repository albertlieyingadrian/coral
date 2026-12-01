# RFC 0001: Sponge, a shared reading list and link memory for OH

Status: MVP built. On a two-week trial on the owner's Mac since 2026-11-30.

**In one line:** every link a person or an agent sends, opens or saves, in any Claude Code or Codex session on this Mac, lands in one local store. People read it as a dark reading list in a panel under Chat and Terminal; agents query it with the `oh-sponge` command and say whether it found what they needed.

**Name.** This started as Links. On 2026-11-30 the owner named it Sponge, the product it grows into. The older Sponge library for contacts, messages and mail keeps the `sponge` command and its own files, so this one's command is `oh-sponge`. Its files are `~/.local/share/oh/sponge/sponge.sqlite` and `~/.config/oh/sponge.json`.

## Why

These numbers come from 60 days of transcripts on the owner's Mac (`docs/evidence/links-evidence.json`, counts only):

- 4,999 transcript files (32 GB). Of the 756 sessions active in the window, 464 mention at least one link.
- 20,174 sightings of 10,665 distinct links.
- The person sent 63 of those links. Agents and automations account for all the others.
- 1,075 links came up in two or more sessions. Of the 63 the person sent, 13 came up again in other sessions, and the person sent 3 of them again themselves.
- The noise filter hides 3,094 of the 10,665 links, mostly the person's own work: PRs and other GitHub work (1,758), their own sites (420), dashboards (391), CI runs (326) and previews (87).
- 1.13 million more address occurrences sit in tool output, approval reviews, search results and compaction summaries. That is 56 times the indexed sightings. They are not indexed.

So the memory exists, but it is spread across sessions no one can search. Nothing in OH today answers "the talk I sent you a few weeks ago."

## The model

A **sighting** is one link seen once. It records:

- who: a person, an agent (app, model family, subagent or not), or an automation (command output, task notification, SDK)
- the relation: sent, visited, mentioned or saved
- when, the session and project, and the device
- the label if one was written, the sentence around the link, and a note

A person's prompt and a top-level agent's reply **send** a link. Links in a prompt one agent writes for another, and in a subagent's reply, are **mentioned**. A sighting's id is a hash of the source entry and the link, so reading a transcript again adds nothing twice. When an agent saves a link because the person asked, the sighting says the person saved it, `via: relay`, and names the agent.

Everything else is derived from sightings and marks, and can be rebuilt from them:

- links: counts, authors, kind, own work or not, title
- sessions
- link state
- the search index

**Marks** hold the person's state for a link: archived, read position and title. Each mark is a last-writer-wins record with a hybrid logical clock stamp and a device id.

**Devices:** each store has a device id. `oh-sponge export` writes sightings, marks, searches and feedback as JSON lines, and `import` merges them. Merging two stores is a union of records plus the latest mark per field, so the order of merging doesn't matter. This is the peer-to-peer seam. No server or account is involved, and a later sync service or a Sponge account would carry the same records.

## What shows where

- **Reading list** (the default view): links that are saved, plus links a person or a top-level agent sent that are not noise. That is what agents send in their replies and what the person sends and saves.
  - Noise covers own work (PRs, issues, commits, CI, previews, dashboards, the person's own sites) plus local addresses, placeholders and links that carried a credential.
  - Own work stays off the reading list even when the person sent it. That rule moved 31 of 1,127 reading-list links on the owner's store.
- **Other views:** visited (pages agents opened), work, saved, archived and all.
- **Search** without a view covers every link and ranks own work lower. PRs stay searchable but are easy to filter out with `--kind` and `--view`.

## Retention and size

The tier is set on each sighting when it is written:

| Tier | What | Kept |
|---|---|---|
| keep | saved links; links a person sent; links a top-level agent sent the person (none of them noise) | for good |
| work | noise, including own work, even when the person sent it | 14 days |
| research | everything else: mentions, pages agents opened, subagent and automation links | 30 days |

- Both windows are settings in `~/.config/oh/sponge.json`.
- Pruning runs at most hourly, when the store is used. The search index is merged at most weekly so pruned words leave the disk.
- Re-reading a transcript cannot bring back pruned rows, and two merged devices end up with the same rows.
- Searches nobody judged leave after the research window; judged searches and all feedback stay (see below).

Measured on a throwaway copy of the owner's store (19,132 sightings over 26 days):

- The store is 33 MB, or 29.5 MB pruned.
- The version 2 upgrade took 1.8 s. It adds no rows, removes none, and writes a full copy of the store first.
- Projected: about 100 MB after a year, then about 60 MB a year from links kept for good. Without the tiers, about 660 MB a year.

## Search

- SQLite FTS5 with plain `unicode61` words over title, address and context. The index is contentless, so rows leave it with the exact words they went in with, and its statistics stay right after pruning.
- Ranking:
  - bm25 weights: title 6, address 3, context 1.
  - Matches on every word rank first.
  - Small boosts for kept links, more sessions and recency; noise is scaled by 0.6.

Held-out retrieval eval (`docs/evidence/retrieval-eval.json`):

- Method: take a link seen in two or more sessions. Build a query from the words around its latest sighting, with the address words removed. Search only what existed before that moment, outside that session.
- Distinctive-word queries find the link in the top ten 18% of the time.
- Listing by recency alone finds it 29% of the time.
- Read plainly: words alone are weak at finding a page by topic, because the page often uses other words.

Two ideas were tried and dropped:

- **Page text** (fetch summaries and search-result titles; `page-text-eval.json`). Top-ten recall went 0.178 → 0.180, random-word queries got worse, and the pruned store grew from 29.5 MB to 45.5 MB.
- **Porter stemming** (`stemming-eval.json`). Top-ten recall fell from 0.179 to 0.158.

What worked instead: the skill tells agents to list the time window the person names, then judge meaning themselves.

**Next experiment: semantic search.** Embed titles and contexts locally, then repeat the same held-out eval and the feedback replay below. Keep it only if it beats recency listing on the reading list and moves real misses up.

## Feedback

The held-out eval asks a made-up question. Feedback asks the real ones: every time an agent or the person looks for something in Sponge, did it have it?

**Search ids.** Every `oh-sponge search` and `recent` stores one small row: when, who (person or agent, app, session), the words, the filters and the keys of up to 100 results. It prints a short id such as `s7k2m9p` with a one-line reminder of how to answer.

**Answers.** An agent, or the person, answers with the id:

| Command | Verdict |
|---|---|
| `oh-sponge feedback ID 2` | `helped`: result 2 was what was needed |
| `oh-sponge feedback ID none --found URL` | `missed`: none was; the answer was at URL |
| `… --noise 3,4` | results 3 and 4 should not have come up |
| `oh-sponge feedback --note TEXT` | anything else about Sponge |

- An answer's id is a hash of what it says and who said it, so answering twice records it once.
- Notes and found addresses go through the same credential scrubbing as sightings.
- **A miss is placed when it is recorded:** Sponge looks up the found address as of the search's time. Either it had not seen it yet (**not in Sponge**: a gap in what is collected), or it had (**in Sponge**: a ranking problem), with the rank the same search gives it. Recording this at answer time keeps the answer right after the link is pruned or the ranking changes.

**The panel.** Typing in the panel's search box records nothing. Opening a result records the search it came from, once per search, and an `opened` answer. Opening a link from a list without searching is counted on its own and is not a find.

**Report.** `oh-sponge report [--since 7d] [--json]` prints how the trial is going, in plain sentences: searches by agents and sessions, how many were answered, finds, misses split into not-in-Sponge and in-Sponge with their rank, notes, sites flagged as noise, and the store's size against the limit. `oh-sponge report --json` gives the same numbers for a dashboard.

**Using it to improve.** Nothing changes ranking during the trial, so the numbers describe one fixed system. Afterwards, `scripts/eval-feedback.ts --db COPY` replays every judged search as of its own time with the current code and prints, in aggregate only, where the wanted links land then and now (top 1, 3 and 10, reciprocal rank, moved up or down). A ranking change ships only if misses move up and what already helped doesn't move down. Not-in-Sponge misses point at the collector instead: a source it doesn't read, or links it drops.

## Agents

`apps/sponge/SKILL.md` teaches the `oh-sponge` command and asks for an answer after each search that had something specific to find. Its description sets it apart from the `sponge` command. Fresh agents (Claude Sonnet 5.5, with only the skill and a sandboxed made-up store) were run twice (`skill-eval.json`):

- **Round 1:** 15 of 18 correct.
  - They missed pages on the same topic written in other words.
  - They kept the person's own previews on the reading list.
  - They couldn't tell who sent a link first.
- **Round 2,** after the fixes in the reading-list rule, the skill, `recent` and `show`: 8 of 8 correct, at 3 tool calls per agent.

The owner's store was hashed before and after each round and did not change.

Not tested yet:

- whether an agent picks the skill from its description alone
- whether agents answer after searching without being reminded; the trial's answer counts show it
- Codex agents
- the owner's real questions

## In OH

`oh-sponge serve --json` serves the page on 127.0.0.1 under a random secret path. It prints `{url, port}`, indexes new transcript lines every 20 seconds, and stops when its input closes.

The Oh.app panel:

- **Placement and lifetime:** a panel below Chat and Terminal that runs that server and keeps it running while the app is open. One page is shared by every session.
- **Links:** only the page stays inside the panel. Every other link opens in the default browser.
- **Command-J:** with Sponge on, it shows and hides the panel instead of switching Chat and Terminal. ⌘2 and ⌘3 still switch.
- **Off by default** for everyone else; the owner turns it on for the trial.

The panel has one tab. The tab strip, with app × device tabs, waits until there is a second app.

## Bundling

Oh.app carries `oh-sponge` in `Contents/Helpers`, next to the Router helpers (hraness/oh-app #460):

- `bun build --compile` makes one arm64 program from the CLI with the built page inside it, served from memory: 64 MB, 24 MB compressed. `bun apps/sponge/src/build.ts --compile OUT` does both steps; `oh-sponge --version` prints the version and commit.
- **Reproducible.** The same coral commit, Bun release and output name give the same bytes. Bun signs its output itself instead of calling `codesign` (the signature's identifier is the file name, so the output must be called `oh-sponge`), so the Mac's tools don't enter into it. Built from a fresh GitHub fetch with Bun 1.3.14 downloaded from its release, an empty package cache and no package install scripts, e3baec1 gives exactly the bytes that run the trial on the owner's Mac.
- So Oh.app pins more than the Router does: the coral commit and tree, the Bun release archive's SHA-256 and the program's SHA-256 (`config/bundled-sponge.json`). `scripts/resolve-bundled-sponge.py` takes a staged copy, the cache or a build, and refuses any bytes but the pinned ones. The release workflow builds it before any signing secret exists, from a checkout made with a read-only deploy key of coral, as for the Router. Making coral public would remove the key.
- **Entitlement:** the program needs `com.apple.security.cs.allow-jit` and nothing else. Measured with an ad-hoc hardened signature: it runs without the entitlement, but JavaScriptCore falls back to its interpreter and a CPU-bound check took 28.5 s instead of 3.6 s. With it, 3.7 s. The release signs it with that entitlement alone and checks that, and the download qualifier runs `oh-sponge --version` from the notarized archive offline. The Router helpers are Rust and need none.
- `strip` is skipped: Bun's release build has no symbols to remove.
- The panel runs the program the `sponge.command` setting names, when set (a build from source), else the bundled one, else an `oh-sponge` in `~/.local/bin`, `~/.bun/bin`, `/opt/homebrew/bin` or `/usr/local/bin`.
- **Size.** OH's download is 27 MB, and Sparkle updates download the whole archive (no deltas), so every update grows by about 24 MB to about 51 MB, whether or not the panel is on.
- The skill isn't bundled yet. During the trial it is installed by hand on the owner's Mac; Oh.app can install it the way it installs the `oh` skill once Sponge stays.

## Coral

`packages/coral` is the shared library that Sponge is built on, for later local apps too:

- SQLite with numbered migrations and a copy before each upgrade
- hybrid logical clocks
- `serveLocal`: a small Bun server that only answers 127.0.0.1 under a secret path, checks Host, Origin and Sec-Fetch-Site, accepts JSON-only writes, sends a strict CSP, and serves its page from a folder or from memory
- dark design tokens and a few React parts

## Sponge and the Usage panel

The two line up:

- Every Sponge session is a Usage thread (756 of 756).
- Every own PR link is in the ledger's PR table (1,359 of 1,359).
- They join on session id, and on repo plus PR number, with SQLite `ATTACH`.

They stay two files because the Usage ledger promises never to keep prompt text or replies, while Sponge must keep the sentence around each link.

Later, ohd's transcript scanner, which already reads every transcript, should feed both. For the MVP, Sponge keeps its own indexer.

## Out of scope for the MVP

- cloud sync, accounts, a Sponge subscription, web or mobile apps
- fetching titles over the network (off)
- more apps in the panel and a search engine across local apps

## Trial and kill criterion

Two weeks on the owner's Mac, 2026-11-30 to 2026-12-14, with the panel on once Oh.app ships it. `oh-sponge report` counts the days from `trial.start` in `~/.config/oh/sponge.json`.

It earns more work only if both of these hold:

1. **Usefulness:** at least five **finds**. A find is a search an agent or the person answered with a result number, or a panel search the person opened a result from. Each search counts once.
2. **Upkeep:** the store stays under 60 MB and the panel never slows Chat or Terminal.

If the reading list is too long to read, narrow the default to links a person sent or saved before judging. If neither condition holds, remove the panel and keep only the command.

## Decisions

The owner settled the MVP's open questions on 2026-11-30:

- **Name:** Sponge, with the `oh-sponge` command.
- **Command-J:** shows and hides the panel when Sponge is on.
- **Reading list:** what agents send in their replies plus what the person sends and saves, which is the rule above.
- **Bundling:** inside Oh.app.
- **The owner's store:** upgraded and pruned for the trial, with a copy first.
- **Feedback:** agents say whether Sponge helped, and the answers are monitored and used to improve it (above).

Coral stays private for now.
