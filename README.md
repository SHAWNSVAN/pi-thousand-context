# billion-context-pi-lean (personal fork)

[简体中文](README_zh-CN.md)

My personal fork of a Pi context-compression extension, retuned with fixed
window-size presets (`256k` / `512k` / `1m`). Not affiliated with upstream; no
support promised.

## Upstream chain

[ranxianglei/billion-context-pi](https://github.com/ranxianglei/billion-context-pi)
v0.1.83 (ACP compression engine) →
[kunkun9527/billion-context-pi-lean](https://github.com/kunkun9527/billion-context-pi-lean)
(lean tool surface, ~503 always-on tokens) →
this fork (`SHAWNSVAN`).

For how it works, full configuration reference, and token benchmarks, see the
[kunkun9527 upstream README](https://github.com/kunkun9527/billion-context-pi-lean#readme)
and its
[CONFIGURATION.md](https://github.com/kunkun9527/billion-context-pi-lean/blob/main/CONFIGURATION.md).
This README only lists what I changed.

## My changes

Upstream defaults assume a ~200K window. On larger windows that compresses
far too early (single-digit usage percentages) and budgets summaries far too
small. Tuning now follows three fixed presets, chosen automatically as the
nearest of `256k` / `512k` / `1m` unless user-level `~/.pi/acp.json` sets
`windowPreset` (`auto`, `256k`, `512k`, or `1m`):

- **`256k`**: upstream/kernel defaults (no usage floor, pressure 75%,
  emergency 95%, growth step 50K, recent zone 5 msgs / 5K, no read
  protection, compress range 5K, summary cap 20K chars).
- **`512k`**: fixed middle tier (usage floor 20%, pressure 70%, emergency
  90%, growth step 100K, minimum benefit 10K, recent zone 12 msgs / 25K,
  recent `read` protected, compress range 10K, summary cap 30K chars).
- **`1m`**: the previous 1M retune (usage floor 40%, pressure 65%, emergency
  85%, growth step 150K, minimum benefit 20K, recent zone 20 msgs / 50K,
  recent `read` protected, compress range 20K, summary cap 60K chars).

Explicit `acp.json` values still win over preset defaults. Config and prompt
packs are user-level only (`~/.pi/acp.json`, `~/.pi/acp/packs`); project
`.pi/acp.json` and `.pi/acp/packs` are ignored.

- **Usage floor for soft nudges**: `compress.minNudgeUsagePct` (panel:
  "Nudge floor") — growth nudges are not injected below this share of the
  window; pressure/emergency nudges are unaffected. `0` disables.
- **Removed the dedicated cheap summary model** (`compressionModelId`,
  `/acp compact`, panel item). My main model is already the cheap tier and
  summaries reuse its prompt cache, so a separate summary model only adds
  cost and fidelity loss. The main model writes summaries itself; an old
  `compressionModelId` key in `acp.json` is ignored. Idle compact is kept.

- **Post-fold re-anchor**: the newest active block's summary carries one
  appended line at render time telling the model to re-read the current
  Unit/task file and check `git status` before continuing from folded
  context (summaries are reference only; files win). Config:
  `compress.reanchor` — unset = default line, `""` = off, other string =
  custom. Stored summaries are never modified, so re-folding cannot stack
  copies; zero resident cost.

Everything else is upstream lean behavior, including hand-picked upstream
fixes; see [CHANGELOG.md](CHANGELOG.md) for this fork's entries.

## Install

```bash
pi install git:github.com/SHAWNSVAN/billion-context-pi-lean
# or, from a local checkout:
pi install .
```

Don't enable it together with `billion-context-pi`, `billion-context`, or
the kunkun9527 lean build — tools and hooks would register twice. Start a
new Pi session after installing; `/acp` shows status, `/acp-config` settings.

## License

MIT. Copyright (c) 2026 ranxianglei and kunkun9527; see [LICENSE](LICENSE).
