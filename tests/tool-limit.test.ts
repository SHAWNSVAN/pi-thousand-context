import { test } from "node:test";
import assert from "node:assert/strict";
import { Check } from "typebox/value";
import { createAcpExtension } from "../src/index.js";
import { tmpPath } from "./tmp-path.js";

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

function fakeCtx() {
  return {
    mode: "rpc",
    hasUI: false,
    ui: { notify: () => {}, confirm: async () => true, select: async () => undefined, input: async () => "", setStatus: () => {} },
    model: { contextWindow: 200_000 },
    sessionManager: {
      buildContextEntries: () => [],
      getEntries: () => [],
      getSessionId: () => "tool-limit-session",
      getSessionFile: () => tmpPath("nonexistent-tool-limit.session.json"),
    },
  };
}

const TOOLS: Array<{ name: string; base: Record<string, unknown> }> = [
  { name: "search_context", base: { query: "needle" } },
  { name: "acp_status", base: {} },
];

test("search_context/acp_status schemas enforce the same integer limit range 1..100", () => {
  const { api } = captureApi();
  createAcpExtension()(api as any);
  for (const { name, base } of TOOLS) {
    const tool = api.tools.find((t: { name: string }) => t.name === name);
    assert.ok(tool, `${name} registered`);
    const limit = tool.parameters.properties.limit;
    assert.equal(limit.type, "integer", `${name} limit is integer`);
    assert.equal(limit.minimum, 1, `${name} limit minimum`);
    assert.equal(limit.maximum, 100, `${name} limit maximum`);
    for (const good of [1, 50, 100]) {
      assert.equal(Check(tool.parameters, { ...base, limit: good }), true, `${name} accepts limit ${good}`);
    }
    for (const bad of [0, -1, 1.5, 101]) {
      assert.equal(Check(tool.parameters, { ...base, limit: bad }), false, `${name} rejects limit ${bad}`);
    }
    assert.equal(Check(tool.parameters, base), true, `${name} limit is optional`);
  }
});

test("search_context/acp_status execution entry rejects out-of-range/non-integer limits", async () => {
  const { api } = captureApi();
  createAcpExtension()(api as any);
  for (const { name, base } of TOOLS) {
    const tool = api.tools.find((t: { name: string }) => t.name === name)!;
    for (const bad of [0, -1, 1.5, 101, Number.POSITIVE_INFINITY, Number.NaN]) {
      await assert.rejects(
        async () => tool.execute(`tc-${name}`, { ...base, limit: bad }, undefined, undefined, fakeCtx()),
        /limit must be an integer between 1 and 100/,
        `${name} rejects ${bad}`,
      );
    }
    const result = await tool.execute(`tc-${name}-ok`, { ...base, limit: 1 }, undefined, undefined, fakeCtx());
    assert.equal(result.content[0]?.type, "text", `${name} accepts limit 1`);
    const upper = await tool.execute(`tc-${name}-max`, { ...base, limit: 100 }, undefined, undefined, fakeCtx());
    assert.equal(upper.content[0]?.type, "text", `${name} accepts limit 100`);
  }
});
