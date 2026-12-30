import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { defaultPrompts } from "acp-kernel";
import { buildAcpSystemPrompt, sanitizePromptSections, SECTION_KEYS } from "../src/system-prompt.js";
import { sanitizeToolPrompts, sanitizeNudgeSections, applyToolPromptOverrides, sanitizeSurfaceConfig } from "../src/surface.js";
import { loadUserConfig } from "../src/user-config.js";

test("promptSections: string replaces, null removes, unknown keys ignored", () => {
  const base = buildAcpSystemPrompt(defaultPrompts);
  const replaced = buildAcpSystemPrompt(defaultPrompts, { acpTags: "CUSTOM TAGS HEADER" });
  assert.ok(replaced.includes("CUSTOM TAGS HEADER"));
  assert.ok(!replaced.includes("ACP TAGS"));
  const removed = buildAcpSystemPrompt(defaultPrompts, { acpTags: null });
  assert.ok(!removed.includes("ACP TAGS"));
  assert.ok(removed.includes("WHEN TO COMPRESS"));
  const ignored = buildAcpSystemPrompt(defaultPrompts, { bogusKey: "x", acpTags: 42 as unknown as null });
  assert.equal(ignored, base);
});

test("promptSections: one kernel tri-state contract for every section key — string replaces, null removes, junk dropped", () => {
  const s = sanitizePromptSections({ philosophy: "PHILO", howToCompress: "HOWTO", tier2: null, tier3: 7, compressPhilosophy: null });
  assert.deepEqual(s, { philosophy: "PHILO", howToCompress: "HOWTO", tier2: null });
  const raw: Record<string, unknown> = {};
  const expected: Record<string, string | null> = {};
  let i = 0;
  for (const key of SECTION_KEYS) {
    const v = i++ % 2 === 0 ? `S${key}` : null;
    raw[key] = v;
    expected[key] = v;
  }
  raw["bogusKey"] = "x";
  assert.deepEqual(sanitizePromptSections(raw), expected, "no per-slot type rules: identical tri-state for all keys");
  const defaultHead = defaultPrompts.howToCompressRules.slice(0, 40);
  const replaced = buildAcpSystemPrompt(defaultPrompts, { howToCompress: "CUSTOM HOW TO COMPRESS BODY" });
  assert.ok(replaced.includes("CUSTOM HOW TO COMPRESS BODY"));
  assert.ok(!replaced.includes(defaultHead), "default how-to-compress replaced");
  const removed = buildAcpSystemPrompt(defaultPrompts, { howToCompress: null, philosophy: null });
  assert.ok(!removed.includes("HOW TO COMPRESS"));
  assert.ok(!removed.includes("Compression Philosophy:"));
  assert.ok(removed.includes("WHEN TO COMPRESS"), "other sections untouched");
});

test("sanitizeNudgeSections keeps 4 known keys with string|null, drops the rest", () => {
  assert.deepEqual(sanitizeNudgeSections({ efficiencyNote: "hi", emergencyHeader: null, t2Guidance: 7, bogus: "x" }), { efficiencyNote: "hi", emergencyHeader: null });
  assert.deepEqual(sanitizeNudgeSections("junk"), {});
});

test("sanitizeToolPrompts filters unknown tools and malformed fields", () => {
  const out = sanitizeToolPrompts({
    compress: { description: "d", promptGuidelines: "single", paramDescriptions: { startId: "s", endId: 3 }, promptSnippet: 9 },
    bash: { description: "nope" },
    decompress: { promptGuidelines: ["ok", 5] },
    search_context: {},
    acp_status: { promptSnippet: "snip" },
  });
  assert.deepEqual(out, {
    compress: { description: "d", promptGuidelines: "single", paramDescriptions: { startId: "s" } },
    acp_status: { promptSnippet: "snip" },
  });
});

test("applyToolPromptOverrides rewrites tool text and param descriptions, leaves the rest", () => {
  const params = { type: "object", properties: { startId: { type: "string", description: "old" }, endId: { type: "string" } }, required: ["startId"] } as never;
  const def = { name: "compress", label: "Compress", description: "d", promptSnippet: "ps", promptGuidelines: ["g"], parameters: params, execute: (async () => ({})) as never };
  const out = applyToolPromptOverrides(def, { description: "nd", promptGuidelines: ["a", "b"], paramDescriptions: { endId: "new-end" } });
  assert.equal(out.name, "compress");
  assert.equal(out.description, "nd");
  assert.deepEqual(out.promptGuidelines, ["a", "b"]);
  assert.equal(out.parameters.properties.startId.description, "old");
  assert.equal(out.parameters.properties.endId.description, "new-end");
  const untouched = applyToolPromptOverrides(def);
  assert.equal(untouched.parameters, params);
});

test("sanitizeSurfaceConfig sanitizes all three surface fields", () => {
  const out = sanitizeSurfaceConfig({
    promptSections: { acpTags: "ok", bogus: "drop" },
    nudgeSections: { efficiencyNote: null, t2Guidance: "t", bogus: 1 },
    toolPrompts: { compress: { description: "d" }, bogus: {} },
  });
  assert.deepEqual(out.promptSections, { acpTags: "ok" });
  assert.deepEqual(out.nudgeSections, { efficiencyNote: null, t2Guidance: "t" });
  assert.deepEqual(out.toolPrompts, { compress: { description: "d" } });
});

test("loadUserConfig picks up the surface keys and ignores the removed delegatePrompt", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "acp-usercfg-"));
  const prevHome = process.env.HOME;
  const prevUserProfile = process.env.USERPROFILE;
  process.env.HOME = dir;
  process.env.USERPROFILE = dir;
  try {
    await mkdir(path.join(dir, ".pi"), { recursive: true });
    await writeFile(
      path.join(dir, ".pi/acp.json"),
      JSON.stringify({ promptSections: { acpTags: "P" }, nudgeSections: { emergencyHeader: null }, toolPrompts: { acp_status: { promptSnippet: "S" } }, delegatePrompt: "D" }),
      "utf8",
    );
    const cfg = await loadUserConfig();
    assert.deepEqual(cfg.promptSections, { acpTags: "P" });
    assert.deepEqual(cfg.nudgeSections, { emergencyHeader: null });
    assert.deepEqual(cfg.toolPrompts, { acp_status: { promptSnippet: "S" } });
    assert.equal((cfg as Record<string, unknown>).delegatePrompt, undefined, "removed delegatePrompt key is ignored");
  } finally {
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
    if (prevUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = prevUserProfile;
    await rm(dir, { recursive: true, force: true });
  }
});
