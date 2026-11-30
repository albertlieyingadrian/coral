# Evidence

Measurements behind the Sponge design (`docs/rfc/0001-sponge.md`).

Files that measure the owner's history hold counts and rates only: no addresses, titles, host names, session names or message text. Measurements on the owner's store ran on throwaway copies, which were deleted afterwards.

| File | Question | Method | Result |
|---|---|---|---|
| `links-evidence.json` | What links are in 60 days of transcripts, and who sends them? | `scripts/mine.ts` over every Claude Code and Codex transcript | 20,174 sightings of 10,665 links in 464 sessions; the person sent 63; 3,094 are noise, mostly own work |
| `retrieval-eval.json` | Can search find a link again? | Held-out known-item search with `scripts/eval-retrieval.ts`: a query from the words around a link's latest sighting, searching only earlier sightings in other sessions | Top-ten recall 0.18 with distinctive words, 0.29 by listing recent links |
| `page-text-eval.json` | Does keeping what tools said about pages help? | The same eval on one store copy, with and without page text | No gain (0.178 → 0.180), worse for random words, store 29.5 → 45.5 MB pruned; dropped |
| `stemming-eval.json` | Does stemming help? | Two copies of one store, plain and porter tokenizers | Worse (0.179 → 0.158); dropped |
| `skill-eval.json` | Can a fresh agent use Sponge with only the skill? | Sandboxed agents on a made-up store (`scripts/demo-transcripts.ts`); answers graded against it | 15 of 18 in round one, 8 of 8 after fixes |

To repeat an eval, pass `--db` with a copy of a store: opening a store can upgrade and prune it. `OH_SPONGE_TRANSCRIPTS` makes `oh-sponge` read only the given folder, which `scripts/demo-transcripts.ts` fills with made-up sessions.

The trial's own numbers come from `oh-sponge report --json`, and `scripts/eval-feedback.ts --db COPY` replays the searches agents and the person judged against the current ranking. Both print counts and rates only.
