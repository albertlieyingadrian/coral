---
name: oh-links
description: The person's reading list and link memory across every Claude Code and Codex session on this Mac. Use it when the person asks to save a link for later, asks for something a person or agent sent or opened in an earlier session ("the article I sent you last week", "that paper about learned indexes", "what did we read about WAL checkpoints"), or asks what is on their reading list.
---

# oh-links

`oh-links` keeps every link that people and agents send, open or save in any session on this Mac, with who did it, when, in which session, and the sentence around it. It reads new transcript lines by itself, so links you write in replies are recorded without any step from you.

## Find a link

```sh
oh-links search sqlite wal checkpoint          # words from the title, the address or what was said around it
oh-links search crdt talk --by human
oh-links recent --view all --since 7d          # everything from the last week, newest first
oh-links recent                                # the reading list
oh-links show https://www.sqlite.org/wal.html  # who sent or opened it first, then every time it came up
```

- Search matches words; you judge meaning. A page about the same thing often uses other words (the question says "Rust", the page says "tokio"). So when the person names a time ("this week", "yesterday", "a few weeks ago"), list that window with `recent --view all --since …` (`--since 7d` for "this week") and pick from it yourself; then search for anything the window doesn't settle.
- Without a time, search with the words the page or the conversation would have used: the site (`youtube`, `arxiv`), title words, the topic. If nothing fits, try other words or fewer words, then list a likely window, before saying it isn't there.
- `--by human` keeps links a person sent or saved; `--by agent` keeps links agents sent or opened.
- `--view`: `reading` (sent or saved, without the person's own work; the default for `recent`), `visited` (pages agents opened), `work` (the person's own PRs, CI runs, previews and dashboards, even ones they sent), `saved`, `archived`, `all`. Without `--view`, search covers every link, archived ones too, and ranks own work lower.
- `recent` shows 25 links and `search` 10; the last line of `recent` says how many there are. Pass `--limit N` to see more.
- `--kind paper,video,docs,post,discussion,repo,pr,issue,code,package`, `--site HOST`, `--since 7d|24h|2026-11-01`, `--json`.
- For the person's own PRs, issues and CI, use `gh`: Links keeps own work for 14 days only.

When you answer, give the title and the address, and say who sent or opened it and when, as the output shows. Quote what was said around a link only as far as the person needs it.

## Save a link

```sh
oh-links add https://example.com/post --by human --note "for the migration work"
```

- When the person asks you to save a link, pass `--by human`: the link is theirs, and Links records that you relayed it. Put their reason in `--note`, in their words.
- Without `--by human` the save is yours. Save on your own only something the person should find later that you are not already sending them in a reply.
- `oh-links rename URL TITLE` gives a link a better title. `oh-links archive URL` takes it off the reading list; `unarchive` puts it back.

## What is kept

Saved links, links a person sent, and links an agent sent a person are kept for good. The person's own work (PRs, CI, previews, dashboards, their own sites, local servers) is kept 14 days, even when they sent it; saving one keeps it. Everything else agents mentioned or opened is kept 30 days. `oh-links show URL` says how long a link stays.

## Care

The store holds sentences from the person's sessions. Keep them on this Mac: never paste search output into a web form, an issue, a PR or another service unless the person asks for that text there.
