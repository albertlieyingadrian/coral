/**
 * The Links data model.
 *
 * A link is never stored as a fact on its own. It is derived from sightings: one principal
 * (a person, an agent or an automation) saw an address in one place at one time, in one way.
 * Sightings are immutable and have content-derived ids, so the same transcript always yields
 * the same sightings, and merging two devices' sightings is a set union.
 */

export type PrincipalKind = "human" | "agent" | "automation";

export interface Principal {
  kind: PrincipalKind;
  /** For agents: the company whose model wrote it. */
  provider?: string;
  /** For agents: the model id as the transcript records it. */
  model?: string;
  /** The program that recorded it: `claude-code`, `codex`, `oh-links`. */
  app?: string;
  /** For agents: a subagent working for another agent rather than for the person. */
  subagent?: boolean;
  /**
   * How it arrived, when that is not a person typing or an agent answering:
   * `task-notification`, `scheduled`, `peer`, `sdk`, `exec`, `auto-continuation`, `relay`.
   */
  via?: string;
}

/**
 * - `sent`: written in a message between a person and an agent, in either direction.
 * - `visited`: an agent opened it (fetch, browser navigation, page search).
 * - `mentioned`: written in a message between agents (a subagent's brief or report, a peer message).
 * - `saved`: someone asked for it to be kept, with `oh-links add` or the Save button.
 */
export type Relation = "sent" | "visited" | "mentioned" | "saved";

export const RELATIONS: readonly Relation[] = ["sent", "visited", "mentioned", "saved"];

export interface Sighting {
  /** Content-derived and stable: the same source always produces the same id. */
  id: string;
  /** Canonical identity of the page (see `canonicalize`). */
  key: string;
  /** The address to open, with credentials replaced. */
  url: string;
  /** ISO 8601 time of the message or call. */
  at: string;
  relation: Relation;
  by: Principal;
  /** Where the sighting came from: `claude`, `codex`, `cli`, `ui`. */
  source: string;
  /** The agent session, when there is one. */
  session?: string;
  /** Working folder of the session. */
  project?: string;
  /** Device that recorded the sighting. */
  device: string;
  /** Title from a Markdown link or given when saving. */
  label?: string;
  /** Text around the address, with credentials replaced. */
  context?: string;
  /** A note given when saving. */
  note?: string;
  /** A credential was found in the address and replaced. */
  secret: boolean;
  /** The address does something when opened. */
  action: boolean;
}

/**
 * What an agent's tools reported about a page's content: a fetch tool's summary of the page, or
 * the title a web search listed it under. It is not a sighting, since it says nothing about who
 * saw the address; it makes a page findable by what it is about. Immutable, with a
 * content-derived id, and merged by union like sightings.
 */
export interface PageText {
  id: string;
  key: string;
  at: string;
  /** `fetch`: a fetch tool's summary of the page. `search`: the title a web search gave it. */
  how: "fetch" | "search";
  title?: string;
  text?: string;
  source: string;
  session?: string;
  device: string;
}

export interface SessionInfo {
  id: string;
  source: string;
  title?: string;
  project?: string;
  device: string;
  firstAt?: string;
  lastAt?: string;
}
