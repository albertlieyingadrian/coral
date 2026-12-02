# Evidence

Measurements behind the Sponge design (`docs/rfc/0001-sponge.md`) and the panel proposal (`docs/rfc/0002-panel-and-apps.md`).

Files that measure the owner's history hold counts and rates only: no addresses, titles, host names, session names or message text. Measurements on the owner's store ran on throwaway copies, which were deleted afterwards.

| File | Question | Method | Result |
|---|---|---|---|
| `links-evidence.json` | What links are in 60 days of transcripts, and who sends them? | `scripts/mine.ts` over every Claude Code and Codex transcript | 20,174 sightings of 10,665 links in 464 sessions; the person sent 63; 3,094 are noise, mostly own work |
| `retrieval-eval.json` | Can search find a link again? | Held-out known-item search with `scripts/eval-retrieval.ts`: a query from the words around a link's latest sighting, searching only earlier sightings in other sessions | Top-ten recall 0.18 with distinctive words, 0.29 by listing recent links |
| `page-text-eval.json` | Does keeping what tools said about pages help? | The same eval on one store copy, with and without page text | No gain (0.178 → 0.180), worse for random words, store 29.5 → 45.5 MB pruned; dropped |
| `stemming-eval.json` | Does stemming help? | Two copies of one store, plain and porter tokenizers | Worse (0.179 → 0.158); dropped |
| `skill-eval.json` | Can a fresh agent use Sponge with only the skill? | Sandboxed agents on a made-up store (`scripts/demo-transcripts.ts`); answers graded against it | 15 of 18 in round one, 8 of 8 after fixes |
| `panel-audit.json` | Is Sponge used, what do agents make for the person, what can a sandboxed session do, and can one runtime and file events carry RFC 0002? | The trial's report on day 2; SQL counts on a throwaway copy of the store; `codex sandbox`, a compiled runner and `fs.watch` on made-up data | 0 searches in 2 days; 1,320 local servers and 167 HTML files made in 60 days; a sandboxed session can read the store and can't write it; an app loads from a folder in 11 to 16 ms; file events arrive in about 55 ms and can merge |
| `card-eval.json` | Does a fresh session, given only OH's session card, post what the person should see and nothing else, without anyone approving a Sponge command? | `scripts/fresh-agents`: 62 fresh Claude Code sessions (Sonnet 5.5 and Opus 5.5) with six wordings of the card, four made-up tasks on a made-up repository and store, in auto mode with and without the Router's allow rules and in Claude Code's sandbox, and 8 Codex sessions (GPT-6.1-Sol) with the card the Router ships, in Codex's sandbox | With the card and rules the Router ships: posts for 6 of 6 tasks worth one and 0 of 4 others, `brief` 10 of 10 times, no refusals; without the rules the classifier refused 3 of 4 posts. Codex with the same card: posts for 4 of 4 and 0 of 4, `brief` 8 of 8, every Sponge command worked in its sandbox |

To repeat an eval, pass `--db` with a copy of a store: opening a store can upgrade and prune it. `OH_SPONGE_TRANSCRIPTS` makes `oh-sponge` read only the given folder, which `scripts/demo-transcripts.ts` fills with made-up sessions.

The trial's own numbers come from `oh-sponge report --json`, and `scripts/eval-feedback.ts --db COPY` replays the searches agents and the person judged against the current ranking. Both print counts and rates only.
