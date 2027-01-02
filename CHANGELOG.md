# Changelog

Only this fork's changes. Earlier history:
[kunkun9527/billion-context-pi-lean](https://github.com/kunkun9527/billion-context-pi-lean/blob/main/CHANGELOG.md).

## Unreleased

- fix: sidecars with malformed absorption or rule records stay read-only and retain their original bytes.
- fix: invalid `throttleRetry` values use the retry defaults with a warning. Invalid `nudgeGrowthTokens` values defer to the next valid setting or the default.

## 0.1.13

- fix: the lean facade no longer registers an empty `acp_context` shell when the upstream extension registers no tools (disabled or proxy stand-down).
- fix: `search_context` and `acp_status` enforce the same integer `limit` range (1–100) in both tool schema and execution entry.
- fix: malformed percentages and non-finite `throttleRetry` values in `acp.json` now warn and fall back instead of producing NaN thresholds or unbounded retry settings; legal ratio, percent-string, and numeric-string forms remain accepted.
- fix: a newer-schema, corrupt, or structurally invalid `.acp.json` sidecar (including parent sidecars) is kept byte-for-byte read-only with one warning and a safe in-memory state; valid parent state is still inherited without writing the parent, and saves refuse to overwrite a sidecar modified externally since load.

## 0.1.12

- fix: when a `compress` range covers recent verbatim user messages, the rejection now lists the protected refs and gives the exact foldable subranges left after excluding them (screened by the same projection and integrity rules), so each subrange can be summarized and resent directly. The batch stays atomic and no user message is folded.

## 0.1.8

- feat: `/acp-prune compress` manually compresses all current kernel-recommended ranges in one turn through the existing `compress` tool and unprompted gate, reporting success, missing ranges, or refusal from the actual tool result without retrying.
- fix: `acp.json` `toolPrompts` entries for `acp_cache` are no longer dropped.

## Earlier changes

- perf: fold integrity screening (#9398) scopes each candidate unit's check to its own span and caches per-pass history visibility pointers; fold decisions stay identical to the full-history gate (differential fuzz vs full gate), so long-session recommendation screening no longer re-scans the full history per unit.
- fix: fold integrity keeps a separator between different assistant turns on the outgoing wire (#9122): when a fold would leave two assistant turns adjacent and merge their grammar (e.g. a second reasoning or text/tool-call after a later phase), the fold withdraws one separator (user text > system > other non-assistant; tool-result last); if only an assistant could separate them the fold is withdrawn whole. Pi collapsed `thinkingTokens` count as a replayed reasoning opening, so Responses requests no longer emit `[reasoning_A, text_A, reasoning_B, text_B]` after folding.
- feat (experimental): explicit `[tc-reference]` / `[/tc-reference]` exclusive-line reference markers in plain-text human messages. Valid reference bodies in the recent 5 original human messages share a 20,000-token history budget (newest-first complete contiguous suffix; latest input and independently protected segments excluded; first non-fitting segment and all older ones lose recent-user protection). Only the reference body enters the budget trial; surrounding instruction fragments stay verbatim and outbound reconstruction keeps one user message per original entry. Unclosed, nested, quoted, code-example, Affix/Orca, legacy, and non-text content remains conservative.
- feat: cost-based batch pruning of old tool outputs in the outbound view (`costPrune`, default on). Old unprotected non-error tool results are replaced with `[Output pruned to save context.]` once cumulative cache re-read cost reaches 2/3 of the suffix rewrite cost, or immediately when the last completed assistant message is over an hour old; the latest 10 assistant steps, protected tools, and outputs hidden by active blocks are excluded. Pruned tool-call ids persist monotonically in the session sidecar (`prunedToolCallIds`); persisted entries are untouched and outbound bytes stay stable between prune events.
- changed: ACP pressure/emergency/truncate thresholds are now capped below Pi's built-in auto-compaction threshold (`contextWindow - reserveTokens`, honoring `compaction.enabled`, `compaction.reserveTokens`, and `compaction.modelOverrides["provider/model"]`, defaulting to Pi's 16384 reserve with a safety margin). This removes the 256k-tier gap where Pi's abortable auto-compaction could fire before ACP's own thresholds; 512k/1m presets and `compaction.enabled=false` are unchanged.
- feat: on session resume, superseded `read` / `edit` / `write` results for the same path collapse to a one-line `[expired: path]` placeholder in the model-facing view; persisted session entries stay untouched.
- changed: tuning is now three fixed window presets (`256k` / `512k` / `1m`) selected by the nearest standard window, with user-level `acp.json` `windowPreset` (`auto`, `256k`, `512k`, `1m`) to override. Replaces the single large-window switch; explicit compression overrides still win.
- changed: project-local `.pi/acp.json` and `.pi/acp/packs` are no longer read; config and prompt packs are user-level only (`~/.pi/acp.json`, `~/.pi/acp/packs`).
- feat: prefix-shape cache-miss attribution in the `acp_cache` report — per-turn short hashes of system prompt, active tool set, and fold-block state, diffed against the previous turn, so the report's residual miss can be told apart as a named wire rewrite (system/tools/history changed) vs TTL/upstream eviction. Diagnostics only; no prompt or tool-surface change.

## 0.6.0 (2026-12-16)

- feat: the 5 most recent verbatim user messages are never folded (provenance hard reject; host-injected custom messages and older user speech still fold). Ranges hitting them are refused whole with a split hint; recommended ranges route around them.
- feat: blocks record verifiedReadings (paths read inside their coverage), rendered next to the summary source line.
- feat: cache-cost warning in the nudge when reclaimable content is small against the whole context.
- feat: summaries render with a source line (model-written, not user words); compress below the nudge floor is refused unless a nudge armed it (unprompted gate).
- changed: recent `read` outputs are protected by default on large windows.
- chore: vendor acp-kernel 0.0.228 from the upstream monorepo (npm stopped at 0.0.101); latch fingerprint binding rebased into the vendored kernel; stripImages is a no-op (upstream removed the wire strip primitive).

- removed: the dedicated cheap summary model (`compressionModelId`, `/acp compact`, panel Summary model). The main model writes summaries itself; an old `compressionModelId` key in acp.json is ignored as unknown. Idle compact is unchanged.
- feat: `compress.minNudgeUsagePct` (default 40%, panel: Nudge floor) — soft growth nudges are not injected below this share of the window; pressure and emergency nudges are unaffected. `0` disables.
- changed defaults for large windows (≥500K): Nudge interval 50K → 150K, Context threshold 75% → 65%, Emergency threshold 95% → 85%, Minimum benefit → 20K, Recent messages 5 → 20, Recent tokens 5K → 50K, minimum compress range 5K → 20K, max summary length 20K → 60K chars. Explicit acp.json values still win; small windows keep upstream defaults.
- docs: README slimmed to upstream chain + personal changes; CONFIGURATION/MAINTENANCE/HANDOFF removed (see upstream).
