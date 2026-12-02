# Checklist

A Coral app that keeps steps to finish. You or an agent can tick a step, and the page shows who ticked it. It uses the parts most apps need: a store that grows by migrations, the caller's identity, a page that stays current, and a post to Sponge.

## Try it

```sh
cp -R examples/checklist ~/.local/share/oh/apps/
oh-sponge app serve checklist
```

`serve` prints the page's address. An agent works with the app through the same API the page uses, and the page follows along:

```sh
oh-sponge app call checklist POST steps '{"steps":["Write the migration","Run it on a copy"]}'
oh-sponge app call checklist PATCH steps/1 '{"done":true}'
oh-sponge app call checklist GET steps
oh-sponge app call checklist POST share
```

`share` puts the checklist in Sponge, credited to whoever asked. Sharing again updates the same post.

## What's in it

- `coral.json` names the app, its icon and the contract it was written for.
- `server.ts` answers `api/steps` and `api/share`, and keeps steps in the app's own SQLite store. Its second migration shows how a store grows without touching what is already in it.
- `ui/main.tsx` and `ui/style.css` are the page. It takes the `Step` type from `server.ts`, so the two agree.

`examples/checklist.test.ts` checks the app through the same runtime OH uses, including an upgrade from a store made by the first version.
