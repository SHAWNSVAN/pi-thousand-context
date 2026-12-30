import { test } from "node:test";
import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { createCore, createInitialState, viableRanges } from "acp-kernel";
import { createAcpExtension } from "../src/index.js";
import { resolveConfig } from "../src/config.js";
import { tmpPath } from "./tmp-path.js";

type SentMessage = { customType: string; content: string; display: boolean };
type Notification = { msg: string; type?: string };

function captureApi(sent: Array<SentMessage & { options?: unknown }>) {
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
    sendMessage(message: SentMessage, options?: unknown) { sent.push({ ...message, options }); },
  };
  return { api, handlers };
}

function userMsg(id: string, text: string) {
  return { type: "custom_message", customType: "test-history", id, parentId: null, timestamp: "", content: text, display: true };
}

function fakeCtx(entries: any[], stateFile: string, notifies: Notification[]) {
  const usage = { tokens: 10_000, percent: 0.05 };
  return {
    mode: "rpc",
    hasUI: false,
    ui: {
      notify: (msg: string, type?: string) => { notifies.push({ msg, type }); },
      confirm: async () => true,
      select: async () => undefined,
      input: async () => "",
      setStatus: () => {},
    },
    model: { contextWindow: 200_000, id: "test-model" },
    getContextUsage: () => usage,
    sessionManager: {
      buildContextEntries: () => entries,
      getSessionId: () => "test-session",
      getSessionFile: () => stateFile,
    },
  };
}

async function emit(handlers: Map<string, any[]>, type: string, event: any, ctx: any) {
  for (const handler of handlers.get(type) ?? []) await handler({ type, ...event }, ctx);
}

test("/acp-prune compress handles empty ranges, all recommended ranges, gate/reset, and actual tool result", async () => {
  const stateFile = tmpPath("pai-acp-manual-prune.session.json");
  await rm(`${stateFile}.acp.json`, { force: true });

  const adapter = {
    modelContextLimit: 200_000,
    preserveRecentMessages: 1,
    preserveRecentTokens: 0,
    compress: { minNudgeUsagePct: 0.9 },
  };

  // Empty ranges: report and do not request a model turn.
  {
    const sent: SentMessage[] = [];
    const notifies: Notification[] = [];
    const { api, handlers } = captureApi(sent);
    createAcpExtension(adapter)(api as any);
    const entries = [userMsg("e1", "tiny")];
    const ctx = fakeCtx(entries, stateFile, notifies);
    await emit(handlers, "context", { messages: [] }, ctx);
    const command = api.commands.get("acp-prune");
    assert.ok(command, "acp-prune command is registered");
    await command.handler("compress", ctx);
    assert.equal(sent.length, 0, "empty ranges must not start a model turn");
    assert.ok(notifies.some((n) => n.msg.includes("无可压内容")), "empty ranges notify 无可压内容");
  }

  await rm(`${stateFile}.acp.json`, { force: true });
  const big = "中".repeat(6000);
  const entries = [userMsg("e1", big), userMsg("e2", big), userMsg("e3", big), userMsg("e4", big)];

  const config = resolveConfig(adapter, 200_000);
  const turn = createCore().processTurn({
    messages: entries.map((e) => ({ id: e.id, role: "user", contentType: "text", text: e.content })),
    state: createInitialState(),
    config,
    tokenCount: 10_000,
  });
  const expected = viableRanges(turn.nudge?.compressibleRanges ?? []);
  assert.ok(expected.length > 0, "fixture has recommended ranges");
  assert.equal(turn.nudge?.shouldInject, false, "fixture is below the automatic nudge floor");

  const sent: SentMessage[] = [];
  const notifies: Notification[] = [];
  const { api, handlers } = captureApi(sent);
  createAcpExtension(adapter)(api as any);
  const ctx = fakeCtx(entries, stateFile, notifies);
  await emit(handlers, "context", { messages: [] }, ctx);
  const command = api.commands.get("acp-prune");

  await command.handler("compress", ctx);
  assert.equal(sent.length, 1, "one turn requested");
  assert.equal(sent[0]!.options?.triggerTurn, true);
  for (const range of expected) {
    assert.ok(
      sent[0]!.content.includes(`startId="${range.startRef}" endId="${range.endRef}"`),
      `prompt lists every recommended range (${range.startRef}–${range.endRef})`,
    );
  }

  const compressTool = api.tools.find((t: any) => t.name === "compress")!;
  const summaries = expected.map((range) => ({
    startId: range.startRef,
    endId: range.endRef,
    summary: `手动压缩摘要：保留了这段会话中的所有路径、函数签名、错误信息与关键决策 ${range.startRef}-${range.endRef}。` + "详细内容。".repeat(30),
  }));
  const result = await compressTool.execute("tc-manual", { content: summaries }, undefined, undefined, ctx);
  const text = result.content?.[0]?.text ?? "";
  assert.match(text, /▣ ACP/, "compress actually folded the ranges");
  assert.ok(result.details?.acpFolded?.ranges?.length === expected.length, "actual tool result records every recommended range");
  await emit(handlers, "tool_result", {
    toolName: "compress",
    toolCallId: "tc-manual",
    input: { content: expected.map((range) => ({ startId: range.startRef, endId: range.endRef })) },
    content: result.content,
    details: result.details,
    isError: false,
  }, ctx);
  assert.ok(notifies.some((n) => n.msg.includes("压缩成功")), "reports success from actual tool result");

  // Turn end resets the unprompted-gate: a below-floor compress is refused again.
  await emit(handlers, "agent_end", { messages: [] }, ctx);
  const afterEnd = await compressTool.execute(
    "tc-after-end",
    { content: [{ startId: "m00004", endId: "m00004", summary: "不应通过" }] },
    undefined,
    undefined,
    ctx,
  );
  assert.match(afterEnd.content?.[0]?.text ?? "", /nudge-driven/, "gate reset after turn end");

  // Missing proof details must not report success, and the first tool response resets the gate.
  const missingProofState = tmpPath("pai-acp-manual-prune-missing-proof.session.json");
  await rm(`${missingProofState}.acp.json`, { force: true });
  {
    const sent2: SentMessage[] = [];
    const notifies2: Notification[] = [];
    const { api: api2, handlers: handlers2 } = captureApi(sent2);
    createAcpExtension(adapter)(api2 as any);
    const ctx2 = fakeCtx(entries, missingProofState, notifies2);
    await emit(handlers2, "context", { messages: [] }, ctx2);
    const command2 = api2.commands.get("acp-prune");
    await command2.handler("compress", ctx2);
    assert.equal(sent2.length, 1, "one turn requested for missing-proof case");
    await emit(handlers2, "tool_result", {
      toolName: "compress",
      toolCallId: "tc-missing-proof",
      input: { content: expected.map((range) => ({ startId: range.startRef, endId: range.endRef })) },
      content: [{ type: "text", text: "▣ ACP | 24.0K → 24.0K tokens (~0 reclaimed, blocks: b1=m00001)" }],
      details: undefined,
      isError: false,
    }, ctx2);
    assert.ok(!notifies2.some((n) => n.msg.includes("压缩成功")), "missing proof details must not report success");
    assert.ok(notifies2.some((n) => n.msg.includes("压缩被拒绝")), "missing proof details report refusal/unconfirmed");
    const compressTool2 = api2.tools.find((t: any) => t.name === "compress")!;
    const afterRefusal = await compressTool2.execute("tc-after-refusal", { content: summaries }, undefined, undefined, ctx2);
    assert.match(afterRefusal.content?.[0]?.text ?? "", /nudge-driven/, "gate reset after first refused tool response");
  }
});
