import { test } from "node:test";
import assert from "node:assert/strict";
import {
  assignRefs,
  buildCompressibleRanges,
  computeProtectedRefs,
  createCore,
  createInitialState,
  defaultConfig,
  type CoreMessage,
} from "acp-kernel";
import {
  baseSessionEntryId,
  coreOutToAgentMessages,
  entriesToCoreMessages,
  protectLatestUserMessage,
} from "../src/messages.js";
import type { AgentMessage, SessionEntry, SessionMessageEntry } from "@earendil-works/pi-coding-agent";

const SUMMARY =
  "A detailed summary retaining the original findings, decisions and pending work, long enough to pass the summary gate.";
const pad = (text: string, tokens: number) => `${text} ` + "x".repeat(Math.max(0, tokens * 4 - text.length - 1));

function msgEntry(id: string, message: object, parentId: string | null = null): SessionMessageEntry {
  return {
    type: "message",
    id,
    parentId,
    timestamp: new Date().toISOString(),
    message: message as SessionMessageEntry["message"],
  };
}
function userMsg(text: string, blocks?: unknown[]): object {
  return { role: "user", content: blocks ?? text, timestamp: Date.now() };
}
function assistantMsg(text: string): object {
  return { role: "assistant", content: [{ type: "text", text }], timestamp: Date.now() };
}

function project(entries: SessionEntry[], preserveRecent = 0) {
  const messages = entriesToCoreMessages(entries);
  const state = createInitialState();
  state.messageRefs = assignRefs(messages, { existing: state.messageRefs, nextIndex: 1 }).map;
  const config = defaultConfig(100000);
  config.preserveRecentMessages = preserveRecent;
  config.preserveRecentTokens = 0;
  config.compress.minCompressRange = 0;
  config.compress.minSummaryLength = 0;
  return { messages, state, config };
}

function refOf(state: ReturnType<typeof createInitialState>, id: string): string {
  const ref = state.messageRefs.byRaw[id];
  assert.ok(ref && ref !== "BLOCKED", `expected ref for ${id}`);
  return ref;
}

test("valid marked reference splits into instructions + reference; outbound stays verbatim", () => {
  const text = "before keep.\n[tc-reference]\nDATA-LINE-1\nDATA-LINE-2\n[/tc-reference]\nafter keep.";
  const entries = [msgEntry("u1", userMsg(text))];
  const messages = entriesToCoreMessages(entries);
  assert.equal(messages.length, 3);
  assert.equal(messages[0]!.id, "u1");
  assert.equal(messages[1]!.referenceSegment, true);
  assert.equal(messages[1]!.text, "DATA-LINE-1\nDATA-LINE-2");
  assert.equal(messages[1]!.originMessageId, "u1");
  assert.equal(messages[2]!.originMessageId, "u1");
  assert.ok(!messages[0]!.referenceSegment && !messages[2]!.referenceSegment);
  assert.equal(messages.map((m) => m.text).join(""), text);

  const tagged = messages.map((m, i) => ({
    ...m,
    text: `<acp type="m" id="${refOf(createInitialStateWith(messages), m.id)}" tokens="1">${refOf(createInitialStateWith(messages), m.id)}</acp>\n${m.text}`,
  }));
  const original = new Map<string, AgentMessage>([["u1", { role: "user", content: text } as AgentMessage]]);
  const out = coreOutToAgentMessages(tagged, original);
  assert.equal(out.length, 1);
  assert.equal((out[0] as any).content.startsWith(text), true);
});

function createInitialStateWith(messages: CoreMessage[]) {
  const state = createInitialState();
  state.messageRefs = assignRefs(messages, { existing: state.messageRefs, nextIndex: 1 }).map;
  return state;
}

test("text-only content array splits but keeps session entry identity", () => {
  const text = "before\n[tc-reference]\nDATA\n[/tc-reference]\nafter";
  const messages = entriesToCoreMessages([
    msgEntry("u1", userMsg(text, [{ type: "text", text }])),
  ]);
  assert.equal(messages.length, 3);
  assert.equal(messages[1]!.referenceSegment, true);
  assert.equal(baseSessionEntryId(messages[1]!.id), "u1");
  assert.equal(baseSessionEntryId("u1:tc-ref-2"), "u1");
  assert.equal(baseSessionEntryId("u1#toolc"), "u1");
});

test("unclosed, nested, quoted, fenced-code and non-text content stay conservative", () => {
  const cases: { text: string; blocks?: unknown[] }[] = [
    { text: "before\n[tc-reference]\nnever closed" },
    { text: "[tc-reference]\nouter\n[tc-reference]\ninner\n[/tc-reference]\n[/tc-reference]" },
    { text: "> [tc-reference]\n> data\n> [/tc-reference]" },
    { text: "```text\n[tc-reference]\ndata\n[/tc-reference]\n```" },
    { text: "[tc-reference]\ndata\n[/tc-reference]", blocks: [{ type: "text", text: "[tc-reference]\ndata\n[/tc-reference]" }, { type: "image", data: "x", mimeType: "image/png" }] },
  ];
  for (const c of cases) {
    const messages = entriesToCoreMessages([msgEntry("u1", userMsg(c.text, c.blocks))]);
    assert.equal(messages.length, 1, c.text);
    assert.ok(!messages.some((m) => m.referenceSegment), c.text);
  }
});

test("budget keeps newest complete suffix, stops at first non-fitting segment, excludes latest and independent", () => {
  // Five recent human groups; newest is current (excluded from budget), then
  // r4 (fits), r3 (fits), r2 (does not fit), r1 (small but older -> stops).
  const entries: SessionEntry[] = [];
  let parent: string | null = null;
  const push = (id: string, message: object) => {
    entries.push(msgEntry(id, message, parent));
    parent = id;
  };
  push("oldA", assistantMsg(pad("old assistant", 100)));
  push("u1", userMsg(`r1 before\n[tc-reference]\n${pad("R1", 3000)}\n[/tc-reference]\nr1 after`));
  push("u2", userMsg(`r2 before\n[tc-reference]\n${pad("R2", 9000)}\n[/tc-reference]\nr2 after`));
  push("a1", assistantMsg("mid"));
  push("u3", userMsg(`r3 before\n[tc-reference]\n${pad("R3", 9000)}\n[/tc-reference]\nr3 after`));
  push("u4", userMsg(`r4 before\n[tc-reference]\n${pad("R4", 4000)}\n[/tc-reference]\nr4 after`));
  push("u5", userMsg(`now before\n[tc-reference]\n${pad("R5", 50000)}\n[/tc-reference]\nnow after`));
  const { messages, state, config } = project(entries);
  const protectedRefs = computeProtectedRefs(messages, state, config, (t) => Math.ceil(t.length / 4));
  const ref = (id: string) => refOf(state, id);

  // Latest reference segment stays whole and does not consume budget.
  const latestRef = messages.find((m) => m.originMessageId === "u5" && m.referenceSegment)!;
  assert.ok(protectedRefs.has(ref(latestRef.id)));
  // Newest eligible r4 (4000) and r3 (9000) fit: 13000 used, r2 (9000) exceeds 7000 -> stop.
  const r4Ref = messages.find((m) => m.originMessageId === "u4" && m.referenceSegment)!;
  const r3Ref = messages.find((m) => m.originMessageId === "u3" && m.referenceSegment)!;
  const r2Ref = messages.find((m) => m.originMessageId === "u2" && m.referenceSegment)!;
  const r1Ref = messages.find((m) => m.originMessageId === "u1" && m.referenceSegment)!;
  assert.ok(protectedRefs.has(ref(r4Ref.id)));
  assert.ok(protectedRefs.has(ref(r3Ref.id)));
  assert.ok(!protectedRefs.has(ref(r2Ref.id)), "first non-fitting reference loses protection");
  assert.ok(!protectedRefs.has(ref(r1Ref.id)), "older segments are not skipped in after stopping");
  // Instructions around the unprotected reference still keep the recent-user protection.
  for (const id of ["u1", "u2", "u3", "u4"]) {
    const instrRefs = messages.filter((m) => m.originMessageId === id && !m.referenceSegment);
    for (const m of instrRefs) {
      assert.ok(protectedRefs.has(ref(m.id)), `${id} instruction stays protected`);
    }
  }
});

test("split fragments of one original human message consume one recent slot", () => {
  const entries: SessionEntry[] = [];
  let parent: string | null = null;
  const push = (id: string, message: object) => {
    entries.push(msgEntry(id, message, parent));
    parent = id;
  };
  push("u0", userMsg("oldest marked\n[tc-reference]\nOLD-DATA\n[/tc-reference]\noldest instruction"));
  for (let i = 1; i <= 4; i++) push(`u${i}`, userMsg(`short instruction ${i}`));
  const { messages, state, config } = project(entries);
  const protectedRefs = computeProtectedRefs(messages, state, config);
  // u0 is the oldest of the five recent human messages; its instruction
  // fragments must stay protected even though it has three CoreMessages.
  const u0Instructions = messages.filter((m) => m.originMessageId === "u0" && !m.referenceSegment);
  assert.equal(u0Instructions.length, 2);
  for (const m of u0Instructions) assert.ok(protectedRefs.has(refOf(state, m.id)));
  assert.ok(protectedRefs.has(refOf(state, messages.find((m) => m.referenceSegment && m.originMessageId === "u0")!.id)));
});

test("over-budget reference folds through recommendation/manual path while instructions stay", () => {
  const entries: SessionEntry[] = [];
  let parent: string | null = null;
  const push = (id: string, message: object) => {
    entries.push(msgEntry(id, message, parent));
    parent = id;
  };
  push("a0", assistantMsg(pad("old", 300)));
  push("u1", userMsg(`oldest instruction\n[tc-reference]\n${pad("U1", 11000)}\n[/tc-reference]\noldest tail`));
  push("u2", userMsg(`older instruction\n[tc-reference]\n${pad("U2", 11000)}\n[/tc-reference]\nolder tail`));
  push("u3", userMsg(`newer instruction\n[tc-reference]\n${pad("U3", 1000)}\n[/tc-reference]\nnewer tail`));
  push("u4", userMsg("last instruction"));
  const { messages, state, config } = project(entries, 0);
  const protectedRefs = computeProtectedRefs(messages, state, config);
  const ranges = buildCompressibleRanges(messages, state, config, protectedRefs).compressible;
  const excludedRef = messages.find((m) => m.originMessageId === "u1" && m.referenceSegment)!;
  const range = ranges.find((r) => r.startRef === refOf(state, excludedRef.id) && r.endRef === refOf(state, excludedRef.id));
  assert.ok(range, `expected singleton range for unprotected reference; got ${JSON.stringify(ranges)}`);

  const core = createCore();
  const applied = core.applyCompression({
    messages,
    state,
    config,
    ranges: [{ startRef: range.startRef, endRef: range.endRef, summary: SUMMARY }],
  });
  assert.equal(applied.result.blocksCreated, 1, applied.result.errors.join("; "));
  const block = applied.state.blocks.find((b) => b.active)!;
  assert.deepEqual(block.effectiveMessageIds, [excludedRef.id]);

  // Outbound still reconstructs one user message with before/after instructions.
  const out = coreOutToAgentMessages(
    messages.map((m) => ({
      ...m,
      text: applied.state.blocks.some((b) => b.effectiveMessageIds.includes(m.id)) ? "" : m.text,
    })).filter((m) => m.text !== "" || m.role === "assistant" || m.provenance !== "user"),
    new Map([
      ["u1", { role: "user", content: "oldest instruction\n[tc-reference]\n" + pad("U1", 11000) + "\n[/tc-reference]\noldest tail" } as AgentMessage],
    ]),
  );
  const userMsgOut = out.find((m) => (m as any).role === "user") as any;
  assert.ok(userMsgOut.content.includes("oldest instruction"));
  assert.ok(userMsgOut.content.includes("oldest tail"));
  assert.ok(!userMsgOut.content.includes("U1"));
});

test("independently protected reference does not consume budget (latest message stays whole)", () => {
  const entries: SessionEntry[] = [];
  let parent: string | null = null;
  const push = (id: string, message: object) => {
    entries.push(msgEntry(id, message, parent));
    parent = id;
  };
  push("a0", assistantMsg("warm"));
  push("u1", userMsg(`before1\n[tc-reference]\n${pad("U1", 9000)}\n[/tc-reference]\nafter1`));
  push("u2", userMsg(`before2\n[tc-reference]\n${pad("U2", 9000)}\n[/tc-reference]\nafter2`));
  const { messages, state, config } = project(entries);
  const protectedRefs = computeProtectedRefs(messages, state, config);
  // 9000 + 9000 = 18000 <= 20000 even without latest; u2's ref is protected.
  const u2Ref = messages.find((m) => m.originMessageId === "u2" && m.referenceSegment)!;
  const u1Ref = messages.find((m) => m.originMessageId === "u1" && m.referenceSegment)!;
  assert.ok(protectedRefs.has(refOf(state, u2Ref.id)), "latest reference stays whole");
  // u1 is inside the recent-5 rule but also in the last-5 soft window
  // (preserveRecentMessages default 5), so independent protection wins and it
  // stays protected too.
  assert.ok(protectedRefs.has(refOf(state, u1Ref.id)));
});

test("protectLatestUserMessage protects every fragment of the latest original input", () => {
  const text = "latest before\n[tc-reference]\n" + pad("NOW", 1000) + "\n[/tc-reference]\nlatest after";
  const messages = entriesToCoreMessages([msgEntry("u1", userMsg(text))]);
  const state = createInitialStateWith(messages);
  const tagged = messages.map((m) => ({
    ...m,
    text: `<acp type="m" id="${refOf(state, m.id)}" tokens="1">${refOf(state, m.id)}</acp>\n${m.text}`,
  }));
  const clipped = tagged.map((m, i) => (i === 1 ? { ...m, text: `<acp type="m" id="${refOf(state, m.id)}" tokens="1">${refOf(state, m.id)}</acp>\n[truncated for context space]` } : m));
  const config = defaultConfig(100000);
  const guard = protectLatestUserMessage(messages, clipped, config, 1000);
  for (let i = 0; i < messages.length; i++) {
    assert.equal(guard.messages[i]!.text!.replace(/^<acp[^>]*>[^<]*<\/acp>\n/, ""), messages[i]!.text);
  }
});
