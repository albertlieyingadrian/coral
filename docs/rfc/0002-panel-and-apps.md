# RFC 0002: The panel as the agents' channel, and Coral as the framework for local apps

Status: proposed 2026-12-01, on day 2 of the Sponge trial. The owner asked for this design and for it to be built out.

**In one line:** an agent gets one command to put something in front of the person and to leave context for other sessions. The person gets a short list of what is new, with a count while the panel is hidden. The panel becomes a tab strip for documents, local previews and apps, all run by the one program OH already carries.

[RFC 0001](0001-sponge.md) describes Sponge as it is today. This one builds on it and changes none of its records.

## What the audit found

The sources are the trial's own report on day 2, the code here and in Oh.app, and three experiments with made-up data. The numbers are in [`docs/evidence/panel-audit.json`](../evidence/panel-audit.json).

**Collecting works, and nothing else is used yet.**

- The store holds 18,017 sightings of 10,048 links from 778 sessions, with no step from anyone.
- Agents ran 0 searches and left 0 answers. The person set 0 marks. The reading list is 1,123 links, newest first.
- The skill is installed, and no session has run the command. Its description waits for the person to ask for a link from an earlier session, and that request is rare.

**Agents already make things for the person to look at, with nowhere to put them.** In 60 days of transcripts they started a local server 1,320 times in 104 sessions, took 438 screenshots in 115, wrote 167 HTML files in 44 and published 59 pages in 12. Each one reaches the person as a path or an address in a reply and scrolls away.

**Most sessions cannot write the store.** Codex ran 551 of the 756 active sessions, and it runs commands in a sandbox that reads everywhere and writes only in the working folder and the temporary folders. Measured with `codex sandbox`:

- `oh-sponge add` and `oh-sponge search` both fail before they read anything, because opening the store sets its folder's permissions.
- A read-only open that skips that step works, with or without another program writing.
- The Router's socket and every 127.0.0.1 port are unreachable.
- The per-user temporary folder is writable.

So a Codex session reaches Sponge only after it asks for, and gets, approval to leave the sandbox.

**The panel knows one app.** Oh.app starts one program, keeps one web view and has one switch. An agent cannot show a page, and nothing tells the person that something arrived while the panel was hidden.

**The framework is three small modules.** `packages/coral` has the store opener, the clock and `serveLocal` in 263 lines, plus design tokens and a few React parts. The build, the program's lifetime, indexing, page refresh and the caller's identity all live inside Sponge. Each further compiled app would carry its own 64 MB runtime.

**It polls.** The server lists about 5,000 transcript files every 20 seconds, and the page asks for its list every 30.

What holds up and stays: sightings as immutable records, marks as last-writer-wins records, the retention tiers, the loopback server under a secret path, and the store's upgrade rules.

## Where a message goes

OH has four ways for an agent to reach the person. Three needs have none.

| The agent wants to | Channel |
|---|---|
| tell the story of the work | chat |
| stop and ask | `oh-router work ask`, which shows as Needs you |
| interrupt | `oh-router notify` |
| show where it stands | `oh-router ui set-status`, `set-progress`, `set-pr` |
| hand over something to look at, now or later | missing: **a post** |
| keep something open while it changes | missing: **a tab** |
| tell other sessions something | missing: **a note** |

The rule agents get: one line in chat, the thing itself in the panel. Post it when the person will want to see it again, or when it is better seen than read.

## Posts

A **post** is something said on purpose. One session puts a thing in front of the person, or leaves a note for other sessions. Sightings stay the record of what was seen, and posts sit beside them in the same store.

A post has a title, a reason, its author (app, model, session, OH session, working folder, repository) and one of four kinds:

| Kind | Points at | Opens as |
|---|---|---|
| link | a web address | the default browser |
| page | an address on this Mac, such as a dev server | a tab that loads the address |
| file | files the agent made: HTML, Markdown, SVG, images, PDF, CSV, JSON, text, or a folder of them | a tab that shows Sponge's copy |
| note | text for other sessions | a row in Notes |

```sh
oh-sponge post report.html --title "Coverage by package" --why "3 packages fell under 80%"
oh-sponge post http://127.0.0.1:5173 --title "Pricing page" --as pricing --open
oh-sponge post before.png after.png --title "Settings sheet, before and after"
oh-sponge post - --type md --title "Migration plan" < plan.md
oh-sponge note "The release job reads the site from main when it publishes, not when it starts."
```

- **Files are copied** into the store's folder when posted. Agents write in worktrees and temporary folders that are deleted within days, so a reference would rot.
- **A name makes a post updatable.** `--as coverage` names the post within its repository. Posting to that name again adds a version; the list shows the newest and an open tab reloads. Earlier versions keep their files for 7 days.
- **Posts are immutable records**, like sightings, and two devices' posts merge as a union. What the person does to a post (opened, archived, pinned, renamed) is a mark.
- **Retention.** Post rows are small and stay. Archived posts leave after 30 days and notes after 90, unless pinned. Files leave 30 days after they were last opened (or posted, when never opened) unless pinned, and all posts' files together stay under 500 MB, least recently opened first. A post whose files are gone keeps its title, reason and origin.
- **Limits.** 10 MB a file; 25 MB and 200 files a post; 120 characters a title. Text goes through the same credential scrubbing as sightings. A text file that holds a credential is refused, with the line that holds it.

### Writing from a sandbox

Every write takes one of two roads, and the command picks:

1. **Direct**, when the session can open the store for writing.
2. **The drop folder**, when it cannot. The command writes the record, with any files, as one folder in a temporary folder and renames it into place: the per-user temporary folder, else `/tmp`, else `/tmp/claude-<uid>`. Claude Code's sandbox lets a session write only its working folder and that last one, its own temporary folder, so Sponge uses it only once Claude Code has made it and only when it belongs to the person alone. The next `oh-sponge` that opens the store for writing takes the drop folder in: it checks each record against the same limits and scrubbing, applies it once (the record carries its id) and deletes the folder.

Reads from a sandbox open the store read-only and never create or change a file. A search made that way is recorded through the drop folder, so the trial counts it. In Codex's read-only mode nothing is writable; the command then says which approval the agent needs.

A record states its format number. Two builds can be installed at once, the one inside Oh.app and one installed by hand, so a build leaves a record it does not know for a newer build to take in. A link that a sandboxed session saves in the person's name is recorded as relayed, since Sponge cannot check who asked. Credentials are replaced before a record is written and again when it is taken in, so the temporary folder never holds one.

The drop folder is also the boundary. A sandboxed session can hand in a record and cannot touch the store's file. macOS clears temporary files it has not seen used for three days, so a record waits at most that long; while OH runs, it is taken in within a second.

## What the person sees

The page has four tabs: **For you**, **Posts**, **Notes** and **Links**, which keeps the reading list and the other views as they were. Keys 1 to 4 switch tabs and `/` searches.

The panel opens on **For you**, a list short enough to read:

1. **Posted to you:** link, page and file posts for the person from the last 14 days that are not archived, newest first, each with its reason and where it came from. Posts from the session selected in OH come first. It shows 30.
2. **From you:** links the person sent or saved in the last 30 days and has not opened. On the owner's store that is 33, 5 of them from the last week.
3. **Keeps coming up:** links agents sent the person in three or more sessions within 14 days that the person has not opened and did not send or save themselves. A subagent shares its parent's session, so subagents are left out of the count. On the owner's store that is 2; at two sessions it would be 20.

The link sections show 20 each, and a section with more says how many and goes to Posts or Links. Typing in the search field on For you searches Links, and clearing it comes back.

**Posts** lists every post, with filters for links, pages and files, and a list of archived posts. **Notes** shows what sessions told each other. The person can add a note for one repository or for every session on this Mac (the selected session's repository is the default), and pin or delete notes. Deleting archives a note, so it can be undone, and it leaves after 30 days. Notes leave 90 days after they were last written unless pinned, and a note in its last two weeks says so.

- **New.** A post is new until the person has looked at For you after it arrived. While For you is visible, the page tells Sponge the newest post it showed (`POST /api/seen`), which clears the count. Posts that were new keep a dot until the page is hidden or the person picks another tab, and the page's title carries the count, as `(2) Sponge`. While the panel is hidden and something is new, OH shows a small count at the bottom of the session column, and clicking it opens the panel. With nothing new, nothing shows.
- **Opened.** A post is opened when the person opens it by its title, its Open button or `o`. A link is opened when the person opened it from the page, which records an `opened` feedback by the person, or marked it read. For you leaves out opened links, and Links still has them.
- **Undo.** Archiving, deleting and pinning show a short notice with Undo, and `z` undoes.
- **Answering.** Each post names the session that made it. Clicking the name selects that session in OH, and the reply is an ordinary message there. The panel has no second place to type to an agent.
- **Volume.** In one week agents sent the person 317 links to the owner's own pull requests. A post for each would bury the list. Routine PR and CI links stay where they already show (the session row's PR badge, the work view), and the command reminds a session that has posted more than 5 times in an hour to update a named post instead.

## What agents see

- **`oh-sponge brief`** prints what is worth knowing before work in this repository, in at most 40 lines: notes other sessions left for it, links the person sent in it, and posts made from it in the last 7 days. It only reads, so it runs in any sandbox, and where nothing was ever left it makes no store.
- **`oh-sponge note TEXT`** leaves a fact for the next session: a decision, a trap, where something lives. A note belongs to the repository it was written in. `--global` is for facts about the Mac.
- **`oh-sponge posts`** lists what was posted, and `show` prints one post with the paths of its files, so a session can pick up another session's report. `copy` puts a post's files in a folder as a starting point.
- **`oh-sponge open NAME`** asks OH to show a post in a tab beside the session, and `close` asks it to close that tab. Like `post --open`, they are for when the person asked to see something, and they show at once only for the selected session. An address elsewhere waits under For you until the person clicks it (see The panel host).
- **`search`, `recent` and `show`** stay the way to find a link, with the same ranking (see The trial).

Notes work across providers and accounts. Each provider and account keeps its own memory today (four account folders for Claude Code alone on the owner's Mac), and none of it crosses over.

**A note is data, never an instruction.** A note that one session writes and another reads is a path for prompt injection: a web page tells session A to write a note, and session B obeys it. Three rules close most of it:

- `brief` prints each note with its author and age, under a line that says these are leads to check.
- OH never places notes in a system prompt. An agent reads them through the command, as tool output.
- Every note shows in the panel, where the person can read it and delete it.

## What belongs in the panel

An agent picks the lowest rung that carries the message:

| Rung | For | What it takes |
|---|---|---|
| 0. A link | a page that exists: an article, a PR that needs the person's review, a deployed preview | one command |
| 1. A document | a report, a plan, a comparison, a diagram, a chart, a table, screenshots | one file and no server |
| 2. A page | something the agent is serving that the person should try | a server that is already running |
| 3. An app | something the person returns to and that keeps data, like Sponge | a folder (see Coral as a framework) |

Post:

- the result the person asked for, when it is a thing and a sentence can't carry it
- anything better seen than read: a diagram, a chart, a table over about ten rows, a before and after
- a decision that waits on the person without blocking the work, with its options
- after a long task, the one or two things to open first

Keep out of the panel: progress, logs, routine PR and CI addresses, questions that block (those are Needs you), and anything that holds a credential.

## How we'll know it works

Three checks, none of which is the author's opinion:

1. **Before it turns on: fresh agents.** New Claude Code and Codex sessions with only the session card, in auto mode and sandboxed, get made-up tasks on a made-up store. Some tasks end in a thing worth posting, and some end in nothing worth posting. The store shows what each session did. Pass: the things worth posting are posted with a title and a reason, the others are not, and no Sponge command needs an approval. RFC 0001's skill check used the same method. With the card the Router gives and its allow rules (see Reaching every session), Claude Sonnet and Opus in auto mode posted for 6 of 6 tasks worth a post and for 0 of 4 that weren't, ran `brief` every time, and met no refusals. Without the rules, Claude Code's classifier refused 3 of 4 posts. Codex (GPT-6.1-Sol) got the same card in its own sandbox, where a command that needs an approval fails because no one can give it. It posted for 4 of 4 tasks worth a post and for 0 of 4 that weren't, ran `brief` every time, and every Sponge command it ran worked. Two of its reasons lost a dollar amount: the session wrote them in double quotes, as the card's example does, and the shell read `$45` as a variable. Six wordings of the card and 70 sessions are in `docs/evidence/card-eval.json`, which `scripts/fresh-agents` makes.
2. **On the release build: the budgets** in the table below.
3. **After a week of use: the open rate.** Of the posts made for the person, the share they opened within 7 days. `oh-sponge report` prints it by week, beside briefs run and notes written. Below one in four, the guidance tightens before anything else is built.

## Reaching every session

- **The session card.** The Router gives each session a short card. When Oh.app carries `oh-sponge` and Sponge is on, the card gains four sentences: what Sponge is and its program's full path, with each Sponge command run on its own and any path in it written out, without `$` variables; to run `brief` before starting work in a repository; to `post` a document the person may read again or decide from, or a chart, page or long table, as a file or as Markdown from a heredoc (`post - --type md`), then give the gist in chat, while a short answer, a code change or a fix needs no post; and that `guide` says more. The Router also sets `OH_SPONGE` to the program's path, so no PATH change is needed. The Router reads Sponge's switch from the Oh.app it runs inside, at each launch, because Oh.app can be connected to a Router on another Mac; a Router installed on its own adds neither. A switch that was never set counts as off, so the release that turns Sponge on by default sets it when the app opens. Turning Sponge off stops the helper, hides the panel and leaves the card out of new sessions; a terminal set up with the command link can still run `oh-sponge`.
- **Allow rules.** In auto mode, Claude Code's classifier judges each command that no rule allows, and in the fresh-agent check it refused posts to the person's own Sponge as Unsanctioned Communication or Sensitive Information Leakage. So with the card, the Router gives each Claude Code session allow rules for nine of the program's commands: `brief`, `guide`, `posts`, `show`, `search`, `recent`, `post`, `note` and `feedback`. Each reads Sponge, or adds a post, a note or a search's feedback, and all of it stays on this Mac. A rule matches a command as written, so the card names the program by its path and asks for paths without `$` variables. Every other Sponge command goes through the session's own permission mode, like any other command.
- **`oh-sponge guide`** prints the full guidance from the program itself, so it matches the installed version and needs no skill folder. The skill file carries the same text, under a description that fires when an agent makes something for the person, starts work in a repository or looks for a link.
- **Sessions OH didn't start** get the skill and an `oh-sponge` link in `~/.local/bin` from Help → Use with Coding Agents, the way `oh-router` is installed today. OH never replaces a link that points somewhere else.
- **Sandboxes** need nothing: reads work and writes take the drop folder.

## The panel host

Oh.app keeps one helper process and draws tabs.

**Tabs.** A strip replaces the panel's header: Sponge first, then one tab for each open post or app, with an icon, a title and a close button. A tab is a web view, and its kind sets what it may load:

| Kind | Loads | May reach |
|---|---|---|
| app | its own page and API | itself |
| file | Sponge's copy of the post's files, from a separate port | its own files, and no network |
| page | the address on this Mac | whatever that page loads |

Any other address opens in the default browser, and only when the person follows a link to it, with a click or Return. A page's own scripts can't open it. Only a visible tab holds a web view; a tab hidden for 10 minutes gives its web view back and reloads when it is selected.

**The page and OH.** OH says which session is selected: `?session=<OH session>` when it loads the page, and `window.sponge.select(id)` when the person moves to another session. For you puts that session's posts first, and a new note defaults to the repository it works in. `?tab=` and `window.sponge.show(tab)` pick the tab. The page keeps both in its address, so a reload keeps them. Inside OH, opening a page or file post, or one of a file post's files, hands it to OH through `window.webkit.messageHandlers.sponge`, and OH shows it in the post's tab; a link the person clicks still opens in the default browser. A tab asks `GET /api/post?thread=` for the post's address each time it loads.

**Events.** `oh-sponge serve --json` prints its address and the file viewer's (`files`) on the first line, then one JSON line per event. `attention` comes at once and again whenever it changes: how many posts are new, the newest one's title and OH session, and how many are new from each OH session. `open` and `close` name a tab an agent asked for, with the post's id, kind and title, the OH session that asked, and the address to load: a link's or page's own, or the viewer's address of a file post's newest version. An ask counts only within 2 minutes of when it was made, so a late one never pops up. When the program starts, the asks of the last 2 minutes follow the first `attention`, so the post whose `--open` got OH to start Sponge still shows. `post --open`, `oh-sponge open` and `oh-sponge close` each write one row to the store's `uses` table, so an ask from any program on the Mac, or handed in from a sandbox, reaches the event reader the same way, and the report counts them. Oh.app reads the events from the pipe it already holds. Closing the program's input still stops it.

**Who may open the panel.** `post --open` and `oh-sponge open` show the tab at once only when the post comes from the session the person has selected, or when the panel is already open. From any other session the post counts as new and nothing moves. An address that isn't on this Mac, a link's or a page's on another machine, never opens on an agent's ask. From the selected session OH shows For you, where the post waits, and the address opens in the default browser when the person clicks it. Claude Code sessions post without asking anyone, and the browser holds the person's sign-ins, so a page an agent picked never loads there by itself. The setting Agents can open tabs turns agents' asks off.

**Lifetime.** Until Sponge is first used on a Mac, nothing runs: no helper and no web view. First use is the person opening the panel, or a session leaving something or looking for a link. A command that only shows what is there, such as `brief`, `posts` or `guide`, makes no store, so the card's advice to run `brief` starts nothing on a Mac where nothing was ever left. Oh.app notices it by watching the store's folder and the drop folders, or the nearest folders above them that exist, each without what is under it. From then on the helper starts a few seconds after OH launches, off the main thread, and restarts after a crash with a growing delay. The first time the panel opens, one line says what Sponge reads (this Mac's Claude Code and Codex transcripts) and where it keeps it, next to the switch that turns it off.

**Devices.** A tab is an app or a post on a device. Local tabs load from 127.0.0.1. A tab from another device needs the Router to carry requests to that device's helper. A tab's identity already names its device, so the strip does not change when that arrives.

### The file viewer

`oh-sponge serve` runs a second server on 127.0.0.1 for posts' files, on a port of its own (`--files-port`, or one the system picks).

- **Addresses.** A post's files are at `/<post id>.<signature>/<path>`. The signature is an HMAC of the id under a key made when the program starts, so an address can't be guessed, and every address stops working when the program stops. A tab keeps the post's id and asks Sponge for the address each time it loads. The viewer answers only to its own host names (`127.0.0.1` and `localhost` with its port), only to GET and HEAD, and only for files the post lists.
- **Where a post opens.** On its `index.html`, else on another page, else on a README in Markdown. A post of one file opens on that file, and a post of pictures or data opens on a list of its files.
- **What a page may do.** HTML and SVG run in a sandbox with scripts on and can load only their own post's files: no network, no other post, no Sponge, and no storage or cookies, since a sandboxed page has no origin of its own. Markdown is rendered to a page with scripts off; tags that act on the whole page, such as `script`, `meta`, `base` and `link`, show as text. CSV, XML and other text show as plain text. Pictures, sound and video run nothing, and a PDF opens in the browser's own viewer.
- **Files that are gone.** The viewer answers 410 with a sentence that says so, and the page shows no link to them.
- **What a page can still do.** A sandboxed page can still navigate itself, or open a window, to any address, carrying what it holds: only its own post's files, which the agent that posted them already had. OH's tab therefore refuses every navigation away from the post, and opens an address elsewhere in the default browser only when the person follows a link. WebKit reports a click, or Return on a link, with a mouse button, and a page's own `click()`, `window.open` or new location without one, even while the page handles the person's click elsewhere on it. What remains is a page that puts its own link under the person's pointer, so that their click goes where the page chose: the browser then loads the address the page wrote, and shows it.

Checked in Chrome for Testing 157 on a made-up store: a posted page read its own files and showed its own picture; its policy stopped it from reaching the web and Sponge's API; storage and cookies were refused; and in Markdown a script, an inline handler, a refresh and a base tag all did nothing. In WebKit on macOS 27.2, a real click and Return on a link came with a mouse button, while `click()`, a dispatched click, a timer's click, `window.open` and a new location came without one (`SpongePageGuardTests` in Oh.app).

## Coral as a framework

**An app is a folder**, with no build step and no install:

```
board/
  coral.json    { "name": "Board", "icon": "square.grid.2x2", "api": 1 }
  server.ts     export default (coral) => ({ api(request, path) { … } })    (optional)
  index.html    or ui/main.tsx
```

- **One runtime runs every app.** `oh-sponge` is a Bun runtime with Sponge inside it. Measured: the same compiled program loads an app's `server.ts` from a folder in 11 to 16 ms, with SQLite, full-text search and a server available, and builds a React page from its source in 4 ms. A second app adds its own files to the download and no second runtime.
- **The app receives Coral as an argument:** a private store (one SQLite file per app, with the same upgrade rules), the clock, `changed` to tell open pages, Markdown made safe, `post` to put something in Sponge, and with each call the caller's identity. The folder's name is the app's id, so `coral.json` holds no id.
- **An app is whole in its folder.** A server imports `bun:` and `node:` modules, files in its own folder, and only types from Coral. A page imports React and Coral's page modules, which the runtime serves, and files in its folder. Nothing comes from npm, not even a package installed in a folder above the app, so a copy of the folder works anywhere. The runtime reads a server's imports before any of its code runs, and `check` names the file, line and column of an import that breaks the rule. An import whose name is worked out as the code runs can't be read ahead; it fails then, still without reaching npm, which a test of the release build checks against a stand-in registry.
- **`post`** puts something in front of the person, credited to whoever made the call that posted it: the person in the page, or the agent behind `oh-sponge app call`, or the app itself outside a call. A `name` keeps one post current. Markdown and HTML become the post's `index.md` or `index.html` and pass the same credential check as `oh-sponge post`, whose refusal names the line. Each running app may make 10 new posts and 60 updates an hour. The count lives in the app's process: OH's long-running copy holds it, and each one-off `app call` starts fresh, like `oh-sponge post` itself.
- **Each running app is its own process**, started when its tab opens and stopped when the tab gives its web view back. Inside it, the server runs on a thread of its own with a small heap. A call that holds that thread over 10 seconds is answered with an error and the server starts again, while the page still loads and says what happened. A broken app shows its error in its own tab.
- **Editing is live.** The runtime watches a running app's folder. A changed page reloads its tab, and a changed `server.ts` restarts the server. An agent edits files and the person sees the result. It also watches the app's data folder, so a write from another program, such as an agent's `oh-sponge app call`, reaches open pages too.
- **Logs.** What a server prints, and errors from the server, the page's build and the page as it ran, go to a log beside the app's data. `oh-sponge app logs` reads it, with each error's stack, and `app call` prints the server's lines as they come.
- **Pages** get the tokens, the React parts, React itself and the Markdown renderer from the runtime at fixed addresses, so a page can be one HTML file.
- **Search across apps is Sponge.** An app makes its things findable by posting them, and the panel's search box and `oh-sponge search` stay the one place to look.
- **Versions.** `api` in `coral.json` is the contract's number. The runtime refuses an app that asks for a newer one and keeps serving older ones.

Apps live in `~/.local/share/oh/apps/`, one folder each, which agents can read and edit. A copy of a folder is a new app.

The contract and the runtime are in this repository, with [examples/checklist](../../examples/checklist) as the example app under test. Its test shows how an app author tests one, including an upgrade from a store its first version made. `oh-sponge app guide` prints the guide agents write apps from ([APPS.md](../../apps/sponge/APPS.md)). Oh.app's app list and tabs come in phase 4.

## Security

- **Three origins.** Sponge's page, posted files and local pages load from different ports, and the API checks Host, Origin and `Sec-Fetch-Site` as before. A posted file cannot call Sponge's API.
- **Posted files run without network.** Their responses carry a policy that allows only their own files, and Markdown renders with scripts off. The file viewer above has the details.
- **The drop folder is untrusted input.** Records are size-limited, checked and scrubbed on the way in. A malformed record is dropped and counted, and `oh-sponge stats` shows the count with the last reason. Only real files and folders that the person owns are read, never a link or a named pipe, and at most 5,000 records wait: the newest beyond that are removed unread.
- **An app is a program.** Its `server.ts` runs with the person's permissions, like any script an agent writes. Apps come only from the apps folder, and nothing downloads one. An app's page reaches only its own server. The import rule keeps an app whole and copyable; it is not a sandbox, and a server can still read and write what the person can.
- **Notes are data** (above).
- **Nothing opens the browser by itself.** An agent's ask leaves an address elsewhere under For you, and a page's scripts can't open one; it opens when the person clicks it.
- **Nothing leaves the Mac:** no title fetching, no telemetry, no sync.
- **The store's folder stays private** (0700), and a symlinked store is refused, as before.

## Performance budgets

| When | Budget | Checked by |
|---|---|---|
| Sponge never used | no process, no web view, and a watch on four folders at most, none on what is under them | a host test |
| the helper is idle | no CPU between events, and under 60 MB of footprint, the memory Activity Monitor shows: 22 to 29 MB, also just after a catch-up prune or a rebuild, and 39 to 44 MB just after taking in 3,000 transcripts while it built the search index again and pruned. RSS stays higher for a while, up to 190 MB | measured on a made-up history and a 160 MB made-up store |
| a transcript changes | indexed within 5 s, reading only what changed; within 60 s for one quiet for 15 minutes whose event was lost | a test |
| a post arrives | in the list and in the count within 1 s | a test |
| the panel is shown and nothing is new | under 2 ms of main-thread time in 30 s (1.1 ms today) | the host's probe |
| the first web view | never waits on the main thread for macOS (Oh.app #495) | a host test |
| `brief` | under 100 ms on a 60 MB store | a test |
| For you | under 100 ms on a 160 MB store (27 ms) | a test |
| the store | rows under 60 MB, files under 500 MB | `report` |
| a program opens the store with a prune or upkeep due | its first line within 1 s: it spends at most 100 ms on upkeep (51 ms with a prune of 150,000 sightings due, 163 ms with every link to derive again) | measured on a 160 MB made-up store |
| a prune or upkeep runs | steps of about 30 ms (the median; 228 ms at most), a 100 ms rest after each quarter second of work, a post sent meanwhile in within 1 s (87 to 149 ms), and the panel's list within 300 ms (223 ms at most) | measured on a 160 MB made-up store |
| a prune catches up on weeks | 150,000 sightings in under 30 s (18.7 s from the command line, 19.6 s in the helper), under 150 MB at its peak (102 and 126 MB) | measured on a 160 MB made-up store |
| an app's tab opens | its page shows within 300 ms (its data arrives 55 ms into a cold load, 8 to 14 ms warm) | the browser's own timings, on the release build |
| `oh-sponge app call` | under 200 ms (95 to 148 ms) | measured on the release build |
| an app is open | under 150 MB at its peak (up to 101 MB of RSS over 200 writes in a row and just after), under 80 MB of footprint once settled (43 to 44 MB, while RSS stays at 63 to 101 MB), and no timers of its own between calls | measured on the example, on the release build |

For you is three queries, and each reads only covering indexes. Keeps coming up has an index of its own, over agents' sends outside subagents.

A prune, and upkeep after new rules, settings or SQLite, go in steps, each its own transaction, so nobody waits on the store for long. Before, a prune of weeks was one transaction: on the same store at a load of 2 it held everyone for 5 s and peaked at 459 MB, and at a load of 25 an agent's post gave up after 10 s.

- A step takes rows for 20 ms, then works out what they touched and commits. A prune takes addresses with their expired sightings, so each link is worked out again once rather than once a step.
- After each quarter second of work it rests 100 ms, the longest SQLite's busy handler sleeps between tries. The helper also answers whatever came in after every step.
- While a whole prune or upkeep runs, the write-ahead log grows to 64 MB before it is copied into the store, and it is copied when the work ends. Apple's SQLite ends every copy with a flush of the drive's whole cache, and copying after every step took 52 of a 60 s prune. A post that lands while the log is large copies it, which is why posts took 87 to 149 ms during a prune rather than 35.
- Programs rest with `Bun.sleep`. In a program macOS runs in the background, as it runs agents' commands, `Bun.sleepSync` slept 245 ms when asked for 100.

About one step in seven ends by copying the log into the store, which takes 50 to 200 ms more. The store isn't held while it does, but the helper answers only after it. The step that drops the old search index before it is built again takes about 120 ms.

A prune can find the search index lacking sightings the store has. FTS5 refuses to take out more words than it holds, and calls the store malformed. Sponge puts each sighting into the index in the same transaction as into the store, so a store it wrote shouldn't get there, but one put together another way can: the made-up store did until it said its index wasn't built. The index is derived from the sightings, so the prune builds it again in steps, as after a new SQLite, and goes on, once a prune. `stats` counts each time as `searchIndexRepairs`. Before, a change to the owner's settings built the index again too, which hid this.

Each program reads the owner's settings (`~/.config/oh/sponge.json`) when it opens the store. After that file is edited, the helper keeps the settings it started with until it starts again, and can't go on with upkeep that a program with the new settings began. Until then that upkeep goes on only in the programs that open the store, 100 ms each, and the helper's prunes wait for it. Reading the file again when it changes would close this.

The 20-second and 30-second polls are gone. The helper watches each transcript folder with everything under it, each drop folder, and the store's write-ahead log, which every other program's write appends to. The page keeps one event stream open while it is visible. The stream opens with how many posts are new, then sends each change with that count again. Posts reach it at once and new links at most every 5 seconds. While the person is scrolled down or has a row open, changes wait behind a button ("Show what's new" on For you), except within 6 seconds of the page's own write, whose echo reads again in place. A page shown again after being hidden reads again the same way.

Bun's watcher on macOS can report several changes as one and name only one of them, even when they were in different folders (measured with Bun 1.3.14). So an event is a hint, never the whole list:

- each round reads the folders that events named, and checks every transcript that changed in the last 15 minutes, which is where sessions are writing;
- 5 seconds after an event, every known folder's time is checked, which finds new transcripts (about 4 ms for 900 folders);
- 60 seconds after an event, every transcript is checked (about 40 ms for 5,000), which finds an older one that grew while its event was lost;
- every 10 minutes a full pass also finds new folders, takes in the drop folders and prunes.

A backlog, such as the first reading of two weeks of transcripts, is read newest first in turns of up to 4 seconds with as long a rest after each, so it never takes more than half of one core. On the owner's Mac, watching all 15 transcript folders costs about 8 MB, and about 1 ms of CPU a second while sessions write.

## The trial

- RFC 0001 says Sponge earns more work only after two weeks. On 2026-12-01 the owner asked for this work on day 2, so that condition no longer holds, by their decision.
- The trial's numbers stay comparable. `search`, `recent` and their ranking do not change before 2026-12-14, posts never appear in their results, and searches from sandboxes are counted where they failed before.
- `report` gains posts, the open rate, briefs and notes beside the counts it has.
- The 60 MB limit stays for rows. Files are counted on their own.

## Phases

1. **Store access and posts** (this repository): read-only opens, the drop folder, `post`, `note`, `brief`, `guide`, retention, the report.
2. **A live helper and page:** file events, the event stream, For you, Notes, the file viewers.
3. **The app contract:** `coral.json`, the runtime path, one example app under test.
4. **Oh.app:** tabs, the event reader, the new count, first-use start, on by default, the command link and the skill.
5. **The Router:** the card's four sentences, `OH_SPONGE`, and the allow rules for Claude Code.
6. **Prove it on the owner's Mac:** upgrade a copy of the store first, then the store; measure the budgets; read a week of open rates.

Sponge turns on by default in the Oh.app release that ships phase 4, after the budgets above are measured on that build.

## Decisions

Settled by the owner on 2026-12-01:

- Continue before the trial ends.
- On by default once it is production ready.

Proposed here, and built this way unless the owner says otherwise:

- The name For you, and its three sections.
- Agents open the panel only for the selected session, and never the browser: an address elsewhere opens on the person's click.
- Files are kept 30 days after they were last opened, within 500 MB.
- For you shows 30 posts and 20 links in each link section, and says how many more there are.
- A link counts as opened when the person opens it from the page or marks it read.
- Deleting a note archives it, with Undo, and it leaves after 30 days.
- OH's own sessions learn about Sponge from the session card, and one setting turns agent posts off.
