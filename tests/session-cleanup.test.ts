import { test } from "node:test";
import assert from "node:assert/strict";
import type { SessionEntry, SessionMessageEntry } from "@earendil-works/pi-coding-agent";
import { applyResumeCleanup, classifyToolFailure, formatGrepMatch, normalizeGrepOutput, planResumeCleanup } from "../src/session-cleanup.js";
import { createRuntime } from "../src/runtime.js";
import { createAcpExtension } from "../src/index.js";

function msgEntry(id: string, message: object): SessionMessageEntry {
  return {
    type: "message",
    id,
    parentId: null,
    timestamp: "2026-12-21T00:00:00.000Z",
    message: message as SessionMessageEntry["message"],
  };
}

function userEntry(id: string, text: string): SessionMessageEntry {
  return msgEntry(id, { role: "user", content: text, timestamp: 1 });
}

function assistantCalls(id: string, calls: Array<{ id: string; name: string; arguments?: unknown }>): SessionMessageEntry {
  return msgEntry(id, {
    role: "assistant",
    content: [
      ...calls.map((call) => ({ type: "toolCall", id: call.id, name: call.name, arguments: call.arguments ?? {} })),
    ],
    timestamp: 1,
  });
}

function toolEntry(id: string, callId: string, name: string, text: string | unknown[], isError: boolean): SessionMessageEntry {
  return msgEntry(id, {
    role: "toolResult",
    toolCallId: callId,
    toolName: name,
    content: typeof text === "string" ? [{ type: "text", text }] : text,
    isError,
    timestamp: 1,
  });
}

test("failure classification covers empty, timeout, cancelled, stderr, and diagnostics", () => {
  assert.equal(classifyToolFailure(""), "empty");
  assert.equal(classifyToolFailure(" \n\t "), "empty");
  assert.equal(classifyToolFailure("Command timed out after 30000ms"), "timeout");
  assert.equal(classifyToolFailure("ETIMEDOUT"), "timeout");
  assert.equal(classifyToolFailure("Cancelled by user"), "cancelled");
  assert.equal(classifyToolFailure("Aborted"), "cancelled");
  assert.equal(classifyToolFailure("Command failed\nstderr: ENOENT: no such file"), "diagnostic");
  assert.equal(classifyToolFailure("stderr: ENOENT: no such file"), "diagnostic");
  assert.equal(classifyToolFailure("src/a.ts(3,5): error TS2322: Type 'string' is not assignable to type 'number'."), "diagnostic");
  assert.equal(classifyToolFailure("FAIL tests/a.test.ts\nAssertionError [ERR_ASSERTION]: expected 1 to equal 2"), "diagnostic");
  assert.equal(classifyToolFailure("Command timed out after 30s\nstderr: Killed"), "diagnostic");
});

test("non-text payloads stay even when accompanied by low-information failure text", () => {
  const entries: SessionEntry[] = [
    userEntry("u1", "look"),
    assistantCalls("a1", [{ id: "tc-img", name: "read" }]),
    toolEntry("t1", "tc-img", "read", [
      { type: "text", text: "Command timed out after 30000ms" },
      { type: "image", data: "aGVsbG8=", mimeType: "image/png" },
    ], true),
    assistantCalls("a2", [{ id: "tc-img-only", name: "read" }]),
    toolEntry("t2", "tc-img-only", "read", [{ type: "image", data: "x" }], true),
  ];
  const before = JSON.stringify(entries);
  const plan = planResumeCleanup(entries);
  assert.equal(plan.droppedEntryIds.size, 0);
  assert.equal(plan.droppedCallIds.size, 0);
  const view = applyResumeCleanup(entries, plan);
  assert.equal(view, entries);
  assert.equal(JSON.stringify(entries), before);
  assert.ok(JSON.stringify(view).includes("image/png"));
});

test("historical grep normalization removes context rows and emits canonical matches", () => {
  const raw = [
    "src/a.ts-1- before context",
    "src/a.ts:2: match one",
    "src/a.ts-3- after context",
    "src/b.ts:9:match two",
    "src/b.ts-10- context",
  ].join("\n");
  const expected = "src/a.ts:2: match one\nsrc/b.ts:9: match two";
  assert.equal(formatGrepMatch("src/a.ts", 2, "match one"), "src/a.ts:2: match one");
  assert.equal(normalizeGrepOutput(raw, "grep"), expected);
  assert.equal(normalizeGrepOutput("No matches found", "grep"), "No matches found");
  assert.equal(normalizeGrepOutput("error: not grep\nfoo-1- bar", "bash"), "error: not grep\nfoo-1- bar");
  assert.equal(normalizeGrepOutput(""), "");

  const entries: SessionEntry[] = [
    userEntry("u1", "search"),
    assistantCalls("a1", [{ id: "tc-grep", name: "grep" }]),
    toolEntry("t1", "tc-grep", "grep", raw, false),
  ];
  const before = JSON.stringify(entries);
  const plan = planResumeCleanup(entries);
  const view = applyResumeCleanup(entries, plan);
  const message = (view[2] as SessionMessageEntry).message as { content: Array<{ text: string }> };
  assert.equal(message.content[0]?.text, expected);
  assert.equal(JSON.stringify(entries), before, "persisted grep entry stays untouched");
  assert.equal(applyResumeCleanup(view, plan), view, "grep normalization is idempotent");
});

test("historical bash grep output also drops context rows", () => {
  const raw = "src/a.ts-1- before\nsrc/a.ts:2: hit\nsrc/a.ts-3- after\n";
  assert.equal(normalizeGrepOutput(raw, "bash"), "src/a.ts:2: hit\n");
});

test("resume cleanup drops only low-information failures and keeps diagnostics", () => {
  const entries: SessionEntry[] = [
    userEntry("u1", "run things"),
    assistantCalls("a1", [{ id: "tc-empty", name: "bash" }]),
    toolEntry("t1", "tc-empty", "bash", "", true),
    assistantCalls("a2", [{ id: "tc-ws", name: "bash" }]),
    toolEntry("t2", "tc-ws", "bash", "  \n\t", true),
    assistantCalls("a3", [{ id: "tc-timeout", name: "bash" }]),
    toolEntry("t3", "tc-timeout", "bash", "Command timed out after 30000ms", true),
    assistantCalls("a4", [{ id: "tc-cancel", name: "bash" }]),
    toolEntry("t4", "tc-cancel", "bash", "Cancelled by user", true),
    assistantCalls("a5", [{ id: "tc-stderr", name: "bash" }]),
    toolEntry("t5", "tc-stderr", "bash", "Command failed\nstderr: ENOENT: no such file", true),
    assistantCalls("a6", [{ id: "tc-test", name: "bash" }]),
    toolEntry("t6", "tc-test", "bash", "FAIL tests/a.test.ts\nAssertionError: expected 1 to equal 2", true),
    assistantCalls("a7", [{ id: "tc-ok", name: "bash" }]),
    toolEntry("t7", "tc-ok", "bash", "", false),
  ];
  const before = JSON.stringify(entries);
  const plan = planResumeCleanup(entries);
  const view = applyResumeCleanup(entries, plan);

  assert.deepEqual([...plan.droppedEntryIds].sort(), ["t1", "t2", "t3", "t4"]);
  assert.deepEqual([...plan.droppedCallIds].sort(), ["tc-cancel", "tc-empty", "tc-timeout", "tc-ws"]);
  const ids = view.map((entry) => entry.id);
  for (const dropped of ["a1", "t1", "a2", "t2", "a3", "t3", "a4", "t4"]) {
    assert.ok(!ids.includes(dropped), `${dropped} should be omitted from the resume view`);
  }
  for (const kept of ["t5", "t6", "t7"]) {
    assert.ok(ids.includes(kept), `${kept} should remain in the resume view`);
  }
  assert.equal(JSON.stringify(entries), before, "input entries must stay untouched");
  assert.equal(view.length, 7);
});

test("cleanup is view-only and immutable even with frozen entries", () => {
  const entries: SessionEntry[] = [
    userEntry("u1", "hi"),
    assistantCalls("a1", [{ id: "tc1", name: "bash" }]),
    toolEntry("t1", "tc1", "bash", "timeout", true),
    userEntry("u2", "next"),
  ];
  for (const entry of entries) {
    Object.freeze(entry);
    if (entry.type === "message") {
      Object.freeze(entry.message);
      const content = (entry.message as { content?: unknown }).content;
      if (Array.isArray(content)) {
        for (const block of content) Object.freeze(block);
        Object.freeze(content);
      }
    }
  }
  Object.freeze(entries);
  const before = JSON.stringify(entries);
  const plan = planResumeCleanup(entries);
  const view = applyResumeCleanup(entries, plan);
  assert.deepEqual(view.map((entry) => entry.id), ["u1", "u2"]);
  assert.equal(JSON.stringify(entries), before);
  assert.notEqual(view, entries);
  // Duplicate application is idempotent.
  assert.equal(applyResumeCleanup(view, plan), view);
  // Nothing to drop returns the original array.
  const clean: SessionEntry[] = [userEntry("u1", "hi")];
  assert.equal(applyResumeCleanup(clean, planResumeCleanup(clean)), clean);
});

test("mixed parallel tool calls drop only the low-information failure pair", () => {
  const entries: SessionEntry[] = [
    userEntry("u1", "run"),
    assistantCalls("a1", [{ id: "tc1", name: "bash" }, { id: "tc2", name: "bash" }]),
    toolEntry("t1", "tc1", "bash", "timed out", true),
    toolEntry("t2", "tc2", "bash", "src/a.ts(1,1): error TS1005", true),
  ];
  const view = applyResumeCleanup(entries, planResumeCleanup(entries));
  const assistant = view.find((entry) => entry.id === "a1") as SessionMessageEntry;
  const blocks = (assistant.message as { content: Array<{ id?: string }> }).content;
  assert.deepEqual(blocks.map((block) => block.id), ["tc2"]);
  assert.deepEqual(view.map((entry) => entry.id), ["u1", "a1", "t2"]);
});

test("empty and non-message input passes through unchanged", () => {
  const entries: SessionEntry[] = [
    { type: "custom", id: "c1", parentId: null, timestamp: "", customType: "x", data: {} } as SessionEntry,
    { type: "context_edit", id: "e1", parentId: null, timestamp: "", targetId: "u1", replacement: null } as unknown as SessionEntry,
  ];
  const plan = planResumeCleanup(entries);
  assert.equal(plan.droppedEntryIds.size, 0);
  assert.equal(plan.droppedCallIds.size, 0);
  assert.equal(applyResumeCleanup(entries, plan), entries);
  assert.equal(applyResumeCleanup([], planResumeCleanup([])).length, 0);
});

test("runtime applies resume cleanup once to the model-facing entries", async () => {
  const runtime = createRuntime({});
  const entries: SessionEntry[] = [
    userEntry("u1", "run"),
    assistantCalls("a1", [{ id: "tc1", name: "bash" }]),
    toolEntry("t1", "tc1", "bash", "Command timed out after 30000ms", true),
  ];
  const ctx = {
    mode: "rpc",
    cwd: process.cwd(),
    hasUI: false,
    ui: { notify() {}, setStatus() {} },
    model: { contextWindow: 200000, maxTokens: 100 },
    sessionManager: {
      buildContextEntries: () => entries,
      getEntries: () => entries,
      getSessionId: () => "resume-cleanup-runtime",
      getSessionFile: () => undefined,
    },
  } as any;

  runtime.startSession("resume-cleanup-runtime");
  assert.equal(runtime.armResumeCleanup("resume-cleanup-runtime"), true);
  assert.equal(runtime.armResumeCleanup("resume-cleanup-runtime"), false, "duplicate resume arm is a no-op");
  const first = await runtime.stateFor(ctx);
  assert.deepEqual(first.entries.map((entry) => entry.id), ["u1"]);
  assert.equal(entries.length, 3, "persisted entries stay intact");

  entries.push(
    assistantCalls("a2", [{ id: "tc2", name: "bash" }]),
    toolEntry("t2", "tc2", "bash", "timeout", true) as SessionMessageEntry,
  );
  const second = await runtime.stateFor(ctx);
  assert.deepEqual(second.entries.map((entry) => entry.id), ["u1", "a2", "t2"], "cleanup is not reapplied to later entries");
  assert.equal(entries.length, 5);
});

function lifecycleHarness(entries: any[], sid: string) {
  const handlers = new Map<string, any[]>();
  const api = {
    tools: [] as any[],
    on(name: string, fn: any) {
      const list = handlers.get(name) ?? [];
      list.push(fn);
      handlers.set(name, list);
    },
    registerTool(tool: any) { this.tools.push(tool); },
    registerCommand() {},
  };
  createAcpExtension()(api as any);
  const ctx: any = {
    mode: "rpc",
    cwd: process.cwd(),
    hasUI: false,
    ui: { notify() {}, setStatus() {} },
    model: { contextWindow: 100000, maxTokens: 1 },
    sessionManager: {
      buildContextEntries: () => entries,
      getEntries: () => entries,
      getSessionId: () => sid,
      getSessionFile: () => undefined,
    },
  };
  return {
    ctx,
    start: async (reason: string) => {
      for (const fn of handlers.get("session_start") ?? []) {
        await fn({ type: "session_start", reason }, ctx);
      }
    },
    context: async () => {
      let event: any = { type: "context", messages: [] };
      for (const fn of handlers.get("context") ?? []) {
        const out = await fn(event, ctx);
        if (out) event = { ...event, ...out };
      }
      return event.messages as any[];
    },
  };
}

test("stale file placeholders replace superseded read/edit/write results", () => {
  const entries: SessionEntry[] = [
    userEntry("u1", "inspect files"),
    assistantCalls("a1", [{ id: "tc-old-read", name: "read", arguments: { path: "src/a.ts" } }]),
    toolEntry("t1", "tc-old-read", "read", "old a contents", false),
    assistantCalls("a2", [{ id: "tc-new-read", name: "read", arguments: { path: "src/a.ts" } }]),
    toolEntry("t2", "tc-new-read", "read", "new a contents", false),
    assistantCalls("a3", [{ id: "tc-edit-b", name: "edit", arguments: { path: "src/b.ts" } }]),
    toolEntry("t3", "tc-edit-b", "edit", "edited b", false),
    assistantCalls("a4", [{ id: "tc-write-b", name: "write", arguments: { path: "src/b.ts" } }]),
    toolEntry("t4", "tc-write-b", "write", "wrote b", false),
    assistantCalls("a5", [{ id: "tc-write-c", name: "write", arguments: { path: "src/c.ts" } }]),
    toolEntry("t5", "tc-write-c", "write", "wrote c", false),
    assistantCalls("a6", [{ id: "tc-edit-c", name: "edit", arguments: { path: "src/c.ts" } }]),
    toolEntry("t6", "tc-edit-c", "edit", "edited c", false),
    assistantCalls("a7", [{ id: "tc-other", name: "read", arguments: { path: "src/unrelated.ts" } }]),
    toolEntry("t7", "tc-other", "read", "unrelated contents", false),
  ];
  const before = JSON.stringify(entries);
  const plan = planResumeCleanup(entries);
  assert.deepEqual([...plan.normalizedEntryText.keys()].sort(), ["t1", "t3", "t5"]);
  assert.equal(plan.normalizedEntryText.get("t1"), "[expired: src/a.ts]");
  assert.equal(plan.normalizedEntryText.get("t3"), "[expired: src/b.ts]");
  assert.equal(plan.normalizedEntryText.get("t5"), "[expired: src/c.ts]");
  assert.equal(plan.droppedEntryIds.size, 0);
  assert.equal(plan.droppedCallIds.size, 0);

  const view = applyResumeCleanup(entries, plan);
  const textOf = (id: string) => {
    const entry = view.find((candidate) => candidate.id === id) as SessionMessageEntry;
    return (entry.message as { content: Array<{ text: string }> }).content[0]?.text;
  };
  assert.equal(textOf("t1"), "[expired: src/a.ts]");
  assert.equal(textOf("t2"), "new a contents", "latest read stays verbatim");
  assert.equal(textOf("t3"), "[expired: src/b.ts]");
  assert.equal(textOf("t4"), "wrote b", "latest write stays verbatim");
  assert.equal(textOf("t5"), "[expired: src/c.ts]");
  assert.equal(textOf("t6"), "edited c", "latest edit stays verbatim");
  assert.equal(textOf("t7"), "unrelated contents", "unrelated path stays verbatim");
  assert.deepEqual(view.map((entry) => entry.id), entries.map((entry) => entry.id), "message references and call pairs remain");
  const staleCall = (((view.find((entry) => entry.id === "a1") as SessionMessageEntry).message as { content: Array<{ id?: string }> }).content[0]);
  assert.equal(staleCall?.id, "tc-old-read");
  assert.equal(JSON.stringify(entries), before, "persisted entries stay untouched");
  assert.equal(applyResumeCleanup(view, plan), view, "placeholder projection is idempotent");
});

test("failed and ambiguous file calls cannot supersede successful results", () => {
  const entries: SessionEntry[] = [
    userEntry("u1", "edit files"),
    assistantCalls("a1", [{ id: "tc-read-ok", name: "read", arguments: { path: "src/a.ts" } }]),
    toolEntry("t1", "tc-read-ok", "read", "good a contents", false),
    assistantCalls("a2", [{ id: "tc-read-fail", name: "read", arguments: { path: "src/a.ts" } }]),
    toolEntry("t2", "tc-read-fail", "read", "src/a.ts(1,1): error TS1005", true),
    assistantCalls("a3", [{ id: "tc-edit-missing", name: "edit", arguments: {} }]),
    toolEntry("t3", "tc-edit-missing", "edit", "missing path result", false),
    assistantCalls("a4", [{ id: "tc-write-bad", name: "write", arguments: { path: 42 } }]),
    toolEntry("t4", "tc-write-bad", "write", "ambiguous path result", false),
    assistantCalls("a5", [{ id: "tc-read-ok2", name: "read", arguments: { path: "src/a.ts" } }]),
    toolEntry("t5", "tc-read-ok2", "read", "newer a contents", false),
    assistantCalls("a6", [{ id: "tc-write-ok", name: "write", arguments: { path: "src/b.ts" } }]),
    toolEntry("t6", "tc-write-ok", "write", "wrote b", false),
    assistantCalls("a7", [{ id: "tc-edit-fail-b", name: "edit", arguments: { path: "src/b.ts" } }]),
    toolEntry("t7", "tc-edit-fail-b", "edit", "failed edit of b", true),
  ];
  const before = JSON.stringify(entries);
  const plan = planResumeCleanup(entries);
  assert.equal(plan.normalizedEntryText.get("t1"), "[expired: src/a.ts]");
  assert.equal(plan.normalizedEntryText.has("t2"), false, "diagnostic failure is preserved");
  assert.equal(plan.normalizedEntryText.has("t3"), false, "missing path is ambiguous");
  assert.equal(plan.normalizedEntryText.has("t4"), false, "non-string path is ambiguous");
  assert.equal(plan.normalizedEntryText.has("t5"), false, "latest successful read stays");
  assert.equal(plan.normalizedEntryText.has("t6"), false, "failed edit cannot supersede successful write");
  assert.equal(plan.normalizedEntryText.has("t7"), false);
  assert.equal(plan.droppedEntryIds.size, 0);

  const view = applyResumeCleanup(entries, plan);
  const contentOf = (id: string) => JSON.stringify((view.find((entry) => entry.id === id) as SessionMessageEntry).message);
  assert.ok(!contentOf("t1").includes("good a contents"));
  assert.ok(contentOf("t1").includes("[expired: src/a.ts]"));
  assert.ok(contentOf("t2").includes("error TS1005"));
  assert.ok(contentOf("t3").includes("missing path result"));
  assert.ok(contentOf("t4").includes("ambiguous path result"));
  assert.ok(contentOf("t5").includes("newer a contents"));
  assert.ok(contentOf("t6").includes("wrote b"));
  assert.ok(contentOf("t7").includes("failed edit of b"));
  assert.equal(JSON.stringify(entries), before);
  assert.equal(applyResumeCleanup(view, plan), view);
});

const lifecycleEntries = (): SessionEntry[] => [
  userEntry("u1", "run the checks"),
  assistantCalls("a1", [{ id: "tc-timeout", name: "bash" }]),
  toolEntry("t1", "tc-timeout", "bash", "Command timed out after 30000ms", true),
  assistantCalls("a2", [{ id: "tc-diag", name: "bash" }]),
  toolEntry("t2", "tc-diag", "bash", "src/a.ts(3,5): error TS2322: bad type", true),
  userEntry("u2", "continue"),
];

function messageText(messages: any[]): string {
  return JSON.stringify(messages);
}

test("lifecycle: startup keeps history, resume omits only low-information failures", async () => {
  const startup = lifecycleHarness(lifecycleEntries(), "lifecycle-startup");
  await startup.start("startup");
  const startupVisible = messageText(await startup.context());
  assert.ok(startupVisible.includes("Command timed out after 30000ms"));

  const resumed = lifecycleHarness(lifecycleEntries(), "lifecycle-resume");
  await resumed.start("resume");
  const resumedVisible = messageText(await resumed.context());
  assert.ok(!resumedVisible.includes("Command timed out after 30000ms"));
  assert.ok(resumedVisible.includes("error TS2322"), "diagnostic failure stays visible");
});

test("lifecycle: historical grep context removal happens only on resume", async () => {
  const entries = (): SessionEntry[] => [
    userEntry("u1", "search files"),
    assistantCalls("a1", [{ id: "tc-grep", name: "grep" }]),
    toolEntry("t1", "tc-grep", "grep", "src/a.ts-1- context row\nsrc/a.ts:2: match row", false),
  ];
  const startup = lifecycleHarness(entries(), "grep-lifecycle-startup");
  await startup.start("startup");
  const startupVisible = messageText(await startup.context());
  assert.ok(startupVisible.includes("context row"));

  const resumed = lifecycleHarness(entries(), "grep-lifecycle-resume");
  await resumed.start("resume");
  const resumedVisible = messageText(await resumed.context());
  assert.ok(!resumedVisible.includes("context row"));
  assert.ok(resumedVisible.includes("src/a.ts:2: match row"));
});

test("lifecycle: stale file placeholders apply only on resume and leave later live reads alone", async () => {
  const entries: SessionEntry[] = [
    userEntry("u1", "read a.ts"),
    assistantCalls("a1", [{ id: "tc-old", name: "read", arguments: { path: "src/a.ts" } }]),
    toolEntry("t1", "tc-old", "read", "old read body", false),
    assistantCalls("a2", [{ id: "tc-write", name: "write", arguments: { path: "src/a.ts" } }]),
    toolEntry("t2", "tc-write", "write", "write summary", false),
  ];

  const startup = lifecycleHarness(entries, "stale-lifecycle-startup");
  await startup.start("startup");
  const startupVisible = messageText(await startup.context());
  assert.ok(startupVisible.includes("old read body"));
  assert.ok(!startupVisible.includes("[expired:"));

  const resumed = lifecycleHarness(entries, "stale-lifecycle-resume");
  await resumed.start("resume");
  const resumedVisible = messageText(await resumed.context());
  assert.ok(!resumedVisible.includes("old read body"));
  assert.ok(resumedVisible.includes("[expired: src/a.ts]"));
  assert.ok(resumedVisible.includes("write summary"));

  entries.push(
    assistantCalls("a3", [{ id: "tc-live", name: "read", arguments: { path: "src/a.ts" } }]),
    toolEntry("t3", "tc-live", "read", "later live read body", false) as SessionMessageEntry,
  );
  const afterLive = await resumed.context();
  const visible = messageText(afterLive);
  assert.ok(!visible.includes("old read body"));
  assert.ok(visible.includes("[expired: src/a.ts]"), "old placeholder stays from the frozen resume plan");
  assert.ok(visible.includes("later live read body"), "later live read is not rescanned or rewritten");
  assert.ok(entries.some((entry) => entry.id === "t1" && JSON.stringify(entry).includes("old read body")), "persisted entry remains intact");
});
