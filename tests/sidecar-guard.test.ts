import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { createInitialState } from "acp-kernel";
import { SessionStateStore } from "../src/state.js";
import { createAcpExtension } from "../src/index.js";

async function tempDir(): Promise<string> {
  return mkdtemp(path.join(tmpdir(), "acp-sidecar-guard-"));
}

function validBlock(id: string) {
  return {
    blockId: id,
    runId: "r1",
    tier: 1 as const,
    topic: "topic",
    summary: `summary ${id}`,
    directMessageIds: ["msg-a"],
    effectiveMessageIds: ["msg-a"],
    directBlockIds: [],
    compressedTokens: 100,
    createdAt: 100,
    survivedCount: 0,
    generation: "young" as const,
    active: true,
  };
}

async function withLog<T>(logFile: string, fn: () => Promise<T>): Promise<T> {
  const prev = process.env.ACP_LOG_FILE;
  process.env.ACP_LOG_FILE = logFile;
  try {
    return await fn();
  } finally {
    if (prev === undefined) delete process.env.ACP_LOG_FILE;
    else process.env.ACP_LOG_FILE = prev;
  }
}

async function warningCount(logFile: string, needle: string): Promise<number> {
  const text = await readFile(logFile, "utf8").catch(() => "");
  return text.split("\n").filter((line) => line.includes("[warn] [state]") && line.includes(needle)).length;
}

async function noTempFiles(dir: string): Promise<string[]> {
  return (await readdir(dir)).filter((name) => name.startsWith(".acp-tmp-"));
}

async function writeSessionHeader(file: string, opts: { parentSession?: string } = {}): Promise<void> {
  const header = { type: "session", version: 3, id: "test-sid", timestamp: new Date().toISOString(), cwd: "/tmp", ...opts };
  await writeFile(file, JSON.stringify(header) + "\n", "utf8");
}

test("protected sidecars: newer schema, corrupt JSON, and bad blocks stay byte-identical with one warning", async () => {
  const cases = [
    {
      name: "newer schema",
      raw: JSON.stringify({
        schemaVersion: 999,
        producer: "future@9",
        futureTop: { keep: true },
        blocks: [{ ...validBlock("b1"), futureBlock: "keep" }],
      }),
    },
    {
      name: "corrupt JSON",
      raw: "{\"blocks\":[null, // truncated\n",
    },
    {
      name: "bad block null",
      raw: JSON.stringify({ schemaVersion: 1, futureTop: "keep", blocks: [validBlock("b1"), null] }),
    },
    {
      name: "bad absorbed record",
      raw: JSON.stringify({ blocks: [validBlock("b1")], absorbed: [null] }),
    },
    {
      name: "bad rule record",
      raw: JSON.stringify({ blocks: [validBlock("b1")], rules: [null] }),
    },
    {
      name: "bad block shape",
      raw: JSON.stringify({ schemaVersion: 1, futureTop: "keep", blocks: [{ ...validBlock("b1"), active: "yes" }] }),
    },
  ];

  for (const item of cases) {
    const dir = await tempDir();
    const file = path.join(dir, "session.jsonl");
    const sidecar = file + ".acp.json";
    const logFile = path.join(dir, "acp.log");
    try {
      await writeFile(sidecar, item.raw, "utf8");
      const before = await stat(sidecar, { bigint: true });
      const store = new SessionStateStore();
      await withLog(logFile, async () => {
        const state = await store.load(file, "sid");
        assert.equal(state.blocks.length, 0, `${item.name}: safe in-memory state`);
        state.nextBlockId = 99;
        await store.save(state, file, "sid");
        store.invalidate();
        const again = await store.load(file, "sid");
        assert.equal(again.blocks.length, 0, `${item.name}: safe state after invalidate`);
        await store.save(again, file, "sid");
      });
      assert.equal(await readFile(sidecar, "utf8"), item.raw, `${item.name}: original bytes preserved`);
      const after = await stat(sidecar, { bigint: true });
      assert.equal(after.ino, before.ino, `${item.name}: original file not replaced`);
      assert.equal(await warningCount(logFile, "session.jsonl.acp.json"), 1, `${item.name}: warns once`);
      assert.deepEqual(await noTempFiles(dir), [], `${item.name}: no temp files`);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

test("bad parent sidecars are not inherited or written, even after child save", async () => {
  const cases = [
    { name: "newer schema", raw: JSON.stringify({ schemaVersion: 2, unknown: "keep", blocks: [validBlock("b1")] }) },
    { name: "corrupt JSON", raw: "{ not json" },
    { name: "bad block", raw: JSON.stringify({ schemaVersion: 1, blocks: [null] }) },
  ];

  for (const item of cases) {
    const dir = await tempDir();
    const parentJsonl = path.join(dir, "parent.jsonl");
    const childJsonl = path.join(dir, "child.jsonl");
    const parentAcp = parentJsonl + ".acp.json";
    const logFile = path.join(dir, "acp.log");
    try {
      await writeSessionHeader(parentJsonl);
      await writeSessionHeader(childJsonl, { parentSession: parentJsonl });
      await writeFile(parentAcp, item.raw, "utf8");
      const before = await stat(parentAcp, { bigint: true });
      const store = new SessionStateStore();
      await withLog(logFile, async () => {
        const state = await store.load(childJsonl, "child-sid");
        assert.equal(state.blocks.length, 0, `${item.name}: bad parent not inherited`);
        state.nextBlockId = 5;
        await store.save(state, childJsonl, "child-sid");
      });
      assert.equal(await readFile(parentAcp, "utf8"), item.raw, `${item.name}: parent bytes preserved`);
      const after = await stat(parentAcp, { bigint: true });
      assert.equal(after.ino, before.ino, `${item.name}: parent not replaced`);
      assert.equal(await warningCount(logFile, "parent.jsonl.acp.json"), 1, `${item.name}: parent warns once`);
      assert.deepEqual(await noTempFiles(dir), [], `${item.name}: no temp files`);
      const childLoaded = JSON.parse(await readFile(childJsonl + ".acp.json", "utf8")) as { schemaVersion: number; blocks: unknown[] };
      assert.equal(childLoaded.schemaVersion, 1);
      assert.deepEqual(childLoaded.blocks, []);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

test("valid parent inheritance still works, preserves parent bytes, and child save never writes parent", async () => {
  const dir = await tempDir();
  const parentJsonl = path.join(dir, "parent.jsonl");
  const childJsonl = path.join(dir, "child.jsonl");
  const parentAcp = parentJsonl + ".acp.json";
  const logFile = path.join(dir, "acp.log");
  try {
    await writeSessionHeader(parentJsonl);
    await writeSessionHeader(childJsonl, { parentSession: parentJsonl });
    const raw = JSON.stringify({ schemaVersion: 1, producer: "parent@1", blocks: [{ ...validBlock("b3"), futureBlock: "keep" }] });
    await writeFile(parentAcp, raw, "utf8");
    const before = await stat(parentAcp, { bigint: true });
    const store = new SessionStateStore();
    await withLog(logFile, async () => {
      const state = await store.load(childJsonl, "child-sid");
      assert.equal(state.blocks.length, 1);
      assert.equal(state.blocks[0]!.blockId, "b3");
      await store.save(state, childJsonl, "child-sid");
    });
    assert.equal(await readFile(parentAcp, "utf8"), raw, "parent bytes untouched");
    assert.equal((await stat(parentAcp, { bigint: true })).ino, before.ino, "parent inode untouched");
    assert.equal(await warningCount(logFile, "parent.jsonl.acp.json"), 0);
    const child = JSON.parse(await readFile(childJsonl + ".acp.json", "utf8")) as { blocks: Array<Record<string, unknown>> };
    assert.equal(child.blocks[0]!.blockId, "b3");
    assert.equal(child.blocks[0]!.futureBlock, "keep", "additive block field survives inheritance and child save");
    assert.deepEqual(await noTempFiles(dir), []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("normal v1 load/save preserves additive top-level and block fields", async () => {
  const dir = await tempDir();
  const file = path.join(dir, "session.jsonl");
  const sidecar = file + ".acp.json";
  const logFile = path.join(dir, "acp.log");
  try {
    const raw = JSON.stringify({
      schemaVersion: 1,
      producer: "test@1",
      futureTop: { keep: true },
      blocks: [{ ...validBlock("b1"), futureBlock: "keep" }],
      absorbed: [{ toolCallId: "t1", callMessageId: "m1", resultMessageId: "m2", summary: "summary", tokensReclaimed: 100, createdAt: 1 }],
      rules: [{ id: "r1", text: "Keep the original" }],
    });
    await writeFile(sidecar, raw, "utf8");
    const store = new SessionStateStore();
    await withLog(logFile, async () => {
      const state = await store.load(file, "sid");
      assert.equal(state.blocks.length, 1);
      assert.equal((state.blocks[0] as unknown as Record<string, unknown>).futureBlock, "keep");
      state.blocks[0]!.summary = "updated";
      await store.save(state, file, "sid");
    });
    const saved = JSON.parse(await readFile(sidecar, "utf8")) as Record<string, any>;
    assert.deepEqual(saved.futureTop, { keep: true }, "additive top-level field survives normal v1 save");
    assert.equal(saved.blocks[0].futureBlock, "keep", "additive block field survives normal v1 save");
    assert.equal(saved.blocks[0].summary, "updated");
    const original = JSON.parse(raw);
    assert.deepEqual(saved.absorbed, original.absorbed);
    assert.deepEqual(saved.rules, original.rules);
    assert.equal(saved.schemaVersion, 1);
    assert.equal(await warningCount(logFile, "session.jsonl.acp.json"), 0);
    assert.deepEqual(await noTempFiles(dir), []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("save refuses to overwrite a sidecar changed externally by content or identity", async () => {
  const dir = await tempDir();
  const file = path.join(dir, "session.jsonl");
  const sidecar = file + ".acp.json";
  const logFile = path.join(dir, "acp.log");
  try {
    const seed = new SessionStateStore();
    const initial = createInitialState();
    initial.nextBlockId = 2;
    await seed.save(initial, file, "sid");

    const store = new SessionStateStore();
    const state = await store.load(file, "sid");
    const external = JSON.stringify({ schemaVersion: 1, producer: "external@1", blocks: [validBlock("b5")], nextBlockId: 5 });
    await writeFile(sidecar, external, "utf8");
    await withLog(logFile, async () => {
      state.nextBlockId = 7;
      await store.save(state, file, "sid");
    });
    assert.equal(await readFile(sidecar, "utf8"), external, "content change refuses overwrite");
    assert.equal(await warningCount(logFile, "external-change"), 1);
    assert.deepEqual(await noTempFiles(dir), []);

    const identityStore = new SessionStateStore();
    const identityState = await identityStore.load(file, "sid");
    assert.equal(identityState.nextBlockId, 5);
    const sameBytes = await readFile(sidecar, "utf8");
    const replacement = path.join(dir, "replacement.tmp");
    await writeFile(replacement, sameBytes, "utf8");
    await rename(replacement, sidecar);
    const replacedIno = (await stat(sidecar, { bigint: true })).ino;
    await withLog(logFile, async () => {
      identityState.nextBlockId = 8;
      await identityStore.save(identityState, file, "sid");
    });
    assert.equal(await readFile(sidecar, "utf8"), sameBytes, "identity change refuses overwrite even with identical bytes");
    assert.equal((await stat(sidecar, { bigint: true })).ino, replacedIno, "sidecar inode not replaced by rejected save");
    assert.equal(await warningCount(logFile, "external-change"), 2);
    assert.deepEqual(await noTempFiles(dir), []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("normal v1 serialized saves after load still serialize and leave no temp files", async () => {
  const dir = await tempDir();
  const file = path.join(dir, "session.jsonl");
  const sidecar = file + ".acp.json";
  try {
    const seed = new SessionStateStore();
    const initial = createInitialState();
    initial.nextBlockId = 1;
    await seed.save(initial, file, "sid");

    const store = new SessionStateStore();
    await store.load(file, "sid");
    const saves = Array.from({ length: 20 }, (_, i) => {
      const state = createInitialState();
      state.nextBlockId = i + 2;
      return store.save(state, file, "sid");
    });
    await Promise.all(saves);
    const loaded = new SessionStateStore();
    const final = await loaded.load(file, "sid");
    assert.equal(final.nextBlockId, 21, "last save in call order wins");
    assert.deepEqual(await noTempFiles(dir), [], "no temp files left behind");
    const parsed = JSON.parse(await readFile(sidecar, "utf8")) as { schemaVersion: number };
    assert.equal(parsed.schemaVersion, 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

function captureApi() {
  const handlers = new Map<string, ((event: any, ctx: any) => any)[]>();
  const api = {
    on(event: string, handler: (e: any, ctx: any) => any) {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
    },
    tools: [] as any[],
    commands: new Map<string, any>(),
    registerTool(tool: any) {
      this.tools.push(tool);
    },
    registerCommand(name: string, options: any) {
      this.commands.set(name, options);
    },
  };
  return { api, handlers };
}

function fakeCtx(entries: any[], stateFile: string) {
  return {
    mode: "rpc",
    hasUI: false,
    ui: { notify: () => {}, confirm: async () => true, select: async () => undefined, input: async () => "", setStatus: () => {} },
    model: { contextWindow: 200_000, id: "test-model" },
    getContextUsage: () => null,
    getSystemPrompt: () => "",
    sessionManager: {
      buildContextEntries: () => entries,
      getEntries: () => entries,
      getSessionId: () => "protected-consumer-session",
      getSessionFile: () => stateFile,
    },
  };
}

test("context, acp_status, and search_context stay safe with a protected sidecar", async () => {
  const dir = await tempDir();
  const stateFile = path.join(dir, "session.jsonl");
  const sidecar = stateFile + ".acp.json";
  const logFile = path.join(dir, "acp.log");
  try {
    const raw = JSON.stringify({ schemaVersion: 1, futureTop: "keep", blocks: [null] });
    await writeFile(sidecar, raw, "utf8");
    const before = await stat(sidecar, { bigint: true });
    const entries = [
      { type: "custom_message", customType: "test-history", id: "e1", parentId: null, timestamp: "", content: "needle " + "filler ".repeat(100), display: true },
    ];
    const { api, handlers } = captureApi();
    createAcpExtension({ modelContextLimit: 200_000 })(api as any);
    const ctx = fakeCtx(entries, stateFile);
    await withLog(logFile, async () => {
      await handlers.get("context")![0]!({ type: "context", messages: [] }, ctx);
      const statusTool = api.tools.find((tool: { name: string }) => tool.name === "acp_status")!;
      const status = await statusTool.execute("tc-status", {}, undefined, undefined, ctx);
      assert.equal(status.content[0]?.type, "text");
      const searchTool = api.tools.find((tool: { name: string }) => tool.name === "search_context")!;
      const search = await searchTool.execute("tc-search", { query: "needle" }, undefined, undefined, ctx);
      assert.equal(search.content[0]?.type, "text");
    });
    assert.equal(await readFile(sidecar, "utf8"), raw, "protected sidecar bytes untouched by consumers");
    assert.equal((await stat(sidecar, { bigint: true })).ino, before.ino, "protected sidecar not replaced");
    assert.equal(await warningCount(logFile, "session.jsonl.acp.json"), 1, "protected warning emitted once across consumers");
    assert.deepEqual(await noTempFiles(dir), []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
