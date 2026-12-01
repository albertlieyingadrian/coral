---
name: oh-sponge
description: Sponge, the person's reading list and link memory across every Claude Code and Codex session on this Mac, through the `oh-sponge` command. Use it when the person asks to save a link for later, asks for something a person or agent sent or opened in an earlier session ("the article I sent you last week", "that paper about learned indexes", "what did we read about WAL checkpoints"), or asks what is on their reading list. It is not the separate `sponge` command, which holds contacts, messages and mail.
---

# oh-sponge

Sponge keeps every link that people and agents send, open or save in any session on this Mac, with who did it, when, in which session, and the sentence around it. It reads new transcript lines by itself, so links you write in replies are recorded without any step from you. The person reads the same links as a reading list in a panel under Chat and Terminal in OH.

## Find a link

```sh
oh-sponge search sqlite wal checkpoint          # words from the title, the address or what was said around it
oh-sponge search crdt talk --by human
oh-sponge recent --view all --since 7d          # everything from the last week, newest first
oh-sponge recent                                # the reading list
oh-sponge show https://www.sqlite.org/wal.html  # who sent or opened it first, then every time it came up
```

- Search matches words; you judge meaning. A page about the same thing often uses other words (the question says "Rust", the page says "tokio"). So when the person names a time ("this week", "yesterday", "a few weeks ago"), list that window with `recent --view all --since …` (`--since 7d` for "this week") and pick from it yourself; then search for anything the window doesn't settle.
- Without a time, search with the words the page or the conversation would have used: the site (`youtube`, `arxiv`), title words, the topic. If nothing fits, try other words or fewer words, then list a likely window, before saying it isn't there.
- `--by human` keeps links a person sent or saved; `--by agent` keeps links agents sent or opened.
- `--view`: `reading` (sent or saved, without the person's own work; the default for `recent`), `visited` (pages agents opened), `work` (the person's own PRs, CI runs, previews and dashboards, even ones they sent), `saved`, `archived`, `all`. Without `--view`, search covers every link, archived ones too, and ranks own work lower.
- `recent` shows 25 links and `search` 10; the last line of `recent` says how many there are. Pass `--limit N` to see more.
- `--kind paper,video,docs,post,discussion,repo,pr,issue,code,package`, `--site HOST`, `--since 7d|24h|2026-11-01`, `--json` (an object: `search` is the id, `hits` the results).
- For the person's own PRs, issues and CI, use `gh`: Sponge keeps own work for 14 days only.

When you answer, give the title and the address, and say who sent or opened it and when, as the output shows. Quote what was said around a link only as far as the person needs it.

## Say how it went

Every `search` and `recent` ends with a search id such as `s7k2m9p`. Once you know whether Sponge had what you were looking for, say so with one command. The person is trying Sponge for two weeks and decides from these answers whether to keep it, so a miss counts as much as a find.

```sh
oh-sponge feedback s7k2m9p 2                    # result 2 was what you needed
oh-sponge feedback s7k2m9p none --found URL     # none was; the answer turned out to be at URL
oh-sponge feedback s7k2m9p none                 # none was, and you found it nowhere else
oh-sponge feedback s7k2m9p 1 --noise 3,4        # result 1 was it; 3 and 4 should not have come up
oh-sponge feedback --note "titles of YouTube links are just 'YouTube'"   # anything else about Sponge
```

- Answer for the search that settled the question. If you tried several and none settled it, answer for the last one.
- Say `none` after you have looked where else it could be (the transcripts, `gh`, the web) or are sure it isn't anywhere. When you found it elsewhere, pass `--found` with its address: Sponge then works out whether it had the link and ranked it too low, or never had it.
- Skip it when there was nothing specific to find, such as the person asking what is on their reading list.
- Use `--note`, in a sentence, for what got in the way: a wrong title, a kind of link Sponge missed, a result that misled you. Leave out anything private from the session.

Sponge only counts these answers during the trial. They don't change its ranking.

## Save a link

```sh
oh-sponge add https://example.com/post --by human --note "for the migration work"
```

- When the person asks you to save a link, pass `--by human`: the link is theirs, and Sponge records that you relayed it. Put their reason in `--note`, in their words.
- Without `--by human` the save is yours. Save on your own only something the person should find later that you are not already sending them in a reply.
- `oh-sponge rename URL TITLE` gives a link a better title. `oh-sponge archive URL` takes it off the reading list; `unarchive` puts it back.

## In a sandbox

Run these commands as usual, without asking for approval first. Where your session may not write Sponge's store:

- `search`, `recent` and `show` still read it. They say so when they could not read other sessions' newest lines first.
- `add`, `archive`, `unarchive`, `rename` and `feedback` answer `Handed in`. Sponge applies them the next time it runs outside the sandbox, so a link you just saved is not in `search` yet.
- When a command says nothing was recorded, ask the person to let you run that one command outside the sandbox.

## What is kept

Saved links, links a person sent, and links an agent sent a person are kept for good. The person's own work (PRs, CI, previews, dashboards, their own sites, local servers) is kept 14 days, even when they sent it; saving one keeps it. Everything else agents mentioned or opened is kept 30 days. `oh-sponge show URL` says how long a link stays.

## Care

The store holds sentences from the person's sessions. Keep them on this Mac: never paste search output into a web form, an issue, a PR or another service unless the person asks for that text there.
