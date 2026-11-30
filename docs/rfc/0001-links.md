# RFC 0001: Links, a shared reading list and link memory for OH

Status: MVP built, on trial. Not shipped to the owner's store yet.

**In one line:** every link a person or an agent sends, opens or saves, in any Claude Code or Codex session on this Mac, lands in one local store. People read it as a dark reading list in a panel under Chat and Terminal; agents query it with the `oh-links` command.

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

A sighting's id is a hash of the source entry and the link, so reading a transcript again adds nothing twice. When an agent saves a link because the person asked, the sighting says the person saved it, `via: relay`, and names the agent.

Everything else is derived from sightings and marks, and can be rebuilt from them:

- links: counts, authors, kind, own work or not, title
- sessions
- link state
- the search index

**Marks** hold the person's state for a link: archived, read position and title. Each mark is a last-writer-wins record with a hybrid logical clock stamp and a device id.

**Devices:** each store has a device id. `oh-links export` writes sightings and marks as JSON lines, and `import` merges them. Merging two stores is a union of sightings plus the latest mark per field, so the order of merging doesn't matter. This is the peer-to-peer seam. No server or account is involved, and a later sync service or a Sponge account would carry the same records.

## What shows where

- **Reading list** (the default view): links that are saved, plus links a person or a top-level agent sent that are not noise.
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

- Both windows are settings in `~/.config/oh/links.json`.
- Pruning runs at most hourly, when the store is used. The search index is merged at most weekly so pruned words leave the disk.
- Re-reading a transcript cannot bring back pruned rows, and two merged devices end up with the same rows.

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

**Next experiment: semantic search.** Embed titles and contexts locally, then repeat the same held-out eval. Keep it only if it beats recency listing on the reading list.

## Agents

`apps/links/SKILL.md` teaches the `oh-links` command. Fresh agents (Claude Sonnet 5.5, with only the skill and a sandboxed made-up store) were run twice (`skill-eval.json`):

- **Round 1:** 15 of 18 correct.
  - They missed pages on the same topic written in other words.
  - They kept the person's own previews on the reading list.
  - They couldn't tell who sent a link first.
- **Round 2,** after the fixes in the reading-list rule, the skill, `recent` and `show`: 8 of 8 correct, at 3 tool calls per agent.

The owner's store was hashed before and after each round and did not change.

Not tested yet:

- whether an agent picks the skill from its description alone
- Codex agents
- the owner's real questions

## In OH

`oh-links serve --json` serves the page on 127.0.0.1 under a random secret path. It prints `{url, port}`, indexes new transcript lines every 20 seconds, and stops when its input closes.

The Oh.app panel:

- **Placement and lifetime:** a panel below Chat and Terminal that runs that server and keeps it running while the app is open. One page is shared by every session.
- **Links:** only the page stays inside the panel. Every other link opens in the default browser.
- **Off by default.** Turning it on in Settings moves Command-J from switching Chat and Terminal to showing and hiding the panel. ⌘2 and ⌘3 still switch.

The panel has one tab. The tab strip, with app × device tabs, waits until there is a second app.

## Coral

`packages/coral` is the shared library that Links is built on, for Sponge and later local apps:

- SQLite with numbered migrations and a copy before each upgrade
- hybrid logical clocks
- `serveLocal`: a small Bun server that only answers 127.0.0.1 under a secret path, checks Host, Origin and Sec-Fetch-Site, accepts JSON-only writes, and sends a strict CSP
- dark design tokens and a few React parts

## Links and the Usage panel

The two line up:

- Every Links session is a Usage thread (756 of 756).
- Every own PR link is in the ledger's PR table (1,359 of 1,359).
- They join on session id, and on repo plus PR number, with SQLite `ATTACH`.

They stay two files because the Usage ledger promises never to keep prompt text or replies, while Links must keep the sentence around each link.

Later, ohd's transcript scanner, which already reads every transcript, should feed both. For the MVP, Links keeps its own indexer.

## Out of scope for the MVP

- cloud sync, accounts, a Sponge subscription, web or mobile apps
- fetching titles over the network (off)
- more apps in the panel and a search engine across local apps

## Trial and kill criterion

Run it for two weeks on the owner's Mac with the panel on. It earns more work only if both of these hold:

1. **Usefulness:** in those two weeks, the owner or an agent finds at least five links through Links that they would otherwise have searched transcripts, the browser or chat for.
2. **Upkeep:** the store stays under 60 MB and the panel never slows Chat or Terminal.

If the reading list is too long to read, narrow the default to links a person sent or saved before judging. If neither condition holds, remove the panel and keep only the command.

## Open questions for the owner

- **Name:** call it Links inside OH, or Sponge?
- **Command-J:** should it switch to the panel when Links is on?
- **Reading list scope:** should it include links agents sent, or only what people send and save?
- **Bundling:** should Oh.app bundle `oh-links` and Bun, or find an installed one?
- **Real store:** OK to upgrade and prune the owner's store, which takes a backup first?
- **Open source:** should coral be public?
