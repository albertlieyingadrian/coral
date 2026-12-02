/**
 * Checklist: steps to finish, ticked by the person or by an agent, with who ticked each one.
 *
 * An agent works with it through the same API the page uses:
 *
 *   oh-sponge app call checklist POST steps '{"steps":["Write the migration","Run it on a copy"]}'
 *   oh-sponge app call checklist PATCH steps/1 '{"done":true}'
 *   oh-sponge app call checklist POST share
 */
import type { Call, Coral, Migration } from "@hraness/coral/app";

// Each migration runs once, in order, the first time the store opens after it is added. The
// second shows how a store grows: add a migration at the end, and never edit one that has run.
const migrations: Migration[] = [
  {
    version: 1,
    up: (db) =>
      db.exec(`CREATE TABLE steps (
        id INTEGER PRIMARY KEY,
        text TEXT NOT NULL,
        added_at TEXT NOT NULL,
        done_at TEXT
      )`),
  },
  {
    version: 2,
    // Who ticked a step: "you" for the person, or the agent's program, such as claude-code.
    up: (db) => db.exec("ALTER TABLE steps ADD COLUMN done_by TEXT"),
  },
];

/** A step as the API gives it. The page imports this type, so the two can't drift apart. */
export interface Step {
  id: number;
  text: string;
  done: boolean;
  doneAt: string | null;
  doneBy: string | null;
}

/** Who to credit: "you" for the person, wherever they called from, or the agent's program. */
function who(call: Call): string {
  return call.caller.kind === "human" ? "you" : (call.caller.app ?? "an agent");
}

async function bodyOf(request: Request): Promise<Record<string, unknown>> {
  const body: unknown = await request.json().catch(() => null);
  return body && typeof body === "object" && !Array.isArray(body) ? (body as Record<string, unknown>) : {};
}

export default (coral: Coral) => {
  const db = coral.store(migrations);
  const steps = (): Step[] =>
    db
      .query<{ id: number; text: string; done_at: string | null; done_by: string | null }, []>("SELECT id, text, done_at, done_by FROM steps ORDER BY id")
      .all()
      .map((r) => ({ id: r.id, text: r.text, done: r.done_at !== null, doneAt: r.done_at, doneBy: r.done_by }));
  const insert = db.query<{ id: number }, [string, string]>("INSERT INTO steps (text, added_at) VALUES (?, ?) RETURNING id");

  return {
    async api(request: Request, path: string, call: Call) {
      if (path === "/api/steps" && request.method === "GET") return coral.json(steps());

      if (path === "/api/steps" && request.method === "POST") {
        // One step as {"text": "…"}, or several in order as {"steps": ["…", "…"]}.
        const body = await bodyOf(request);
        const texts = Array.isArray(body.steps) ? body.steps : [body.text];
        if (!texts.length || !texts.every((t): t is string => typeof t === "string" && t.trim() !== ""))
          return coral.json({ error: 'Send {"text": "…"} or {"steps": ["…", "…"]}, each with some text.' }, 400);
        const at = coral.now().toISOString();
        const ids = db.transaction(() => texts.map((t) => insert.get(t.trim(), at)!.id))();
        return coral.json({ ids }, 201);
      }

      const one = /^\/api\/steps\/(\d+)$/.exec(path);
      if (one && request.method === "PATCH") {
        const { done } = await bodyOf(request);
        if (typeof done !== "boolean") return coral.json({ error: 'Send {"done": true} or {"done": false}.' }, 400);
        const result = done
          ? db.query("UPDATE steps SET done_at = ?, done_by = ? WHERE id = ?").run(coral.now().toISOString(), who(call), Number(one[1]))
          : db.query("UPDATE steps SET done_at = NULL, done_by = NULL WHERE id = ?").run(Number(one[1]));
        if (!result.changes) return coral.json({ error: `There is no step ${one[1]}.` }, 404);
        return coral.json({ ok: true });
      }
      if (one && request.method === "DELETE") {
        db.query("DELETE FROM steps WHERE id = ?").run(Number(one[1]));
        return coral.json({ ok: true });
      }

      // Put the checklist in front of the person, in Sponge. The post is named after the app, so
      // sharing again updates it rather than adding another.
      if (path === "/api/share" && request.method === "POST") {
        const all = steps();
        if (!all.length) return coral.json({ error: "There is nothing to share yet." }, 400);
        const done = all.filter((s) => s.done).length;
        const lines = all.map((s) => `- [${s.done ? "x" : " "}] ${s.text}${s.doneBy ? ` (${s.doneBy})` : ""}`);
        try {
          const posted = await coral.post({
            title: `${coral.app.name}: ${done} of ${all.length} done`,
            why: "The checklist as it stands.",
            markdown: `# ${coral.app.name}\n\n${lines.join("\n")}\n`,
            name: coral.app.id,
          });
          return coral.json(posted);
        } catch (error) {
          // Sponge can refuse: a step that looks like a password, too many posts in an hour, or
          // no Sponge on this Mac. Its message says which.
          return coral.json({ error: (error as Error).message }, 422);
        }
      }
      // Anything else is a 404.
    },
  };
};
