# Security

Report a suspected vulnerability through [GitHub's private vulnerability reporting](https://github.com/hraness/coral/security/advisories/new) for this repository, not in a public issue.

Coral's server, `serveLocal` in `packages/coral/src/serve.ts`, listens only on 127.0.0.1 under a secret path. Sponge's store holds sentences from a person's sessions, so either of these is a vulnerability:

- a way to read the store or the page from outside the Mac, or from another site in a browser
- a credential that `apps/sponge/src/url.ts` or `apps/sponge/src/scrub.ts` should recognize but lets through

Coral has no releases. Fixes land on `main`, and OH ships them when it moves its pinned commit.
