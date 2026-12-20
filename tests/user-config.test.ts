import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { loadUserConfig, applyUserConfig, type UserAcpConfig } from "../src/user-config.js";
import type { AdapterConfig } from "../src/config.js";
import { createRuntime } from "../src/runtime.js";

const CONFIG_DIR_NAME = ".pi";

async function writeConfig(dir: string, data: object): Promise<string> {
  const dirPath = path.join(dir, CONFIG_DIR_NAME);
  await fs.mkdir(dirPath, { recursive: true });
  const filePath = path.join(dirPath, "acp.json");
  await fs.writeFile(filePath, JSON.stringify(data), "utf8");
  return filePath;
}

type HomeEnv = { HOME: string | undefined; USERPROFILE: string | undefined };

function snapshotHome(): HomeEnv {
  return { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
}

function setHome(dir: string): void {
  process.env.HOME = dir;
  process.env.USERPROFILE = dir;
}

function restoreHome(env: HomeEnv): void {
  process.env.HOME = env.HOME;
  process.env.USERPROFILE = env.USERPROFILE;
}

async function loadHomeConfig(data: object): Promise<UserAcpConfig> {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "acp-home-cfg-"));
  const saved = snapshotHome();
  setHome(home);
  try {
    await writeConfig(home, data);
    return await loadUserConfig(home);
  } finally {
    restoreHome(saved);
    await fs.rm(home, { recursive: true, force: true });
  }
}

let savedHome: HomeEnv;
let hookHome: string;

before(async () => {
  savedHome = snapshotHome();
  hookHome = await fs.mkdtemp(path.join(os.tmpdir(), "acp-home-"));
  setHome(hookHome);
});

after(async () => {
  restoreHome(savedHome);
  await fs.rm(hookHome, { recursive: true, force: true });
});

test("loadUserConfig returns empty object when no config files exist", async () => {
  const cwd = path.join(os.tmpdir(), `acp-test-${Date.now()}`);
  await fs.mkdir(cwd, { recursive: true });
  const config = await loadUserConfig(cwd);
  assert.deepEqual(config, {});
  await fs.rm(cwd, { recursive: true, force: true });
});

test("empty home and project directories load and run with no project files", async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "acp-empty-home-"));
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "acp-empty-cwd-"));
  const saved = snapshotHome();
  setHome(home);
  try {
    assert.deepEqual(await loadUserConfig(cwd), {});
    const runtime = createRuntime({});
    await runtime.reloadConfig(cwd);
    assert.equal(runtime.adapter.windowPreset, undefined);
    assert.equal(runtime.adapter.modelContextLimit, undefined);
  } finally {
    restoreHome(saved);
    await fs.rm(home, { recursive: true, force: true });
    await fs.rm(cwd, { recursive: true, force: true });
  }
});

test("loadUserConfig reads global config from home directory", async () => {
  const tmpCwd = path.join(os.tmpdir(), `acp-test-cwd-${Date.now()}`);
  const tmpHome = path.join(os.tmpdir(), `acp-test-home-${Date.now()}`);
  await fs.mkdir(tmpCwd, { recursive: true });
  await fs.mkdir(tmpHome, { recursive: true });
  const savedHome = snapshotHome();
  setHome(tmpHome);
  try {
    await writeConfig(tmpHome, { debug: true, autoUpdate: true });
    const config = await loadUserConfig(tmpCwd);
    assert.equal(config.debug, true);
    assert.equal("autoUpdate" in config, false, "removed autoUpdate key is ignored");
  } finally {
    restoreHome(savedHome);
    await fs.rm(tmpCwd, { recursive: true, force: true });
    await fs.rm(tmpHome, { recursive: true, force: true });
  }
});

test("loadUserConfig ignores project cwd config", async () => {
  const tmpCwd = path.join(os.tmpdir(), `acp-test-project-${Date.now()}`);
  const tmpHome = path.join(os.tmpdir(), `acp-test-project-home-${Date.now()}`);
  await fs.mkdir(tmpCwd, { recursive: true });
  await fs.mkdir(tmpHome, { recursive: true });
  const savedHome = snapshotHome();
  setHome(tmpHome);
  try {
    await writeConfig(tmpCwd, { modelContextLimit: 100_000, delegate: false, displayUsage: "merged", delegatePrompt: "D" });
    const config = await loadUserConfig(tmpCwd);
    assert.deepEqual(config, {}, "project .pi/acp.json is never read");
  } finally {
    restoreHome(savedHome);
    await fs.rm(tmpCwd, { recursive: true, force: true });
    await fs.rm(tmpHome, { recursive: true, force: true });
  }
});

test("loadUserConfig project config does not override global config", async () => {
  const tmpCwd = path.join(os.tmpdir(), `acp-test-override-cwd-${Date.now()}`);
  const tmpHome = path.join(os.tmpdir(), `acp-test-override-home-${Date.now()}`);
  await fs.mkdir(tmpCwd, { recursive: true });
  await fs.mkdir(tmpHome, { recursive: true });
  const savedHome = snapshotHome();
  setHome(tmpHome);
  try {
    await writeConfig(tmpHome, { debug: true, modelContextLimit: 200_000 });
    await writeConfig(tmpCwd, { debug: false });
    const config = await loadUserConfig(tmpCwd);
    assert.equal(config.debug, true, "project debug is ignored");
    assert.equal(config.modelContextLimit, 200_000, "global modelContextLimit preserved");
  } finally {
    restoreHome(savedHome);
    await fs.rm(tmpCwd, { recursive: true, force: true });
    await fs.rm(tmpHome, { recursive: true, force: true });
  }
});

test("loadUserConfig reads outputHeadroomMaxPct (ratio and percent string)", async () => {
  const config = await loadHomeConfig({ outputHeadroomMaxPct: "15%" });
  assert.equal(config.outputHeadroomMaxPct, "15%", "percent string kept verbatim for parsePercent");
});

test("loadUserConfig reads rules (boolean survives pickKnown)", async () => {
  const config = await loadHomeConfig({ rules: true, unknownKey: "nope" });
  assert.equal(config.rules, true, "rules is a known key");
  assert.equal((config as Record<string, unknown>).unknownKey, undefined, "unknown keys still filtered");
});

test("loadUserConfig ignores unknown keys", async () => {
  const config = await loadHomeConfig({ debug: true, unknownKey: "should be ignored", anotherUnknown: 123 });
  assert.equal(config.debug, true);
  assert.equal((config as Record<string, unknown>).unknownKey, undefined, "unknown keys filtered");
  assert.equal((config as Record<string, unknown>).anotherUnknown, undefined, "unknown keys filtered");
});

test("loadUserConfig handles bad JSON gracefully", async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "acp-badjson-home-"));
  const saved = snapshotHome();
  setHome(home);
  const cfgDir = path.join(home, CONFIG_DIR_NAME);
  await fs.mkdir(cfgDir, { recursive: true });
  await fs.writeFile(path.join(cfgDir, "acp.json"), "{ bad json }", "utf8");
  try {
    const config = await loadUserConfig(home);
    assert.deepEqual(config, {}, "bad JSON returns empty config");
  } finally {
    restoreHome(saved);
    await fs.rm(home, { recursive: true, force: true });
  }
});

test("loadUserConfig accepts windowPreset override", async () => {
  const config = await loadHomeConfig({ windowPreset: "512k" });
  assert.equal(config.windowPreset, "512k");
});

test("applyUserConfig merges user config onto adapter config", () => {
  const adapter: AdapterConfig = {
    modelContextLimit: 200_000,
    debug: false,
    preserveRecentMessages: 5000,
  };
  const user = { debug: true };
  const result = applyUserConfig(adapter, user);
  assert.equal(result.debug, true, "user debug overrides adapter");
  assert.equal(result.modelContextLimit, 200_000, "adapter modelContextLimit preserved");
});

test("applyUserConfig preserves protected adapter fields", () => {
  const adapter: AdapterConfig = {
    modelContextLimit: 200_000,
    preserveRecentMessages: 5000,
    coreOverrides: { someKey: "someValue" },
    protectedTools: ["read", "write"],
  };
  const user = { modelContextLimit: 100_000 };
  const result = applyUserConfig(adapter, user);
  assert.equal(result.modelContextLimit, 100_000, "user modelContextLimit overrides");
  assert.deepEqual(result.coreOverrides, { someKey: "someValue" }, "coreOverrides preserved");
  assert.deepEqual(result.protectedTools, ["read", "write"], "protectedTools preserved");
  assert.equal(result.preserveRecentMessages, 5000, "preserveRecentMessages preserved");
});

test("applyUserConfig takes recent-zone sizes from acp.json and ignores invalid ones", () => {
  const adapter: AdapterConfig = { preserveRecentMessages: 1 };
  const set = applyUserConfig(adapter, { preserveRecentMessages: 10, preserveRecentTokens: 0 });
  assert.equal(set.preserveRecentMessages, 10);
  assert.equal(set.preserveRecentTokens, 0);
  const bad = applyUserConfig(adapter, { preserveRecentMessages: -1, preserveRecentTokens: "5K" } as any);
  assert.equal(bad.preserveRecentMessages, 1, "invalid user value falls back to the adapter value");
  assert.equal("preserveRecentTokens" in bad, false, "invalid value without an adapter value is dropped");
  assert.equal(applyUserConfig(adapter, { preserveRecentMessages: 2.5 }).preserveRecentMessages, 1);
});

test("applyUserConfig with empty user config returns adapter unchanged", () => {
  const adapter: AdapterConfig = {
    modelContextLimit: 200_000,
    preserveRecentMessages: 5000,
  };
  const result = applyUserConfig(adapter, {});
  assert.equal(result.modelContextLimit, 200_000);
  assert.equal(result.preserveRecentMessages, 5000);
});

test("applyUserConfig supports all user config keys", () => {
  const adapter: AdapterConfig = { modelContextLimit: 200_000 };
  const user = {
    debug: true,
    modelContextLimit: 50_000,
    outputHeadroomMaxPct: 0.1,
    rules: true,
  };
  const result = applyUserConfig(adapter, user);
  assert.equal(result.debug, true);
  assert.equal(result.modelContextLimit, 50_000);
  assert.equal(result.outputHeadroomMaxPct, 0.1);
  assert.equal(result.rules, true);
});

test("loadUserConfig drops removed keys silently", async () => {
  const config = await loadHomeConfig({ toolBashDefaultTimeout: 120, toolOutputMaxBytes: 50_000 });
  assert.equal((config as Record<string, unknown>).toolBashDefaultTimeout, undefined);
  assert.equal((config as Record<string, unknown>).toolOutputMaxBytes, undefined);
});

test("loadUserConfig picks up protection keys from acp.json", async () => {
  const config = await loadHomeConfig({ protectedTools: ["skill"], protectedLatestTools: ["read_*"] });
  assert.deepEqual(config.protectedTools, ["skill"]);
  assert.deepEqual(config.protectedLatestTools, ["read_*"]);
});

test("applyUserConfig lets user protection keys override adapter values", () => {
  const adapter: AdapterConfig = { protectedTools: ["read"], protectedLatestTools: ["write"] };
  const user = { protectedTools: ["skill"], protectedLatestTools: ["grep_*"] };
  const result = applyUserConfig(adapter, user);
  assert.deepEqual(result.protectedTools, ["skill"], "user protectedTools wins");
  assert.deepEqual(result.protectedLatestTools, ["grep_*"], "user protectedLatestTools wins");
});

test("applyUserConfig keeps adapter protection values when user does not set them", () => {
  const adapter: AdapterConfig = { protectedTools: ["read"], protectedLatestTools: ["write"] };
  const result = applyUserConfig(adapter, {});
  assert.deepEqual(result.protectedTools, ["read"]);
  assert.deepEqual(result.protectedLatestTools, ["write"]);
});

test("applyUserConfig trims protection entries", () => {
  const result = applyUserConfig({}, { protectedTools: [" skill ", "skill_*"] });
  assert.deepEqual(result.protectedTools, ["skill", "skill_*"]);
});

test("malformed protection values in acp.json warn and fall back instead of failing", async () => {
  const tmpDir = path.join(os.tmpdir(), `acp-test-badprotect-${Date.now()}`);
  await fs.mkdir(tmpDir, { recursive: true });
  const savedHome = snapshotHome();
  setHome(tmpDir);
  try {
    for (const body of [
      '{ "protectedTools": "skill" }',
      '{ "protectedTools": [] }',
      '{ "protectedTools": [42] }',
      '{ "protectedTools": [" "] }',
      '{ "protectedTools": null }',
      '{ "protectedLatestTools": "read" }',
    ]) {
      const cfgDir = path.join(tmpDir, CONFIG_DIR_NAME);
      await fs.mkdir(cfgDir, { recursive: true });
      await fs.writeFile(path.join(cfgDir, "acp.json"), body, "utf8");
      const user = await loadUserConfig(tmpDir);
      const result = applyUserConfig({ protectedTools: ["fallback"], protectedLatestTools: ["fallback*"] }, user);
      assert.deepEqual(result.protectedTools, ["fallback"], `malformed ${body} falls back to adapter value`);
      assert.deepEqual(result.protectedLatestTools, ["fallback*"], `malformed ${body} leaves other key untouched`);
    }
  } finally {
    restoreHome(savedHome);
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

// --- neverPreserveRecentTools (empty array is a VALID escape hatch) ---------

test("loadUserConfig picks up neverPreserveRecentTools from acp.json", async () => {
  const config = await loadHomeConfig({ neverPreserveRecentTools: ["decompress", "search_context", "bash"] });
  assert.deepEqual(config.neverPreserveRecentTools, ["decompress", "search_context", "bash"]);
});

test("applyUserConfig accepts an EMPTY neverPreserveRecentTools array (unlike the protection keys)", () => {
  const result = applyUserConfig({}, { neverPreserveRecentTools: [] });
  assert.deepEqual(result.neverPreserveRecentTools, [], "[] is the max-protection escape hatch, not a malformed value");
});

test("applyUserConfig trims neverPreserveRecentTools and lets the user override the adapter", () => {
  const result = applyUserConfig(
    { neverPreserveRecentTools: ["read", "bash"] },
    { neverPreserveRecentTools: [" decompress ", "search_context", "bash"] },
  );
  assert.deepEqual(result.neverPreserveRecentTools, ["decompress", "search_context", "bash"]);
});

test("applyUserConfig keeps the adapter neverPreserveRecentTools when the user value is malformed", () => {
  const result = applyUserConfig({ neverPreserveRecentTools: ["read"] }, { neverPreserveRecentTools: [42] });
  assert.deepEqual(result.neverPreserveRecentTools, ["read"], "malformed user value falls back to adapter value");
});

test("applyUserConfig drops malformed neverPreserveRecentTools when no adapter value exists", () => {
  const result = applyUserConfig({}, { neverPreserveRecentTools: "read" });
  assert.equal(result.neverPreserveRecentTools, undefined);
});

// --- preserveRecentTools (positive knob; EMPTY array is INVALID here) -------

test("applyUserConfig trims preserveRecentTools and lets the user override the adapter", () => {
  const result = applyUserConfig(
    { preserveRecentTools: ["bash"] },
    { preserveRecentTools: [" read "] },
  );
  assert.deepEqual(result.preserveRecentTools, ["read"]);
});

test("applyUserConfig REJECTS an EMPTY preserveRecentTools array (no-op, unlike the never-list)", () => {
  const result = applyUserConfig({ preserveRecentTools: ["read"] }, { preserveRecentTools: [] });
  assert.deepEqual(result.preserveRecentTools, ["read"], "[] is a pure no-op — falls back to adapter, not accepted");
});

test("applyUserConfig keeps the adapter preserveRecentTools when the user value is malformed", () => {
  const result = applyUserConfig({ preserveRecentTools: ["read"] }, { preserveRecentTools: [42] });
  assert.deepEqual(result.preserveRecentTools, ["read"]);
  assert.equal(applyUserConfig({}, { preserveRecentTools: "read" }).preserveRecentTools, undefined);
});

test("applyUserConfig accepts windowPreset and lets user override adapter", () => {
  for (const value of ["auto", "256k", "512k", "1m"] as const) {
    const result = applyUserConfig({ windowPreset: "1m" }, { windowPreset: value });
    assert.equal(result.windowPreset, value);
  }
});

test("applyUserConfig warns and falls back to auto for invalid windowPreset", () => {
  const warnings: string[] = [];
  const original = console.warn;
  console.warn = (...args: unknown[]) => { warnings.push(args.join(" ")); };
  try {
    const result = applyUserConfig({}, { windowPreset: "bogus" } as unknown as UserAcpConfig);
    assert.equal(result.windowPreset, undefined, "no adapter override -> automatic tier selection");
    assert.ok(warnings.some((w) => w.includes("windowPreset")), "invalid value warns");
  } finally {
    console.warn = original;
  }
});

test("runtime reloadConfig reads only user-level acp.json and ignores project config", async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "acp-reload-home-"));
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "acp-reload-cwd-"));
  const saved = snapshotHome();
  setHome(home);
  try {
    await writeConfig(home, { windowPreset: "512k" });
    await writeConfig(cwd, { windowPreset: "1m" });
    const runtime = createRuntime({});
    await runtime.reloadConfig(cwd);
    assert.equal(runtime.adapter.windowPreset, "512k", "user config applies, project ignored");

    await writeConfig(home, { windowPreset: "256k" });
    await runtime.reloadConfig(cwd);
    assert.equal(runtime.adapter.windowPreset, "256k", "reload picks up updated user config");
  } finally {
    restoreHome(saved);
    await fs.rm(home, { recursive: true, force: true });
    await fs.rm(cwd, { recursive: true, force: true });
  }
});

test("loadUserConfig caches unchanged files, reloads on change, and force bypasses the cache", async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "acp-cache-home-"));
  const saved = snapshotHome();
  setHome(home);
  const original = fs.readFile;
  let configReads = 0;
  fs.readFile = (async (...args: Parameters<typeof fs.readFile>) => {
    if (String(args[0]).endsWith("acp.json")) configReads++;
    return original(...args);
  }) as typeof fs.readFile;
  try {
    await writeConfig(home, { windowPreset: "512k" });
    assert.equal((await loadUserConfig(home)).windowPreset, "512k");
    assert.equal(configReads, 1);
    assert.equal((await loadUserConfig(home)).windowPreset, "512k");
    assert.equal(configReads, 1, "unchanged config files are not re-read");

    await writeConfig(home, { windowPreset: "256k" });
    assert.equal((await loadUserConfig(home)).windowPreset, "256k");
    assert.equal(configReads, 2, "edited config reloads");

    await loadUserConfig(home, { force: true });
    assert.equal(configReads, 3, "explicit force reload bypasses the cache");

    const runtime = createRuntime({});
    await runtime.reloadConfig(home, true);
    assert.equal(runtime.adapter.windowPreset, "256k");
  } finally {
    fs.readFile = original;
    restoreHome(saved);
    await fs.rm(home, { recursive: true, force: true });
  }
});
