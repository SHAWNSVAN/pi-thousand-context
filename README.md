# pi-thousand-context

[简体中文](README.zh-CN.md)

A personal Pi extension for long-session context compression. This fork retunes
the lean ACP compression stack for `256K`, `512K`, and `1M` token windows while
keeping the model-facing resident surface small.

## Features

- Fixed window profiles (`256k`, `512k`, `1m`) selected automatically from the
  model's effective context window, with an explicit override available.
- Lean model-facing surface: `compress` remains a direct tool; low-frequency
  `decompress`, `search_context`, `acp_status`, and `acp_cache` operations share
  the `acp_context` tool and a short resident prompt.
- Main-model summaries: the active model writes summaries; no separate summary
  model is configured.
- Configurable soft-nudge usage floor, optional idle compaction, and a
  render-time post-fold re-anchor.
- User-level only configuration under `~/.pi/acp.json`, with user prompt packs
  under `~/.pi/acp/packs`.
- Marked reference history budget (experimental): plain-text human messages can
  wrap data in exclusive lines `[tc-reference]` / `[/tc-reference]`. Among the
  5 recent human messages, only complete marked reference bodies that fit the
  20,000-token budget (newest-first contiguous suffix) keep recent-user
  protection; the latest input and independently protected segments stay whole.
  Unclosed, nested, quoted, fenced-code, or non-text content stays conservative.
  Past-budget reference bodies fold through the existing `compress` entry while
  their surrounding instruction fragments remain verbatim.

## Install

```bash
pi install npm:@shawn-svan/pi-thousand-context
pi install git:github.com/SHAWNSVAN/pi-thousand-context

# or from a local checkout
pi install .
```

Do not enable this package alongside another ACP compression extension: tools
and hooks would register twice. Start a new Pi session after installing.

## Requirements

- Node.js 20 or newer.
- A Pi host that provides `systemPromptOptions` for named system-prompt
  sections. Legacy hosts receive no resident ACP prompt.

## Usage

Start a new Pi session after installation. As context grows, the extension
injects compression reminders and exposes the `compress` and `acp_context`
tools to the model. After a fold, block summaries stay visible; the model
should use search or decompress only when it needs a detail missing from a
summary.

Human-facing commands:

- `/acp` or `/acp-status` shows context usage, block tiers, token breakdown,
  and compression status.
- `/acp-config` opens the TUI settings panel for `~/.pi/acp.json`; outside TUI
  mode, edit that file directly.
- `/acp-cache` shows prompt-cache reconciliation; add `full` for the
  line-by-line report.
- `/acp-search <query>` searches folded-block summaries; `/acp-decompress
  <blockId>` previews a block without unfolding it.
- `/acp-prune compress` manually compresses every current kernel-recommended
  range in one turn (no range or summary arguments); it reports success, missing
  ranges, or refusal from the actual `compress` result and does not retry.

## Configuration

Configuration and prompt packs are user-level only:

- `~/.pi/acp.json` — ACP settings.
- `~/.pi/acp/packs` — user prompt packs alongside the built-ins.

Project-local `.pi/acp.json` and `.pi/acp/packs` are ignored.

The extension selects the nearest of `256k`, `512k`, and `1m` from the
effective context window; ties go to the lower tier. Set the top-level
`windowPreset` key in `~/.pi/acp.json` to `auto` (the default), `256k`, `512k`,
or `1m` to override automatic selection.

| Preset | Soft nudge floor | Pressure threshold | Emergency / truncate | Growth step | Min pressure benefit | Recent zone | Protect recent `read` | Min compress range | Summary cap |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- | ---: | ---: |
| `256k` | `0` (off) | 75% | 95% | 50K | 5K (kernel default) | 5 msgs / 5K | No | 5K | 20K chars |
| `512k` | 20% | 70% | 90% | 100K | 10K | 12 msgs / 25K | Yes | 10K | 30K chars |
| `1m` | 40% | 65% | 85% | 150K | 20K | 20 msgs / 50K | Yes | 20K | 60K chars |

Explicit values in `acp.json` win over preset defaults. Settings under
`compress` resolve per field, with model overrides over provider overrides over
global settings.

When Pi's built-in compaction is enabled, the pressure, emergency, and truncate
thresholds are also capped below Pi's trigger (`contextWindow - reserveTokens`,
using `compaction.reserveTokens` / `compaction.modelOverrides["provider/model"]`
and Pi's 16384 default) with a safety margin, so Pi's abortable auto-compaction
is not crossed first. This only lowers the `256k` tier's emergency/truncate
thresholds in practice; `512k` and `1m` stay as listed above, and
`compaction.enabled=false` disables the cap.

Additional settings:

- `compress.minNudgeUsagePct` sets the soft growth-nudge floor (ratio or percent
  string). `0` disables it; pressure and emergency nudges are unaffected. The
  panel label is "Nudge floor".
- `compress.reanchor` controls the render-time line appended to the newest
  active block's summary after a fold. Unset uses the default re-read/check-
  `git status` reminder, `""` disables it, and a non-empty string sets custom
  text. Stored summaries are not modified, so re-folding cannot stack copies,
  and the line costs no resident tokens.
- `idleCompact` is off by default. Set `true` or
  `{ "enabled": true, "idleMinutes": 29 }` to show one compression nudge after
  the prefix has been idle; `idleMinutes` defaults to 29.
- `costPrune` is on by default. Once old tool outputs have cost enough in
  cumulative cache re-reads (2/3 of the suffix rewrite cost), or the last
  completed assistant message is over an hour old, they are replaced in the
  outbound view with `[Output pruned to save context.]`. The latest 10
  assistant steps, error results, protected tools (`edit`/`write`/`patch`,
  `subagent`/`task`/`skill`, todo/question, `compress`/`squash`/`decompress`,
  goal tools), and outputs hidden by active blocks are never pruned. Marked
  call ids persist monotonically in the session sidecar
  (`prunedToolCallIds`); persisted session entries are never modified. Set
  `costPrune: false` to disable.
- `enabled: false` disables the extension. This is read at extension load;
  restart Pi after changing it.

For example, force the `1m` profile and enable idle compaction:

```json
{
  "windowPreset": "1m",
  "idleCompact": {
    "enabled": true,
    "idleMinutes": 29
  }
}
```

## Upstream and fork changes

This repository is a personal fork of
[kunkun9527/billion-context-pi-lean](https://github.com/kunkun9527/billion-context-pi-lean),
which is a lean fork of
[ranxianglei/billion-context-pi](https://github.com/ranxianglei/billion-context-pi)
v0.1.83. Not affiliated with upstream; no support is promised.

Upstream documentation:

- [kunkun9527/billion-context-pi-lean README](https://github.com/kunkun9527/billion-context-pi-lean#readme)
- [Upstream CONFIGURATION.md](https://github.com/kunkun9527/billion-context-pi-lean/blob/main/CONFIGURATION.md)

Changes in this fork:

- **Fixed window presets**: upstream defaults target a ~200K window. This fork
  uses `256k`, `512k`, and `1m` tiers so large windows do not compress at
  single-digit usage or keep undersized summary budgets. `256k` retains the
  upstream/kernel defaults.
- **User-level config only**: only `~/.pi/acp.json` and `~/.pi/acp/packs` are
  read; project-local `.pi/...` files are ignored.
- **Soft-nudge usage floor**: `compress.minNudgeUsagePct` suppresses growth-band
  nudges below the chosen share of the window while leaving pressure and
  emergency nudges unchanged.
- **Main-model summaries only**: summaries are written by the main model; there
  is no dedicated summary model, `compressionModelId`, `/acp compact`, or Summary
  model panel item. Unknown config keys such as `compressionModelId` are ignored.
  Idle compact remains.
- **Post-fold re-anchor**: the newest active block's summary gets a render-time
  reminder to re-read the current Unit/task file and check `git status`;
  configured by `compress.reanchor` and never written back to stored summaries.
- **Cost-based tool-output pruning**: old unprotected tool outputs are replaced
  in the outbound view only by a short stub when cache re-read cost crosses the
  rewrite threshold or the cache is cold; pruned call ids persist monotonically
  in the session sidecar.

All other ACP and lean-surface behavior is inherited from upstream, including
hand-picked upstream fixes. See [CHANGELOG.md](CHANGELOG.md) for fork-specific
entries.

## Development

- `src/` contains the Pi adapter runtime; `lean/index.ts` is the facade loaded
  by `package.json` (`pi.extensions`).
- `dist/` is committed build output. Pi installs git packages without building,
  so run `npm run build` and commit `dist/` with source changes.
- Run `npm run check` before committing. It runs both typechecks, runtime tests,
  the build, and facade tests.
- Run `npm run e2e` for the end-to-end scenarios after `npm ci` and
  `npm run build`.
- Running a single test file directly needs
  `--import ./tests/support/isolate-env.ts`; otherwise it writes to the real
  `~/.pi/acp.log`.
- Upstream fixes are cherry-picked by hand; do not merge upstream wholesale.

See [AGENTS.md](AGENTS.md) for contributor rules and [CHANGELOG.md](CHANGELOG.md)
for user-visible changes.

## License

MIT. Copyright (c) 2026 ranxianglei and kunkun9527; see
[LICENSE](LICENSE).
