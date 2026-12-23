import { test } from "node:test";
import assert from "node:assert/strict";
import { createRuntime } from "../src/runtime.js";

function ctxWith(model: Record<string, unknown>) {
  return { model, getContextUsage: () => null } as any;
}

test("runtime.configFor reads Pi compaction settings via getPiSettings", () => {
  const runtime = createRuntime({}, {
    getPiSettings: () => ({
      compaction: {
        reserveTokens: 16_384,
        modelOverrides: { "prov/model": { reserveTokens: 64_000 } },
      },
    }),
  });
  const ctx = ctxWith({ provider: "prov", id: "model", contextWindow: 256_000 });
  const config = runtime.configFor(ctx);
  assert.ok(config.truncate.threshold * 256_000 < 256_000 - 64_000);
  assert.equal(config.truncate.threshold, config.nudge.emergencyThresholdPct);
});

test("runtime.configFor uses default Pi compaction settings when getSettings throws", () => {
  const runtime = createRuntime({}, {
    getPiSettings: () => { throw new Error("boom"); },
  });
  const config = runtime.configFor(ctxWith({ provider: "prov", id: "model", contextWindow: 256_000 }));
  assert.ok(config.truncate.threshold * 256_000 < 256_000 - 16_384);
});

test("runtime.configFor does not clamp when Pi settings access is not wired", () => {
  const runtime = createRuntime({});
  const config = runtime.configFor(ctxWith({ provider: "prov", id: "model", contextWindow: 256_000 }));
  assert.equal(config.truncate.threshold, 0.95);
});
