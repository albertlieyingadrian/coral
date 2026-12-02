# Coral apps

An app is a small tool you make for the person: a folder with a page and, when it keeps anything, a server with a SQLite store of its own. OH shows each app in `~/.local/share/oh/apps` as a tab. The person uses the page, and agents read and change the same data with `oh-sponge app call`, so the page is also a place where you and the person work on one thing together.

Make one when the person will come back to something: a checklist, a tracker, a queue, a dashboard over their data, a form they fill in each week. For a result they read once, post a page with `oh-sponge post` instead.

## Start

```sh
oh-sponge app new reading-queue --name "Reading queue" --icon books.vertical
oh-sponge app check reading-queue
oh-sponge app call reading-queue POST items '{"text":"The WAL paper"}'
oh-sponge app call reading-queue GET items
```

`new` makes a working app: a list the person can add to, tick and clear. Change it into what the person needs, and run `check` after each change. Before making one, run `oh-sponge app list`: changing an app the person already has is often better than adding a second.

A fuller example, which records whether the person or an agent ticked each step and shares itself in Sponge, is [examples/checklist](https://github.com/hraness/coral/tree/main/examples/checklist) in Coral's repository.

## The folder

```
reading-queue/
  coral.json     { "name": "Reading queue", "icon": "books.vertical", "api": 1 }
  server.ts      answers the page's calls to api/… and keeps the data   (optional)
  ui/main.tsx    the page, in React                                     (or index.html)
  ui/style.css   imported by the page
```

- The folder's name is the app's id: lowercase letters, digits and dashes.
- `coral.json` holds `name` (the tab's title, up to 60 characters), `icon` (an SF Symbol name), `api` (the contract it was written for: 1) and, if you like, `description` (one sentence).
- A copy of the folder is a new app with data of its own.
- The data lives apart from the code, in `~/.local/share/oh/apps-data/ID`, so you can edit, replace or copy the code without touching it. Never write into the app's own folder from its server: every change there reloads the app.
- An app made elsewhere with `--in DIR` keeps its data apart from an installed copy's, so working on it never touches the person's data. Copy the folder into the apps folder to install it.

## The server

`server.ts` exports a function that receives `coral` and returns `{ api }`:

```ts
import type { Coral, Migration } from "@hraness/coral/app";

const migrations: Migration[] = [
  { version: 1, up: (db) => db.exec("CREATE TABLE items (id INTEGER PRIMARY KEY, text TEXT NOT NULL)") },
];

export default (coral: Coral) => {
  const db = coral.store(migrations);
  return {
    async api(request: Request, path: string) {
      if (path === "/api/items" && request.method === "GET") return coral.json(db.query("SELECT * FROM items").all());
      // Return nothing for a 404.
    },
  };
};
```

What `coral` holds:

- `coral.store(migrations)`: the app's SQLite store (a `bun:sqlite` Database), made and upgraded the first time it opens. Migrations are numbered from 1 and each runs once. Add new ones at the end and never edit one that has run: the person's data depends on it. Before a migration runs on a store that has data, a copy is kept next to it. `coral.store(migrations, "cache")` opens a second store.
- `coral.json(value, status?)`: a JSON response.
- `coral.post({ title, why, url | markdown | html, name, open })`: put something in front of the person in Sponge, under For you, credited to whoever made the call. The returned `link` opens the post in OH and `markdown` is ready to paste in a reply. Give it a `name` to keep one post current instead of adding more. It throws when Sponge refuses: text that looks like a password or key (the message names the line), more than 10 new posts or 60 updates in an hour, or no Sponge on this Mac. Catch it and pass the message on.
- `coral.changed()`: tell open pages the data changed. A call that writes tells them by itself; use this after a write made outside a call, such as on a timer.
- `coral.markdown(text)`: Markdown as HTML that is safe to show.
- `coral.now()`, and `coral.app`: `id`, `name`, `folder` and `data` (a private folder for files the app keeps).

`api` receives a third argument, `call`. `call.caller` says who called: `{ kind: "human" | "agent", via: "page" | "command", app }`. Use it to credit, never to lock: any program the person runs can call an app.

How it runs:

- The server has a thread of its own. A call may hold it for 10 seconds at most; a server that holds it longer is stopped and started again.
- Import `bun:` and `node:` modules, files in the folder, and types from `@hraness/coral/app` with `import type`. Nothing else: no npm packages, even one installed in a folder above the app, and no files outside the folder, so a copy of the folder works on its own. `check` names the file, line and column of an import that breaks this.
- What it prints goes to the app's log, and a thrown error answers 500 with its message and logs the stack.

## The page

`ui/main.tsx` exports a React component as its default:

```tsx
import { api, useData } from "@hraness/coral/page";

export default function App() {
  const items = useData<{ id: number; text: string }[]>("items"); // GET api/items, read again when the data changes
  return (
    <main>
      <ul>{items.data?.map((item) => <li key={item.id}>{item.text}</li>)}</ul>
      <button className="c-button" onClick={() => api("items", { body: { text: "New" } })}>Add</button>
    </main>
  );
}
```

A page can import `react`, `react-dom/client`, `@hraness/coral/page`, `@hraness/coral/ui`, CSS files and files in the folder, including `import type` from `../server.ts` so the page and the server share their types. Nothing else: no npm packages and no files outside the folder.

From `@hraness/coral/page`:

- `api(path, init)`: calls the server. `"items"` means `api/items`. An object as `body` goes as JSON and makes the call a POST unless you name a method. A JSON answer comes back parsed, and an error status throws an `ApiError` carrying the server's message.
- `useData(path)`: `{ data, error, loading, reload }`. It reads again whenever the app's data changes, whoever changed it: this page, another one, an agent's `oh-sponge app call`, or the server's timer.
- `onChange(fn)`: the same signal, for code outside React.
- `markdown(text)`: Markdown as HTML that is safe to show.

The look: OH's dark colours, fonts and base styles come first, as CSS variables: `--bg`, `--panel`, `--raised`, `--text`, `--muted`, `--dim`, `--line`, `--accent`, `--danger`, `--human`, `--agent`, `--radius`, `--font`, `--mono`. Use them rather than fixed colours, so every app looks like part of OH. `c-button` and `c-button--primary` style buttons the way OH does.

From `@hraness/coral/ui`: `Chip` (with `tone="human"` or `tone="agent"` to show who did something), `Avatar`, `Kbd`, `SearchField`, `timeAgo(iso)`, `useKeys({ "/": fn })` and `cx(...classes)`.

A plain `index.html` works too. Its scripts, inline or not, can import `@hraness/coral/page`, and handlers such as `onclick` work.

What a page can't do: load anything from the internet (scripts, fonts, images or calls), or reach another app. Bring what it needs into the folder. Browser storage doesn't last between runs, so keep everything that matters in the store.

## Check, call and read the log

- `oh-sponge app check ID`: checks `coral.json`, loads the server against an empty store (which also proves the migrations run from nothing) and builds the page.
- `oh-sponge app call ID METHOD PATH [BODY]`: calls the server as you, on the person's data. Open pages update at once. `-` as the body reads standard input.
- `oh-sponge app logs ID`: what the server printed, and errors from the server, the page's build and the page as it ran in OH, with their stacks. Read it when the person says the app misbehaves.
- `oh-sponge app serve ID`: serves the app on 127.0.0.1 to try it in a browser. Edits show at once.

An agent in a sandbox may only read the apps' data, so its calls can read and its writes fail. Ask to run the command outside the sandbox when you need to write.
