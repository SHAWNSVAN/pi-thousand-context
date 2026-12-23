import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInitialState } from "acp-kernel";
import { SessionStateStore } from "../src/state.js";
import {
  applyCostPrune,
  COST_PRUNE_IDLE_MS,
  COST_PRUNE_PROTECTED_STEPS,
  COST_PRUNE_STUB,
  isProtectedToolName,
  resolveCacheReadRatio,
  resolveCostPrune,
} from "../src/cost-prune.js";
import { createAcpExtension } from "../src/index.js";
import { extractText } from "../src/messages.js";

type Msg = Record<string, any>;

const user = (text: string): Msg => ({ role: "user", content: text, timestamp: 0 });
const assistantText = (text: string, timestamp = 0, stopReason = "stop"): Msg => ({
  role: "assistant",
  content: [{ type: "text", text }],
  timestamp,
  stopReason,
});
const assistantCall = (id: string, name: string, args: unknown = {}): Msg => ({
  role: "assistant",
  content: [{ type: "toolCall", id, name, arguments: args }],
  timestamp: 0,
  stopReason: "toolUse",
});
const toolResult = (id: string, text: string, toolName = "read", opts: { isError?: boolean; timestamp?: number } = {}): Msg => ({
  role: "toolResult",
  toolCallId: id,
  toolName,
  content: [{ type: "text", text }],
  isError: opts.isError ?? false,
  timestamp: opts.timestamp ?? 0,
});

function withTrailingSteps(resultMsg: Msg, callMsg: Msg, steps: number, stepText = "step", timestamp = 0): Msg[] {
  return [user("start"), callMsg, resultMsg, ...Array.from({ length: steps }, (_, i) => assistantText(`${stepText}${i}`, timestamp))];
}

test("cost-prune trigger formula: positive, negative, and read-ratio flip", () => {
  const call = assistantCall("c1", "read");
  const result = toolResult("c1", "R".repeat(10_000));
  const messages = withTrailingSteps(result, call, 11, "x".repeat(100), 1_000_000);
  const positive = applyCostPrune({ messages, prunedIds: [], readRatio: 0.1, nowMs: 1_000_000 });
  assert.equal(positive.triggered, true);
  assert.deepEqual(positive.newlyPruned, ["c1"]);
  assert.equal(positive.messages.find((m) => m.toolCallId === "c1")!.content[0].text, COST_PRUNE_STUB);
  assert.equal(result.content[0].text, "R".repeat(10_000), "input messages are not mutated");

  const negative = applyCostPrune({ messages, prunedIds: [], readRatio: 0.05, nowMs: 1_000_000 });
  assert.equal(negative.triggered, false);
  assert.deepEqual(negative.newlyPruned, []);
  assert.equal(negative.changed, false);
  assert.equal(negative.messages, messages, "below threshold keeps the exact input array");
});

test("cost-prune protects the latest 10 assistant steps and starts at 11", () => {
  const call = assistantCall("c1", "read");
  const result = toolResult("c1", "R".repeat(10_000));
  const protectedBoundary = withTrailingSteps(result, call, COST_PRUNE_PROTECTED_STEPS, "x".repeat(100), 1_000_000);
  const atBoundary = applyCostPrune({ messages: protectedBoundary, prunedIds: [], readRatio: 0.5, nowMs: 1_000_000 });
  assert.equal(atBoundary.triggered, false);
  assert.deepEqual(atBoundary.newlyPruned, []);

  const pastBoundary = withTrailingSteps(result, call, COST_PRUNE_PROTECTED_STEPS + 1, "x".repeat(100), 1_000_000);
  const past = applyCostPrune({ messages: pastBoundary, prunedIds: [], readRatio: 0.5, nowMs: 1_000_000 });
  assert.equal(past.triggered, true);
  assert.deepEqual(past.newlyPruned, ["c1"]);
});

test("cost-prune idle path (>1h after last completed assistant) skips the rent gate", () => {
  const call = assistantCall("c1", "read");
  const result = toolResult("c1", "R".repeat(1_000));
  const lastTs = 10_000_000;
  const messages = withTrailingSteps(result, call, 11, "x".repeat(5_000), lastTs);
  const warm = applyCostPrune({ messages, prunedIds: [], readRatio: 0.1, nowMs: lastTs + COST_PRUNE_IDLE_MS - 1 });
  assert.equal(warm.idle, false);
  assert.equal(warm.triggered, false, "rent gate fails for the warm cache");

  const cold = applyCostPrune({ messages, prunedIds: [], readRatio: 0.1, nowMs: lastTs + COST_PRUNE_IDLE_MS + 1 });
  assert.equal(cold.idle, true);
  assert.equal(cold.triggered, true);
  assert.deepEqual(cold.newlyPruned, ["c1"]);

  const errored = [...messages, assistantText("failed", lastTs + COST_PRUNE_IDLE_MS + 2, "error")];
  const stillCold = applyCostPrune({ messages: errored, prunedIds: [], readRatio: 0.1, nowMs: lastTs + COST_PRUNE_IDLE_MS + 3 });
  assert.equal(stillCold.idle, true, "error/aborted assistant messages do not reset the completed-assistant clock");
});

test("cost-prune never prunes protected tools, error results, or facade decompress", () => {
  const protectedNames = [
    "edit", "write", "patch", "subagent", "task", "skill",
    "todo", "todowrite", "todoread", "question", "ask_user_question",
    "compress", "squash", "decompress", "goal_update",
  ];
  for (const name of protectedNames) assert.equal(isProtectedToolName(name), true, name);
  assert.equal(isProtectedToolName("read"), false);
  assert.equal(isProtectedToolName("bash"), false);

  const messages: Msg[] = [user("start")];
  for (const [i, name] of protectedNames.entries()) {
    messages.push(assistantCall(`p${i}`, name));
    messages.push(toolResult(`p${i}`, "P".repeat(5_000), name));
  }
  messages.push(assistantCall("dec", "acp_context", { op: "decompress" }));
  messages.push(toolResult("dec", "D".repeat(5_000), "acp_context"));
  messages.push(assistantCall("search", "acp_context", { op: "search_context" }));
  messages.push(toolResult("search", "S".repeat(5_000), "acp_context"));
  messages.push(assistantCall("ok", "read"));
  messages.push(toolResult("ok", "O".repeat(5_000), "read"));
  messages.push(assistantCall("err", "bash"));
  messages.push(toolResult("err", "E".repeat(5_000), "bash", { isError: true }));
  const lastTs = 20_000_000;
  messages.push(...Array.from({ length: 11 }, (_, i) => assistantText(`step ${i}`, lastTs)));

  const out = applyCostPrune({ messages, prunedIds: [], readRatio: 0.1, nowMs: lastTs + COST_PRUNE_IDLE_MS + 1 });
  assert.equal(out.triggered, true);
  assert.deepEqual(new Set(out.newlyPruned), new Set(["search", "ok"]));
  for (const i of protectedNames.keys()) {
    const msg = out.messages.find((m) => m.toolCallId === `p${i}`)!;
    assert.notEqual(msg.content[0].text, COST_PRUNE_STUB, `protected ${protectedNames[i]} must remain intact`);
  }
  assert.notEqual(out.messages.find((m) => m.toolCallId === "dec")!.content[0].text, COST_PRUNE_STUB);
  assert.equal(out.messages.find((m) => m.toolCallId === "err")!.content[0].text, "E".repeat(5_000));
});

test("cost-prune marks are monotonic, batched, and pruned calls are not recounted", () => {
  const call = assistantCall("c1", "read");
  const result = toolResult("c1", "R".repeat(10_000));
  const call2 = assistantCall("c2", "bash");
  const result2 = toolResult("c2", "B".repeat(10_000), "bash");
  const base = [user("start"), call, result, call2, result2, ...Array.from({ length: 11 }, (_, i) => assistantText(`x${i}`, 1_000_000))];
  const first = applyCostPrune({ messages: base, prunedIds: [], readRatio: 0.5, nowMs: 1_000_000 });
  assert.deepEqual(first.newlyPruned, ["c1", "c2"]);
  assert.deepEqual(first.prunedIds, ["c1", "c2"]);

  const repeat = applyCostPrune({ messages: first.messages, prunedIds: first.prunedIds, readRatio: 0.5, nowMs: 1_000_000 });
  assert.deepEqual(repeat.newlyPruned, []);
  assert.equal(repeat.triggered, false);
  assert.equal(repeat.changed, false);
  assert.equal(repeat.messages, first.messages, "already-pruned stubs stay byte-identical");
  assert.equal(repeat.rent, 0, "pruned calls are excluded from rent");

  const call3 = assistantCall("c3", "grep");
  const result3 = toolResult("c3", "G".repeat(10_000), "grep");
  const grown = [user("start"), call, result, call2, result2, call3, result3, ...Array.from({ length: 11 }, (_, i) => assistantText(`x${i}`, 1_000_000))];
  const second = applyCostPrune({ messages: grown, prunedIds: first.prunedIds, readRatio: 0.5, nowMs: 1_000_000 });
  assert.deepEqual(second.newlyPruned, ["c3"]);
  assert.deepEqual(second.prunedIds, ["c1", "c2", "c3"]);
  assert.equal(second.messages.find((m) => m.toolCallId === "c1")!.content[0].text, COST_PRUNE_STUB);
  assert.equal(second.messages.find((m) => m.toolCallId === "c3")!.content[0].text, COST_PRUNE_STUB);
});

test("cost-prune sidecar persists the monotonic id set and stays v1-compatible", async () => {
  const dir = await mkdtemp(join(tmpdir(), "acp-cost-prune-state-"));
  try {
    const file = join(dir, "session.jsonl");
    const state = createInitialState();
    const store = new SessionStateStore();
    await store.save(state, file, "sid");
    const initial = JSON.parse(await readFile(`${file}.acp.json`, "utf8"));
    assert.equal(initial.prunedToolCallIds, undefined);

    const first = await store.addPrunedCallIds(state, ["c1", "c2"], file, "sid");
    assert.deepEqual(first, ["c1", "c2"]);
    const saved = JSON.parse(await readFile(`${file}.acp.json`, "utf8"));
    assert.equal(saved.schemaVersion, 1);
    assert.deepEqual(saved.prunedToolCallIds, ["c1", "c2"]);

    const restarted = new SessionStateStore();
    await restarted.load(file, "other-session-id");
    assert.deepEqual(restarted.getPrunedCallIds(file, "other-session-id"), ["c1", "c2"]);
    const merged = await restarted.addPrunedCallIds(await restarted.load(file, "other-session-id"), ["c2", "c3"], file, "other-session-id");
    assert.deepEqual(merged, ["c1", "c2", "c3"]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("cost-prune config toggle and model price ratio fallback", () => {
  assert.deepEqual(resolveCostPrune(undefined), { enabled: true });
  assert.deepEqual(resolveCostPrune(false), { enabled: false });
  assert.deepEqual(resolveCostPrune({ enabled: false }), { enabled: false });
  assert.deepEqual(resolveCostPrune({ enabled: true }), { enabled: true });
  assert.equal(resolveCacheReadRatio({ cost: { input: 3, cacheRead: 0.3 } }), 0.3 / 3);
  assert.equal(resolveCacheReadRatio({ cost: { input: 0, cacheRead: 0.3 } }), 0.1);
  assert.equal(resolveCacheReadRatio({}), 0.1);
});

test("cost-prune does not double-count tool outputs hidden by an active compression block", async () => {
  const dir = await mkdtemp(join(tmpdir(), "acp-cost-prune-block-"));
  try {
    const stateFile = join(dir, "s.session.jsonl");
    const old = Date.now() - 2 * COST_PRUNE_IDLE_MS;
    const entries: any[] = [
      { type: "message", id: "u1", parentId: null, timestamp: "", message: { role: "user", content: "start", timestamp: old } },
      { type: "message", id: "a1", parentId: null, timestamp: "", message: { role: "assistant", content: [{ type: "toolCall", id: "call-old", name: "read", arguments: { path: "big.txt" } }], timestamp: old, stopReason: "toolUse" } },
      { type: "message", id: "r1", parentId: null, timestamp: "", message: { role: "toolResult", toolCallId: "call-old", toolName: "read", content: [{ type: "text", text: "A".repeat(20_000) }], isError: false, timestamp: old } },
      ...Array.from({ length: 11 }, (_, i) => ({
        type: "message",
        id: `t${i}`,
        parentId: null,
        timestamp: "",
        message: { role: "assistant", content: [{ type: "text", text: `step ${i}` }], timestamp: old, stopReason: "stop" },
      })),
    ];
    const event = { type: "context", messages: entries.map((e) => e.message) };
    const baseAdapter = {
      modelContextLimit: 100_000,
      preserveRecentMessages: 1,
      coreOverrides: { preserveRecentTokens: 0 },
      degenerationGuard: false,
    };
    const A = captureApi();
    createAcpExtension({ ...baseAdapter, costPrune: false } as any)(A.api as any);
    const ctxA = fakeCtx(entries, stateFile, "sid-block", dir);
    await A.handlers.get("session_start")![0]!({}, ctxA);
    await A.handlers.get("context")![0]!(event, ctxA);
    const compressTool = A.api.tools.find((t: any) => t.name === "compress")!;
    const summary = "Detailed summary retaining the original findings, decisions and pending work, with sufficient length to pass the summary gate.";
    const compressed = await compressTool.execute("compress", { content: [{ startId: "m00002", endId: "m00003", summary }] }, undefined, undefined, ctxA);
    assert.match(extractText(compressed.content ?? compressed), /blocks: b\d+=/);
    const stateWithBlock = JSON.parse(await readFile(`${stateFile}.acp.json`, "utf8"));
    assert.equal(stateWithBlock.blocks[0].active, true);

    const B = captureApi();
    createAcpExtension({ ...baseAdapter, costPrune: true } as any)(B.api as any);
    const ctxB = fakeCtx(entries, stateFile, "sid-block", dir);
    await B.handlers.get("session_start")![0]!({}, ctxB);
    const out = await B.handlers.get("context")![0]!(event, ctxB);
    assert.equal(out.messages.some((m: any) => m.role === "toolResult" && m.toolCallId === "call-old"), false, "active block hides the old result");
    const stateAfter = JSON.parse(await readFile(`${stateFile}.acp.json`, "utf8"));
    assert.equal(stateAfter.prunedToolCallIds, undefined, "hidden output is not counted or marked for pruning");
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
    registerTool(tool: any) { this.tools.push(tool); },
    registerCommand(name: string, options: any) { this.commands.set(name, options); },
  };
  return { api, handlers };
}

function fakeCtx(entries: any[], stateFile: string, sid: string, cwd: string) {
  return {
    mode: "rpc",
    hasUI: false,
    cwd,
    ui: { notify: () => {}, confirm: async () => true, select: async () => undefined, input: async () => "", setStatus: () => {} },
    model: { id: "test-model", contextWindow: 1_000_000, cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 0.3 } },
    getContextUsage: () => null,
    sessionManager: {
      buildContextEntries: () => entries,
      getSessionId: () => sid,
      getSessionFile: () => stateFile,
    },
  };
}

test("cost-prune replaces tool results in the outbound view only, keeps pairing, and survives restart", async () => {
  const dir = await mkdtemp(join(tmpdir(), "acp-cost-prune-int-"));
  try {
    const stateFile = join(dir, "s.session.jsonl");
    const now = Date.now();
    const entries: any[] = [
      { type: "message", id: "u1", parentId: null, timestamp: "", message: { role: "user", content: "start", timestamp: now } },
      { type: "message", id: "a1", parentId: null, timestamp: "", message: { role: "assistant", content: [{ type: "toolCall", id: "call-old", name: "read", arguments: { path: "big.txt" } }], timestamp: now, stopReason: "toolUse" } },
      { type: "message", id: "r1", parentId: null, timestamp: "", message: { role: "toolResult", toolCallId: "call-old", toolName: "read", content: [{ type: "text", text: "A".repeat(20_000) }], isError: false, timestamp: now } },
      ...Array.from({ length: 11 }, (_, i) => ({
        type: "message",
        id: `a${i + 2}`,
        parentId: null,
        timestamp: "",
        message: { role: "assistant", content: [{ type: "text", text: `step ${i} ${"x".repeat(20)}` }], timestamp: now, stopReason: "stop" },
      })),
    ];
    const before = structuredClone(entries);
    const event = { type: "context", messages: entries.map((e) => e.message) };
    const adapter = { modelContextLimit: 1_000_000, degenerationGuard: false };

    const A = captureApi();
    createAcpExtension(adapter as any)(A.api as any);
    const ctxA = fakeCtx(entries, stateFile, "sid-a", dir);
    await A.handlers.get("session_start")![0]!({}, ctxA);
    const outA = await A.handlers.get("context")![0]!(event, ctxA);
    assert.deepEqual(entries, before, "persisted session entries are never rewritten");

    const prunedA = outA.messages.find((m: any) => m.role === "toolResult" && m.toolCallId === "call-old");
    assert.ok(prunedA, "tool result message structure and toolCallId are preserved");
    assert.equal(extractText(prunedA.content), COST_PRUNE_STUB);
    assert.ok(outA.messages.some((m: any) => m.role === "assistant" && Array.isArray(m.content) && m.content.some((b: any) => b.type === "toolCall" && b.id === "call-old")), "assistant tool call remains paired");
    assert.equal(outA.messages.filter((m: any) => m.role === "toolResult" && m.toolCallId === "call-old").length, 1);

    const sidecar = JSON.parse(await readFile(`${stateFile}.acp.json`, "utf8"));
    assert.deepEqual(sidecar.prunedToolCallIds, ["call-old"]);

    const outA2 = await A.handlers.get("context")![0]!(event, ctxA);
    assert.deepEqual(
      outA2.messages.map((m: any) => JSON.stringify(m)),
      outA.messages.map((m: any) => JSON.stringify(m)),
      "outbound bytes stay stable between pruning events",
    );

    const B = captureApi();
    createAcpExtension(adapter as any)(B.api as any);
    const ctxB = fakeCtx(entries, stateFile, "sid-after-restart", dir);
    await B.handlers.get("session_start")![0]!({}, ctxB);
    const outB = await B.handlers.get("context")![0]!(event, ctxB);
    assert.deepEqual(
      outB.messages.map((m: any) => JSON.stringify(m)),
      outA.messages.map((m: any) => JSON.stringify(m)),
      "pruned set survives restart from the sidecar",
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
