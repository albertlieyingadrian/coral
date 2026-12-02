import { api, app, useData } from "@hraness/coral/page";
import { Chip } from "@hraness/coral/ui";
import { useState, type FormEvent } from "react";
import type { Step } from "../server.ts";
import "./style.css";

/** How the page names whoever ticked a step. */
const NAMES: Record<string, string> = { you: "you", "claude-code": "Claude Code", codex: "Codex" };

export default function App() {
  // Reads api/steps, and reads it again whenever the app's data changes: from this page, another
  // tab, or an agent's `oh-sponge app call`.
  const steps = useData<Step[]>("steps");
  const [text, setText] = useState("");
  const [note, setNote] = useState<{ text: string; error?: boolean } | null>(null);

  // Every change goes through here, so a refusal from the server shows on the page.
  const run = async (work: () => Promise<unknown>, said?: string) => {
    try {
      await work();
      setNote(said ? { text: said } : null);
    } catch (error) {
      setNote({ text: (error as Error).message, error: true });
    }
  };

  const add = (event: FormEvent) => {
    event.preventDefault();
    if (!text.trim()) return;
    void run(async () => {
      await api("steps", { body: { text } });
      setText("");
    });
  };

  const all = steps.data ?? [];
  const done = all.filter((step) => step.done).length;
  const message = note ?? (steps.error ? { text: steps.error.message, error: true } : null);

  return (
    <main>
      <header>
        <h1>{app.name}</h1>
        {all.length > 0 && (
          <span className="count">
            {done} of {all.length} done
          </span>
        )}
        <button className="c-button" disabled={!all.length} onClick={() => void run(() => api("share", { method: "POST" }), "Shared in Sponge. Sharing again updates the same post.")}>
          Share in Sponge
        </button>
      </header>
      <form onSubmit={add}>
        <input value={text} onChange={(event) => setText(event.target.value)} placeholder="Add a step" aria-label="Add a step" autoFocus />
      </form>
      {message && (
        <p className={message.error ? "error" : "note"} role="status">
          {message.text}
        </p>
      )}
      <ul>
        {all.map((step) => (
          <li key={step.id} className={step.done ? "done" : undefined}>
            <label>
              <input type="checkbox" checked={step.done} onChange={() => void run(() => api(`steps/${step.id}`, { method: "PATCH", body: { done: !step.done } }))} />
              <span>{step.text}</span>
            </label>
            {step.doneBy && (
              <Chip tone={step.doneBy === "you" ? "human" : "agent"} title={step.doneAt ? `Ticked ${new Date(step.doneAt).toLocaleString()}` : undefined}>
                {NAMES[step.doneBy] ?? step.doneBy}
              </Chip>
            )}
            <button className="c-button" aria-label={`Remove ${step.text}`} onClick={() => void run(() => api(`steps/${step.id}`, { method: "DELETE" }))}>
              Remove
            </button>
          </li>
        ))}
      </ul>
      {steps.data?.length === 0 && (
        <p className="note">
          No steps yet. Add one above, or ask an agent to run <code>oh-sponge app call {app.id} POST steps</code>.
        </p>
      )}
    </main>
  );
}
