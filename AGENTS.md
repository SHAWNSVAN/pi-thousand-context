# Contributor guide (humans and agents)

Personal fork of `kunkun9527/billion-context-pi-lean` (itself a lean fork of
`ranxianglei/billion-context-pi` v0.1.83), retuned for 1M-token windows.
See [README.md](README.md) for what differs from upstream; full docs live
upstream. This fork has no dedicated summary model; the main model writes
summaries.

## Layout

- `src/` — Pi adapter runtime (TypeScript, ESM). `npm run build` bundles it with the vendored acp-kernel (`kernel/`) into `dist/`.
- `lean/index.ts` — the facade Pi loads (`package.json` → `pi.extensions`). It imports `../dist/index.js`.
- `dist/` — committed build output. Pi installs git packages without building, so every source change ships with its rebuilt `dist/`; CI fails when they diverge.
- `tests/` (runtime), `lean/tests/` (facade).

## Rules

- Run `npm run check` before committing; commit `dist/` together with the source change.
- Running one test file directly needs `--import ./tests/support/isolate-env.ts`, otherwise it writes to the real `~/.pi/acp.log`.
- Keep the resident prompt small: the facade's tool surface and prompt budget are asserted in `lean/tests/facade.test.mjs`. Grow them only with a measured reason.
- Upstream fixes are cherry-picked by hand from kunkun9527's repo (`git cherry-pick -x` when it applies). Do not merge upstream wholesale.
- Record user-visible changes in `CHANGELOG.md`.
