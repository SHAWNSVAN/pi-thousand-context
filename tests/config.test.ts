import { test } from "node:test";
import assert from "node:assert/strict";
import { validateConfig } from "acp-kernel";
import {
  resolveConfig,
  resolveCompress,
  mergeCompress,
  resolveRepetitionGuard,
  parsePercent,
  REPETITION_GUARD_DEFAULTS,
  selectWindowTier,
  type AdapterConfig,
} from "../src/config.js";

import { DEFAULT_THROTTLE_RETRY, resolveThrottleRetry } from "../src/throttle-retry.js";

const EMPTY: AdapterConfig = {};

test("invalid throttleRetry shapes use defaults and warn", (t) => {
  const warn = t.mock.method(console, "warn", () => {});
  for (const value of [null, [], "false", 1]) {
    assert.deepEqual(resolveThrottleRetry(value), DEFAULT_THROTTLE_RETRY);
  }
  assert.equal(warn.mock.callCount(), 4);
  assert.equal(resolveThrottleRetry(false).enabled, false);
  assert.equal(resolveThrottleRetry({ baseDelayMs: 12 }).baseDelayMs, 12);
});

test("invalid nudge growth values yield to a shallower valid layer or the default", () => {
  for (const value of [null, "abc", -1, 0, 1.5, NaN]) {
    const invalid = { nudgeGrowthTokens: value as number };
    assert.equal(mergeCompress({ nudgeGrowthTokens: 50 }, { nudgeGrowthTokens: 42 }, invalid).nudgeGrowthTokens, 42);
    assert.equal(mergeCompress({ nudgeGrowthTokens: 50 }, invalid, invalid).nudgeGrowthTokens, 50);
    assert.equal(mergeCompress(invalid, invalid, invalid).nudgeGrowthTokens, undefined);
  }
});

test("resolveConfig uses the live model context window as-is (no cap on large windows)", () => {
  const cfg = resolveConfig(EMPTY, 1_000_000);
  assert.equal(cfg.modelContextLimit, 1_000_000, "1M window must NOT be capped to 150K");
});

test("resolveConfig passes small windows through unchanged too", () => {
  assert.equal(resolveConfig(EMPTY, 32_000).modelContextLimit, 32_000);
  assert.equal(resolveConfig(EMPTY, 200_000).modelContextLimit, 200_000);
});

test("resolveConfig falls back to 150K only when the live window is unavailable", () => {
  assert.equal(resolveConfig(EMPTY, 0).modelContextLimit, 150_000);
});

test("resolveConfig prefers adapter.modelContextLimit over the live window", () => {
  const cfg = resolveConfig({ modelContextLimit: 500_000 }, 1_000_000);
  assert.equal(cfg.modelContextLimit, 500_000);
});

test("resolveConfig prefers ACP_MODEL_CONTEXT_LIMIT env var over everything", () => {
  const prev = process.env.ACP_MODEL_CONTEXT_LIMIT;
  process.env.ACP_MODEL_CONTEXT_LIMIT = "999999";
  try {
    const cfg = resolveConfig({ modelContextLimit: 500_000 }, 1_000_000);
    assert.equal(cfg.modelContextLimit, 999_999);
  } finally {
    if (prev === undefined) delete process.env.ACP_MODEL_CONTEXT_LIMIT;
    else process.env.ACP_MODEL_CONTEXT_LIMIT = prev;
  }
});

test("resolveConfig ignores a non-positive ACP_MODEL_CONTEXT_LIMIT and falls through", () => {
  const prev = process.env.ACP_MODEL_CONTEXT_LIMIT;
  process.env.ACP_MODEL_CONTEXT_LIMIT = "0";
  try {
    const cfg = resolveConfig(EMPTY, 1_000_000);
    assert.equal(cfg.modelContextLimit, 1_000_000, "env=0 must fall through to live window, not 0");
  } finally {
    if (prev === undefined) delete process.env.ACP_MODEL_CONTEXT_LIMIT;
    else process.env.ACP_MODEL_CONTEXT_LIMIT = prev;
  }
});

test("resolveConfig defaults are retuned for 1M windows when no compress overrides set", () => {
  const cfg = resolveConfig(EMPTY, 1_000_000);
  assert.equal(cfg.nudge.maxContextLimitPct, 0.65);
  assert.equal(cfg.nudge.emergencyThresholdPct, 0.85);
  assert.equal(cfg.truncate.threshold, 0.85);
  assert.equal(cfg.nudge.growthFloor, 150_000);
  assert.equal(cfg.nudge.growthCap, 150_000);
  assert.equal(cfg.nudge.minPressureBenefitTokens, 20_000);
  assert.equal(cfg.preserveRecentMessages, 20);
  assert.equal(cfg.preserveRecentTokens, 50_000);
  assert.deepEqual(cfg.preserveRecentTools, ["read"]);
  assert.equal(cfg.compress.minCompressRange, 20_000);
  assert.equal(cfg.compress.maxSummaryLength, 60_000);
  assert.equal((cfg.nudge as unknown as Record<string, unknown>).minNudgeUsagePct, 0.40);
});

test("resolveConfig selects the fixed 512k preset", () => {
  const cfg = resolveConfig(EMPTY, 512_000);
  assert.equal(cfg.nudge.maxContextLimitPct, 0.70);
  assert.equal(cfg.nudge.emergencyThresholdPct, 0.90);
  assert.equal(cfg.truncate.threshold, 0.90);
  assert.equal(cfg.nudge.growthFloor, 100_000);
  assert.equal(cfg.nudge.growthCap, 100_000);
  assert.equal(cfg.nudge.minPressureBenefitTokens, 10_000);
  assert.equal(cfg.preserveRecentMessages, 12);
  assert.equal(cfg.preserveRecentTokens, 25_000);
  assert.deepEqual(cfg.preserveRecentTools, ["read"]);
  assert.equal(cfg.compress.minCompressRange, 10_000);
  assert.equal(cfg.compress.maxSummaryLength, 30_000);
  assert.equal((cfg.nudge as unknown as Record<string, unknown>).minNudgeUsagePct, 0.20);
});

test("resolveConfig selects the fixed 256k preset matching upstream defaults", () => {
  const cfg = resolveConfig(EMPTY, 256_000);
  assert.equal(cfg.nudge.maxContextLimitPct, 0.75);
  assert.equal(cfg.nudge.emergencyThresholdPct, 0.95);
  assert.equal(cfg.truncate.threshold, 0.95);
  assert.equal(cfg.nudge.growthFloor, 50_000);
  assert.equal(cfg.nudge.growthCap, 50_000);
  assert.equal(cfg.nudge.minPressureBenefitTokens, undefined);
  assert.equal(cfg.preserveRecentMessages, 5);
  assert.equal(cfg.preserveRecentTokens, 5_000);
  assert.equal(cfg.preserveRecentTools, undefined);
  assert.equal(cfg.compress.minCompressRange, 5_000);
  assert.equal(cfg.compress.maxSummaryLength, 20_000);
  assert.equal((cfg.nudge as unknown as Record<string, unknown>).minNudgeUsagePct, 0);
});

test("selectWindowTier picks the nearest fixed tier deterministically", () => {
  assert.equal(selectWindowTier(983_000), "1m");
  assert.equal(selectWindowTier(512_000), "512k");
  assert.equal(selectWindowTier(256_000), "256k");
  assert.equal(selectWindowTier(200_000), "256k");
  assert.equal(selectWindowTier(32_000), "256k");
  assert.equal(selectWindowTier(1_000_000), "1m");
});

test("resolveConfig auto tier selection follows the effective window", () => {
  const pct = (limit: number) => resolveConfig(EMPTY, limit).nudge.maxContextLimitPct;
  assert.equal(pct(983_000), 0.65, "983K-class selects 1m");
  assert.equal(pct(512_000), 0.70, "512K-class selects 512k");
  assert.equal(pct(256_000), 0.75, "256K-class selects 256k");
  assert.equal(pct(200_000), 0.75, "200K-class selects 256k");
  assert.equal(pct(32_000), 0.75, "32K-class selects 256k");
  assert.equal(resolveConfig({ windowPreset: "auto" }, 983_000).nudge.maxContextLimitPct, 0.65);
});

test("resolveConfig manual windowPreset override selects the fixed tier regardless of live window", () => {
  assert.equal(resolveConfig({ windowPreset: "1m" }, 256_000).nudge.maxContextLimitPct, 0.65);
  assert.equal(resolveConfig({ windowPreset: "512k" }, 1_000_000).nudge.maxContextLimitPct, 0.70);
  assert.equal(resolveConfig({ windowPreset: "256k" }, 1_000_000).nudge.maxContextLimitPct, 0.75);
});

test("resolveConfig invalid windowPreset warns and falls back to automatic selection", () => {
  const warnings: string[] = [];
  const original = console.warn;
  console.warn = (...args: unknown[]) => { warnings.push(args.join(" ")); };
  try {
    const cfg = resolveConfig({ windowPreset: "bogus" } as unknown as AdapterConfig, 512_000);
    assert.equal(cfg.nudge.maxContextLimitPct, 0.70);
    assert.ok(warnings.some((w) => w.includes("windowPreset")), "invalid preset warns");
  } finally {
    console.warn = original;
  }
});

test("resolveConfig explicit acp.json compression overrides win over tier defaults", () => {
  const cfg = resolveConfig({
    windowPreset: "512k",
    preserveRecentMessages: 7,
    preserveRecentTokens: 9_000,
    preserveRecentTools: ["bash"],
    compress: {
      minNudgeUsagePct: "25%",
      maxContextLimit: "60%",
      emergencyThresholdPercent: "80%",
      nudgeGrowthTokens: 40_000,
      minPressureBenefitTokens: 4_000,
    },
  }, 512_000);
  assert.equal((cfg.nudge as unknown as Record<string, unknown>).minNudgeUsagePct, 0.25);
  assert.equal(cfg.nudge.maxContextLimitPct, 0.60);
  assert.equal(cfg.nudge.emergencyThresholdPct, 0.80);
  assert.equal(cfg.truncate.threshold, 0.80);
  assert.equal(cfg.nudge.growthFloor, 40_000);
  assert.equal(cfg.nudge.growthCap, 40_000);
  assert.equal(cfg.nudge.minPressureBenefitTokens, 4_000);
  assert.equal(cfg.preserveRecentMessages, 7);
  assert.equal(cfg.preserveRecentTokens, 9_000);
  assert.deepEqual(cfg.preserveRecentTools, ["bash"]);
});

test("resolveConfig maps compress.minNudgeUsagePct (ratio and percent string)", () => {
  const floor = (cfg: ReturnType<typeof resolveConfig>) => (cfg.nudge as unknown as Record<string, unknown>).minNudgeUsagePct;
  assert.equal(floor(resolveConfig({ compress: { minNudgeUsagePct: 0.25 } }, 1_000_000)), 0.25);
  assert.equal(floor(resolveConfig({ compress: { minNudgeUsagePct: "30%" } }, 1_000_000)), 0.30);
  assert.equal(floor(resolveConfig({ compress: { minNudgeUsagePct: 0 } }, 1_000_000)), 0, "0 disables the floor");
});

test("resolveConfig maps compress.maxContextLimit (number) to nudge.maxContextLimitPct", () => {
  const cfg = resolveConfig({ compress: { maxContextLimit: 0.8 } }, 1_000_000);
  assert.equal(cfg.nudge.maxContextLimitPct, 0.8);
});

test("resolveConfig maps compress.maxContextLimit (percent string) to nudge.maxContextLimitPct", () => {
  const cfg = resolveConfig({ compress: { maxContextLimit: "80%" } }, 1_000_000);
  assert.equal(cfg.nudge.maxContextLimitPct, 0.8);
});

test("resolveConfig lowers the kernel cold-start gate to a maxContextLimit below it, so validateConfig stays silent", () => {
  for (const v of [0.4, "35%"] as const) {
    const cfg = resolveConfig({ compress: { maxContextLimit: v } }, 1_000_000);
    assert.equal(cfg.nudge.minContextLimitPct, cfg.nudge.maxContextLimitPct, `min follows max for ${v}`);
    assert.deepEqual(validateConfig(cfg), [], `no validation warning for ${v}`);
  }
  const model = resolveConfig(
    { compress: { providers: { p: { models: { m: { maxContextLimit: 0.3 } } } } } },
    1_000_000, "p", "m",
  );
  assert.equal(model.nudge.minContextLimitPct, 0.3, "model-level override is clamped too");
});

test("resolveConfig keeps the kernel cold-start gate when maxContextLimit is unset or above it", () => {
  assert.equal(resolveConfig(EMPTY, 1_000_000).nudge.minContextLimitPct, 0.45);
  assert.equal(resolveConfig({ compress: { maxContextLimit: 0.8 } }, 1_000_000).nudge.minContextLimitPct, 0.45);
});

test("resolveConfig maps compress.emergencyThresholdPercent to both nudge.emergencyThresholdPct and truncate.threshold", () => {
  const cfg = resolveConfig({ compress: { emergencyThresholdPercent: "90%" } }, 1_000_000);
  assert.equal(cfg.nudge.emergencyThresholdPct, 0.9);
  assert.equal(cfg.truncate.threshold, 0.9);
});

test("resolveConfig lowers maxContextLimit to an emergency threshold below it", () => {
  const cfg = resolveConfig({ compress: { maxContextLimit: "90%", emergencyThresholdPercent: "80%" } }, 1_000_000);
  assert.equal(cfg.nudge.maxContextLimitPct, 0.8);
  assert.equal(cfg.truncate.threshold, 0.8);
  const low = resolveConfig({ compress: { emergencyThresholdPercent: "40%" } }, 1_000_000);
  assert.equal(low.nudge.maxContextLimitPct, 0.4);
  assert.equal(low.nudge.minContextLimitPct, 0.4, "cold-start gate follows");
  const kept = resolveConfig({ compress: { maxContextLimit: "70%", emergencyThresholdPercent: "95%" } }, 1_000_000);
  assert.equal(kept.nudge.maxContextLimitPct, 0.7);
});

test("resolveConfig maps compress.nudgeGrowthTokens to both growthFloor and growthCap", () => {
  const cfg = resolveConfig({ compress: { nudgeGrowthTokens: 30000 } }, 1_000_000);
  assert.equal(cfg.nudge.growthFloor, 30000);
  assert.equal(cfg.nudge.growthCap, 30000);
});

test("resolveConfig leaves growthFloor/growthCap at kernel defaults on small windows when compress.nudgeGrowthTokens omitted", () => {
  const cfg = resolveConfig(EMPTY, 200_000);
  assert.equal(cfg.nudge.growthFloor, 50000);
  assert.equal(cfg.nudge.growthCap, 50000);
});

test("resolveConfig maps compress.minPressureBenefitTokens to kernel nudge (0 = legacy any-pending)", () => {
  const cfg = resolveConfig({ compress: { minPressureBenefitTokens: 0 } }, 1_000_000);
  assert.equal(cfg.nudge.minPressureBenefitTokens, 0);
  const cfg2 = resolveConfig({ compress: { minPressureBenefitTokens: 8000 } }, 1_000_000);
  assert.equal(cfg2.nudge.minPressureBenefitTokens, 8000);
});

test("resolveConfig leaves minPressureBenefitTokens undefined on small windows (kernel default) when omitted", () => {
  const cfg = resolveConfig(EMPTY, 200_000);
  assert.equal(cfg.nudge.minPressureBenefitTokens, undefined);
});

test("resolveConfig handles all three compress fields together", () => {
  const cfg = resolveConfig({ compress: { maxContextLimit: "70%", emergencyThresholdPercent: 0.9, nudgeGrowthTokens: 40000 } }, 1_000_000);
  assert.equal(cfg.nudge.maxContextLimitPct, 0.7);
  assert.equal(cfg.nudge.emergencyThresholdPct, 0.9);
  assert.equal(cfg.truncate.threshold, 0.9);
  assert.equal(cfg.nudge.growthFloor, 40000);
  assert.equal(cfg.nudge.growthCap, 40000);
});

test("resolveCompress returns {} when no compress configured", () => {
  assert.deepEqual(resolveCompress(undefined, "anthropic", "claude"), {});
});

test("resolveCompress falls back to global when provider/model unknown", () => {
  const c = resolveCompress({ maxContextLimit: "75%" }, "unknown", "unknown");
  assert.equal(c.maxContextLimit, "75%");
});

test("resolveCompress provider override wins over global", () => {
  const compress = { maxContextLimit: "75%", providers: { anthropic: { maxContextLimit: "80%" } } };
  assert.equal(resolveCompress(compress, "anthropic", undefined).maxContextLimit, "80%");
  assert.equal(resolveCompress(compress, "openai", undefined).maxContextLimit, "75%");
});

test("resolveCompress model override wins over provider and global", () => {
  const compress = {
    maxContextLimit: "75%",
    providers: { anthropic: { maxContextLimit: "80%", models: { "claude-sonnet-4": { maxContextLimit: "70%" } } } },
  };
  const c = resolveCompress(compress, "anthropic", "claude-sonnet-4");
  assert.equal(c.maxContextLimit, "70%");
});

test("resolveCompress merges per-field (global/provider/model each set a different field)", () => {
  const compress = {
    maxContextLimit: "75%",
    emergencyThresholdPercent: "95%",
    providers: { anthropic: { emergencyThresholdPercent: "90%", models: { "claude-sonnet-4": { nudgeGrowthTokens: 30000 } } } },
  };
  const c = resolveCompress(compress, "anthropic", "claude-sonnet-4");
  assert.equal(c.maxContextLimit, "75%", "global field inherited");
  assert.equal(c.emergencyThresholdPercent, "90%", "provider field inherited");
  assert.equal(c.nudgeGrowthTokens, 30000, "model field applied");
});

test("mergeCompress: undefined deeper field does not clear shallower value", () => {
  const merged = mergeCompress({ maxContextLimit: "75%", nudgeGrowthTokens: 50000 }, { emergencyThresholdPercent: "90%" }, {});
  assert.equal(merged.maxContextLimit, "75%");
  assert.equal(merged.emergencyThresholdPercent, "90%");
  assert.equal(merged.nudgeGrowthTokens, 50000);
});

test("resolveConfig applies provider/model cascade to kernel config", () => {
  const adapter: AdapterConfig = {
    compress: {
      maxContextLimit: "75%",
      providers: { anthropic: { models: { "claude-sonnet-4": { maxContextLimit: "70%", nudgeGrowthTokens: 30000 } } } },
    },
  };
  const cfg = resolveConfig(adapter, 1_000_000, "anthropic", "claude-sonnet-4");
  assert.equal(cfg.nudge.maxContextLimitPct, 0.7, "model-level maxContextLimit wins");
  assert.equal(cfg.nudge.growthFloor, 30000);
  assert.equal(cfg.nudge.growthCap, 30000);
  assert.equal(cfg.nudge.emergencyThresholdPct, 0.85, "unset field inherits the 1M-window default");
});

test("resolveConfig without provider/modelId behaves as before (global only)", () => {
  const cfg = resolveConfig({ compress: { maxContextLimit: "80%" } }, 1_000_000);
  assert.equal(cfg.nudge.maxContextLimitPct, 0.8);
});

test("resolveRepetitionGuard defaults to enabled with warn=3 abort=5", () => {
  const r = resolveRepetitionGuard(EMPTY);
  assert.equal(r.enabled, true);
  assert.equal(r.warn, 3);
  assert.equal(r.abort, 5);
});

test("resolveRepetitionGuard defaults match the exported defaults constant", () => {
  const r = resolveRepetitionGuard(EMPTY);
  assert.equal(r.warn, REPETITION_GUARD_DEFAULTS.warn);
  assert.equal(r.abort, REPETITION_GUARD_DEFAULTS.abort);
});

test("resolveRepetitionGuard boolean false shorthand disables the guard", () => {
  const r = resolveRepetitionGuard({ repetitionGuard: false });
  assert.equal(r.enabled, false);
});

test("resolveRepetitionGuard object with explicit warn/abort", () => {
  const r = resolveRepetitionGuard({ repetitionGuard: { warn: 4, abort: 8 } });
  assert.equal(r.enabled, true);
  assert.equal(r.warn, 4);
  assert.equal(r.abort, 8);
});

test("resolveRepetitionGuard clamps abort to at least warn+1 when misconfigured", () => {
  const r = resolveRepetitionGuard({ repetitionGuard: { warn: 5, abort: 2 } });
  assert.ok(r.abort > r.warn, "abort must be strictly greater than warn");
  assert.equal(r.abort, 6);
});

test("resolveRepetitionGuard falls back for non-positive thresholds", () => {
  const r = resolveRepetitionGuard({ repetitionGuard: { warn: 0, abort: -1 } });
  assert.equal(r.warn, 3);
  assert.equal(r.abort, 5);
});

test("resolveRepetitionGuard keeps custom thresholds while honoring enabled:false", () => {
  const r = resolveRepetitionGuard({ repetitionGuard: { enabled: false, warn: 4, abort: 9 } });
  assert.equal(r.enabled, false);
  assert.equal(r.warn, 4);
  assert.equal(r.abort, 9);
});

test("resolveConfig forwards protection keys into the kernel config", () => {
  const cfg = resolveConfig({ protectedTools: ["skill"], protectedLatestTools: ["read_*"] }, 200_000);
  assert.deepEqual(cfg.protectedTools, ["skill"]);
  assert.deepEqual(cfg.protectedLatestTools, ["read_*"]);
});

test("resolveConfig defaults protection keys to empty when unset", () => {
  const cfg = resolveConfig(EMPTY, 200_000);
  assert.deepEqual(cfg.protectedTools, []);
  assert.deepEqual(cfg.protectedLatestTools, []);
});

// --- neverPreserveRecentTools (kernel >= 0.0.92, bili #1277) ----------------

test("resolveConfig passes neverPreserveRecentTools verbatim, [] included", () => {
  const cfg = resolveConfig({ neverPreserveRecentTools: ["decompress", "search_context", "bash"] }, 200_000);
  assert.deepEqual(cfg.neverPreserveRecentTools, ["decompress", "search_context", "bash"]);
  // [] is the max-protection escape hatch — must survive, not fall back to the kernel built-in.
  assert.deepEqual(resolveConfig({ neverPreserveRecentTools: [] }, 200_000).neverPreserveRecentTools, []);
});

test("resolveConfig leaves neverPreserveRecentTools undefined so the kernel built-in list governs", () => {
  assert.equal(resolveConfig({}, 200_000).neverPreserveRecentTools, undefined);
});

// --- preserveRecentTools (kernel >= 0.0.93, bili #1277) ---------------------

test("resolveConfig passes preserveRecentTools verbatim (the one-entry #1198/#1277 remedy)", () => {
  const cfg = resolveConfig({ preserveRecentTools: ["read"] }, 200_000);
  assert.deepEqual(cfg.preserveRecentTools, ["read"]);
  assert.equal(resolveConfig({}, 200_000).preserveRecentTools, undefined, "unset → no subtraction, kernel built-in governs");
});

test("resolveConfig sizes the recent zone from preserveRecentMessages / preserveRecentTokens", () => {
  const defaults = resolveConfig({}, 200_000);
  assert.equal(defaults.preserveRecentMessages, 5);
  assert.equal(defaults.preserveRecentTokens, 5000);
  const cfg = resolveConfig({ preserveRecentMessages: 12, preserveRecentTokens: 0 }, 200_000);
  assert.equal(cfg.preserveRecentMessages, 12);
  assert.equal(cfg.preserveRecentTokens, 0, "0 turns the token rule off");
  assert.deepEqual(validateConfig(cfg), []);
  const host = resolveConfig({ preserveRecentTokens: 20_000, coreOverrides: { preserveRecentTokens: 0 } }, 200_000);
  assert.equal(host.preserveRecentTokens, 0, "code-level coreOverrides still win");
});

// --- Pi built-in compaction threshold ceiling --------------------------------

test("256k preset thresholds stay below Pi's default compaction threshold", () => {
  const window = 256_000;
  const cfg = resolveConfig({}, window, undefined, undefined, { settings: {}, contextWindow: window });
  const piThreshold = window - 16_384;
  assert.ok(cfg.nudge.maxContextLimitPct * window < piThreshold);
  assert.ok(cfg.nudge.emergencyThresholdPct * window < piThreshold);
  assert.ok(cfg.truncate.threshold * window < piThreshold);
  assert.ok(cfg.nudge.emergencyThresholdPct < 0.95, "256k emergency threshold must be pulled down");
  assert.equal(cfg.nudge.maxContextLimitPct, 0.75, "pressure threshold was already safe");
});

test("512k and 1m preset thresholds remain unchanged because they are already below Pi's threshold", () => {
  const w512 = 512_000;
  const c512 = resolveConfig({}, w512, undefined, undefined, { settings: {}, contextWindow: w512 });
  assert.equal(c512.nudge.emergencyThresholdPct, 0.9);
  assert.equal(c512.truncate.threshold, 0.9);
  assert.equal(c512.nudge.maxContextLimitPct, 0.7);
  const w1m = 1_000_000;
  const c1m = resolveConfig({}, w1m, undefined, undefined, { settings: {}, contextWindow: w1m });
  assert.equal(c1m.nudge.emergencyThresholdPct, 0.85);
  assert.equal(c1m.truncate.threshold, 0.85);
  assert.equal(c1m.nudge.maxContextLimitPct, 0.65);
});

test("missing reserveTokens defaults to Pi's 16384 and modelOverrides override the keyed provider/model", () => {
  const window = 256_000;
  const defaulted = resolveConfig({}, window, "p", "m", { settings: { compaction: {} }, contextWindow: window });
  const explicit = resolveConfig({}, window, "p", "m", {
    settings: { compaction: { reserveTokens: 16_384 } },
    contextWindow: window,
  });
  assert.equal(defaulted.truncate.threshold, explicit.truncate.threshold);
  const overridden = resolveConfig({}, window, "p", "m", {
    settings: {
      compaction: {
        reserveTokens: 16_384,
        modelOverrides: { "p/m": { reserveTokens: 60_000 }, "p/other": { reserveTokens: 1 } },
      },
    },
    contextWindow: window,
  });
  assert.ok(overridden.truncate.threshold * window < window - 60_000, "override tightens the ceiling");
  assert.ok(overridden.nudge.maxContextLimitPct * window < window - 60_000, "pressure threshold is capped too");
  assert.equal(overridden.truncate.threshold, overridden.nudge.emergencyThresholdPct);
});

test("compaction disabled leaves ACP preset thresholds unchanged", () => {
  const window = 256_000;
  const cfg = resolveConfig({}, window, undefined, undefined, {
    settings: { compaction: { enabled: false, reserveTokens: 16_384 } },
    contextWindow: window,
  });
  assert.equal(cfg.nudge.maxContextLimitPct, 0.75);
  assert.equal(cfg.nudge.emergencyThresholdPct, 0.95);
  assert.equal(cfg.truncate.threshold, 0.95);
});

test("missing or abnormal contextWindow/reserveTokens do not break threshold resolution", () => {
  const base = resolveConfig({}, 256_000, undefined, undefined, { settings: {}, contextWindow: undefined });
  assert.equal(base.nudge.emergencyThresholdPct, 0.95);
  for (const bad of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
    const cfg = resolveConfig({}, 256_000, undefined, undefined, { settings: {}, contextWindow: bad });
    assert.equal(cfg.nudge.emergencyThresholdPct, 0.95, `window ${bad} skips the ceiling`);
  }
  const badReserve = resolveConfig({}, 256_000, "p", "m", {
    settings: { compaction: { reserveTokens: -5, modelOverrides: { "p/m": { reserveTokens: Number.NaN } } } },
    contextWindow: 256_000,
  });
  const defaulted = resolveConfig({}, 256_000, "p", "m", { settings: {}, contextWindow: 256_000 });
  assert.equal(badReserve.truncate.threshold, defaulted.truncate.threshold);
  const tinyWindow = resolveConfig({}, 1_000, undefined, undefined, { settings: {}, contextWindow: 1_000 });
  assert.equal(tinyWindow.truncate.threshold, 0.95, "window smaller than reserve is left alone");
});

test("resolveConfig: malformed percentages warn and fall back to effective thresholds", () => {
  const warnings: string[] = [];
  const originalWarn = console.warn;
  console.warn = (...args: unknown[]) => { warnings.push(args.map(String).join(" ")); };
  try {
    const cfg = resolveConfig({ compress: {
      minNudgeUsagePct: "85%%",
      maxContextLimit: "85%%",
      emergencyThresholdPercent: "85%%",
    } }, 1_000_000);
    assert.equal((cfg.nudge as unknown as { minNudgeUsagePct: number }).minNudgeUsagePct, 0.40);
    assert.equal(cfg.nudge.maxContextLimitPct, 0.65);
    assert.equal(cfg.nudge.emergencyThresholdPct, 0.85);
    assert.equal(cfg.truncate.threshold, 0.85);
    for (const value of [
      (cfg.nudge as unknown as { minNudgeUsagePct: number }).minNudgeUsagePct,
      cfg.nudge.maxContextLimitPct,
      cfg.nudge.emergencyThresholdPct,
      cfg.truncate.threshold,
    ]) assert.ok(Number.isFinite(value));
    for (const field of ["minNudgeUsagePct", "maxContextLimit", "emergencyThresholdPercent"]) {
      assert.ok(warnings.some((w) => w.includes(field)), `warns for ${field}`);
    }
  } finally {
    console.warn = originalWarn;
  }
});

test("resolveConfig: out-of-range percentages fall back; legal ratio/percent/numeric-string forms remain", () => {
  const warnings: string[] = [];
  const originalWarn = console.warn;
  console.warn = (...args: unknown[]) => { warnings.push(args.map(String).join(" ")); };
  try {
    const bad = resolveConfig({ compress: {
      minNudgeUsagePct: -0.1,
      maxContextLimit: "150%",
      emergencyThresholdPercent: "0%",
    } }, 1_000_000);
    assert.equal((bad.nudge as unknown as { minNudgeUsagePct: number }).minNudgeUsagePct, 0.40);
    assert.equal(bad.nudge.maxContextLimitPct, 0.65);
    assert.equal(bad.nudge.emergencyThresholdPct, 0.85);
    assert.equal(bad.truncate.threshold, 0.85);
    assert.equal(warnings.length, 3);

    const good = resolveConfig({ compress: {
      minNudgeUsagePct: "25%",
      maxContextLimit: "60%",
      emergencyThresholdPercent: "90%",
    } }, 1_000_000);
    assert.equal((good.nudge as unknown as { minNudgeUsagePct: number }).minNudgeUsagePct, 0.25);
    assert.equal(good.nudge.maxContextLimitPct, 0.60);
    assert.equal(good.nudge.emergencyThresholdPct, 0.90);
    assert.equal(good.truncate.threshold, 0.90);

    const legacy = resolveConfig({ compress: { maxContextLimit: "0.55", emergencyThresholdPercent: 0.8 } }, 1_000_000);
    assert.equal(legacy.nudge.maxContextLimitPct, 0.55);
    assert.equal(legacy.nudge.emergencyThresholdPct, 0.8);
  } finally {
    console.warn = originalWarn;
  }
});

test("parsePercent: rejects malformed/non-finite input and keeps legal legacy forms", () => {
  assert.equal(parsePercent("85%"), 0.85);
  assert.equal(parsePercent(" 85 % "), 0.85);
  assert.equal(parsePercent(0.85), 0.85);
  assert.equal(parsePercent("0.85"), 0.85);
  assert.equal(parsePercent("85%%"), NaN);
  assert.equal(parsePercent("%"), NaN);
  assert.equal(parsePercent(""), NaN);
  assert.equal(parsePercent("abc"), NaN);
  assert.equal(parsePercent(Number.NaN), NaN);
  assert.equal(parsePercent(Number.POSITIVE_INFINITY), NaN);
  assert.equal(parsePercent(true as unknown as number), NaN);
});
