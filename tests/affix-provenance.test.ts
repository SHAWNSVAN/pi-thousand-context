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
  AFFIX_FRAGMENT_PRE_SUFFIX,
  AFFIX_FRAGMENT_SUF_SUFFIX,
  AFFIX_PROVENANCE_CUSTOM_TYPE,
  coreOutToAgentMessages,
  entriesToCoreMessages,
  EntryProjectionCache,
  protectLatestUserMessage,
} from "../src/messages.js";
import type { AgentMessage, SessionEntry, SessionMessageEntry } from "@earendil-works/pi-coding-agent";

const SUMMARY = "A detailed summary retaining the original findings and decisions, long enough to pass the summary gate.";
const BODY = "please keep this exact human body";
const PRE = "PRE\n\n";
const SUF = "\n\nSUFFIX";

function msgEntry(
  id: string,
  message: object,
  parentId: string | null = null,
): SessionMessageEntry {
  return {
    type: "message",
    id,
    parentId,
    timestamp: new Date().toISOString(),
    message: message as SessionMessageEntry["message"],
  };
}

function userMsg(text: string, blocks?: unknown[]): object {
  return {
    role: "user",
    content: blocks ?? text,
    timestamp: Date.now(),
  };
}

function assistantMsg(text: string): object {
  return { role: "assistant", content: [{ type: "text", text }], timestamp: Date.now() };
}

function evidenceEntry(
  id: string,
  parentId: string | null,
  data: unknown,
  customType = AFFIX_PROVENANCE_CUSTOM_TYPE,
): SessionEntry {
  return {
    type: "custom",
    id,
    parentId,
    timestamp: new Date().toISOString(),
    customType,
    data,
  } as unknown as SessionEntry;
}

function setup(entries: SessionEntry[]) {
  const messages = entriesToCoreMessages(entries);
  const state = createInitialState();
  state.messageRefs = assignRefs(messages, { existing: state.messageRefs, nextIndex: 1 }).map;
  const config = defaultConfig(100000);
  config.preserveRecentMessages = 0;
  config.preserveRecentTokens = 0;
  config.compress.minCompressRange = 0;
  config.compress.minSummaryLength = 0;
  return { messages, state, config };
}

function originalMap(entries: SessionEntry[]): Map<string, AgentMessage> {
  const map = new Map<string, AgentMessage>();
  for (const entry of entries) {
    if (entry.type !== "message") continue;
    map.set(entry.id, entry.message as unknown as AgentMessage);
  }
  return map;
}

function survivingCores(messages: CoreMessage[], folded: Set<string>): CoreMessage[] {
  return messages.filter((m) => !folded.has(m.id)).map((m) => ({ ...m }));
}

test("Affix evidence splits prepend-only, append-only, and both-ends into host fragments + user body", () => {
  const prepend = entriesToCoreMessages([
    evidenceEntry("ev1", null, { version: 1, prepend: PRE }),
    msgEntry("u1", userMsg(`${PRE}${BODY}`), "ev1"),
  ]);
  assert.deepEqual(prepend.map((c) => [c.id, c.provenance, c.text]), [
    [`u1${AFFIX_FRAGMENT_PRE_SUFFIX}`, "host", PRE],
    ["u1", "user", BODY],
  ]);

  const append = entriesToCoreMessages([
    evidenceEntry("ev1", null, { version: 1, append: SUF }),
    msgEntry("u1", userMsg(`${BODY}${SUF}`), "ev1"),
  ]);
  assert.deepEqual(append.map((c) => [c.id, c.provenance, c.text]), [
    ["u1", "user", BODY],
    [`u1${AFFIX_FRAGMENT_SUF_SUFFIX}`, "host", SUF],
  ]);

  const both = entriesToCoreMessages([
    evidenceEntry("ev1", null, { version: 1, prepend: PRE, append: SUF }),
    msgEntry("u1", userMsg(`${PRE}${BODY}${SUF}`), "ev1"),
  ]);
  assert.deepEqual(both.map((c) => [c.id, c.provenance, c.text]), [
    [`u1${AFFIX_FRAGMENT_PRE_SUFFIX}`, "host", PRE],
    ["u1", "user", BODY],
    [`u1${AFFIX_FRAGMENT_SUF_SUFFIX}`, "host", SUF],
  ]);
  for (const core of [...prepend, ...append, ...both]) {
    assert.ok(!core.id.includes("#"), "fragment ids must not share the kernel # base-id space");
  }
});

test("missing, malformed, unrelated, or mismatched evidence falls back to ordinary user text", () => {
  const literal = `${PRE}${BODY}${SUF}`;
  const noEvidence = entriesToCoreMessages([msgEntry("u1", userMsg(literal))]);
  assert.deepEqual(noEvidence.map((c) => [c.id, c.provenance, c.text]), [["u1", "user", literal]]);

  // Literal prefix/suffix text is not guessed when evidence is absent.
  const literalOnly = entriesToCoreMessages([msgEntry("u2", userMsg("PRE\n\nSUFFIX"))]);
  assert.equal(literalOnly.length, 1);
  assert.equal(literalOnly[0]!.provenance, "user");

  const malformed = [
    { version: 2, prepend: PRE },
    { version: 1 },
    { version: 1, prepend: 123 },
    { version: 1, append: "" },
    { version: 1, prepend: PRE, append: null },
    "not-an-object",
  ];
  for (const [i, data] of malformed.entries()) {
    const cores = entriesToCoreMessages([
      evidenceEntry(`ev${i}`, null, data),
      msgEntry(`u${i}`, userMsg(literal), `ev${i}`),
    ]);
    assert.deepEqual(cores.map((c) => [c.id, c.provenance, c.text]), [[`u${i}`, "user", literal]], JSON.stringify(data));
  }

  // Evidence on a sibling/branch not on the message's parent chain is ignored.
  const unrelated = entriesToCoreMessages([
    evidenceEntry("ev1", null, { version: 1, prepend: PRE }),
    msgEntry("other", userMsg("other"), null),
    msgEntry("u1", userMsg(literal), "other"),
  ]);
  const u1 = unrelated.filter((c) => c.id === "u1" || c.id.startsWith("u1#"));
  assert.deepEqual(u1.map((c) => [c.id, c.provenance, c.text]), [["u1", "user", literal]]);

  // Evidence whose recorded fragments do not match the actual message boundaries is ignored.
  const mismatch = entriesToCoreMessages([
    evidenceEntry("ev1", null, { version: 1, prepend: PRE, append: SUF }),
    msgEntry("u1", userMsg(`${BODY}${SUF}`, undefined), "ev1"),
  ]);
  assert.deepEqual(mismatch.map((c) => [c.provenance, c.text]), [["user", `${BODY}${SUF}`]]);
});

test("recorded ownership survives config replacement and fresh reopen without mutating stored entries", () => {
  const entries: SessionEntry[] = [
    evidenceEntry("ev1", null, { version: 1, prepend: "OLD-PRE\n\n", append: "\n\nOLD-SUF" }),
    msgEntry("u1", userMsg(`OLD-PRE\n\n${BODY}\n\nOLD-SUF`), "ev1"),
  ];
  const snapshot = JSON.parse(JSON.stringify(entries));
  const firstCores = entriesToCoreMessages(entries);
  // A fresh process reopening the same persisted entries sees the old ownership.
  const reopened = new EntryProjectionCache();
  assert.deepEqual(reopened.project(entries, {}), firstCores);
  assert.deepEqual(entries, snapshot);
  assert.equal(firstCores[1]!.text, BODY);
});

test("full and incremental projection agree with evidence entries arriving separately or together", () => {
  const entries: SessionEntry[] = [
    msgEntry("u0", userMsg("ordinary")),
    evidenceEntry("ev1", "u0", { version: 1, prepend: PRE, append: SUF }),
    msgEntry("u1", userMsg(`${PRE}${BODY}${SUF}`), "ev1"),
    msgEntry("a1", assistantMsg("answer"), "u1"),
  ];
  const cache = new EntryProjectionCache();
  // Evidence and message in the same incremental batch.
  const fullAt2 = entriesToCoreMessages(entries.slice(0, 3));
  const step2 = cache.project(entries.slice(0, 3), {});
  assert.deepEqual(step2, fullAt2);
  const fullAt4 = entriesToCoreMessages(entries);
  const step4 = cache.project(entries, {});
  assert.deepEqual(step4, fullAt4);

  // Evidence in one batch, message in the next.
  const stepwise = new EntryProjectionCache();
  const first = stepwise.project(entries.slice(0, 2), {});
  assert.deepEqual(first, entriesToCoreMessages(entries.slice(0, 2)));
  const second = stepwise.project(entries.slice(0, 3), {});
  assert.deepEqual(second, entriesToCoreMessages(entries.slice(0, 3)));
  const third = stepwise.project(entries, {});
  assert.deepEqual(third, entriesToCoreMessages(entries));
});

test("Orca receipt notices remain host provenance even when wrapped fragments are recorded", () => {
  const notice =
    "You have 1 orchestration message. Run `orca orchestration check --run run_fixed000001 --terminal term_fixed-0001`.";
  const cores = entriesToCoreMessages([
    evidenceEntry("ev1", null, { version: 1, prepend: PRE, append: SUF }),
    msgEntry("n1", userMsg(`${PRE}${notice}${SUF}`), "ev1"),
  ]);
  assert.deepEqual(cores.map((c) => [c.id, c.provenance, c.text]), [
    [`n1${AFFIX_FRAGMENT_PRE_SUFFIX}`, "host", PRE],
    ["n1", "host", notice],
    [`n1${AFFIX_FRAGMENT_SUF_SUFFIX}`, "host", SUF],
  ]);
});

test("protection/recommendation permits folding host fragments but never the human body", () => {
  const entries: SessionEntry[] = [
    msgEntry("a1", assistantMsg("background ".repeat(200))),
    evidenceEntry("ev1", "a1", { version: 1, prepend: PRE, append: SUF }),
    msgEntry("u1", userMsg(`${PRE}${BODY}${SUF}`), "ev1"),
    msgEntry("a2", assistantMsg("follow up ".repeat(200)), "u1"),
  ];
  const { messages, state, config } = setup(entries);
  const bodyRef = state.messageRefs.byRaw["u1"]!;
  const preRef = state.messageRefs.byRaw[`u1${AFFIX_FRAGMENT_PRE_SUFFIX}`]!;
  const sufRef = state.messageRefs.byRaw[`u1${AFFIX_FRAGMENT_SUF_SUFFIX}`]!;
  assert.ok(bodyRef && preRef && sufRef);

  const protectedRefs = computeProtectedRefs(messages, state, config);
  assert.ok(protectedRefs.has(bodyRef), "human body protected by Rule 0");
  assert.ok(!protectedRefs.has(preRef) && !protectedRefs.has(sufRef), "host fragments foldable");

  const recommended = buildCompressibleRanges(messages, state, config, protectedRefs).compressible;
  for (const range of recommended) {
    assert.ok(!(range.startRef <= bodyRef && range.endRef >= bodyRef), `range ${range.startRef}..${range.endRef} spans human body`);
  }
  assert.ok(recommended.some((r) => r.startRef <= preRef && r.endRef >= preRef), "prefix fragment recommended");
  assert.ok(recommended.some((r) => r.startRef <= sufRef && r.endRef >= sufRef), "suffix fragment recommended");

  const core = createCore();
  // Fold both fragment ranges (or their larger recommended ranges) while keeping body live.
  const applied = core.applyCompression({
    messages,
    state,
    config,
    ranges: [
      { startRef: "m00001", endRef: preRef, summary: SUMMARY },
      { startRef: sufRef, endRef: "m00005", summary: SUMMARY },
    ],
  });
  assert.equal(applied.result.blocksCreated, 2, applied.result.errors.join("; "));
  const folded = new Set<string>();
  for (const block of applied.state.blocks) {
    if (!block.active) continue;
    for (const id of block.effectiveMessageIds) folded.add(id);
  }
  assert.ok(!folded.has("u1"), "human body core is not folded");
  assert.ok(folded.has(`u1${AFFIX_FRAGMENT_PRE_SUFFIX}`));
  assert.ok(folded.has(`u1${AFFIX_FRAGMENT_SUF_SUFFIX}`));

  const surviving = survivingCores(messages, folded);
  const final = coreOutToAgentMessages(surviving, originalMap(entries));
  const userOut = final.filter((m) => (m as { role?: string }).role === "user");
  assert.equal(userOut.length, 1);
  assert.equal((userOut[0] as { content?: unknown }).content, BODY, "human body preserved verbatim without folded fragments");
});

test("folding one end or both ends yields one structurally valid user message with verbatim body", () => {
  const entries: SessionEntry[] = [
    msgEntry("a1", assistantMsg("before")),
    evidenceEntry("ev1", "a1", { version: 1, prepend: PRE, append: SUF }),
    msgEntry("u1", userMsg(`${PRE}${BODY}${SUF}`), "ev1"),
  ];
  const messages = entriesToCoreMessages(entries);
  const original = originalMap(entries);

  const cases: Array<{ name: string; folded: Set<string>; expected: string }> = [
    { name: "none folded", folded: new Set(), expected: `${PRE}${BODY}${SUF}` },
    { name: "prefix folded", folded: new Set([`u1${AFFIX_FRAGMENT_PRE_SUFFIX}`]), expected: `${BODY}${SUF}` },
    { name: "suffix folded", folded: new Set([`u1${AFFIX_FRAGMENT_SUF_SUFFIX}`]), expected: `${PRE}${BODY}` },
    { name: "both folded", folded: new Set([`u1${AFFIX_FRAGMENT_PRE_SUFFIX}`, `u1${AFFIX_FRAGMENT_SUF_SUFFIX}`]), expected: BODY },
  ];
  for (const c of cases) {
    const final = coreOutToAgentMessages(survivingCores(messages, c.folded), original);
    const users = final.filter((m) => (m as { role?: string }).role === "user");
    assert.equal(users.length, 1, c.name);
    const content = (users[0] as { content?: unknown }).content;
    assert.equal(content, c.expected, c.name);
    assert.ok(typeof content === "string" && !content.includes("acp_summary"), c.name);
  }
});

test("image-bearing Affix inputs keep image blocks and verbatim body in the final user content", () => {
  const image = { type: "image", data: "AAAA", mimeType: "image/png" };
  const originalContent = [
    { type: "text", text: `${PRE}${BODY}${SUF}` },
    image,
  ];
  const entries: SessionEntry[] = [
    evidenceEntry("ev1", null, { version: 1, prepend: PRE, append: SUF }),
    msgEntry("u1", userMsg("", originalContent), "ev1"),
  ];
  const messages = entriesToCoreMessages(entries);
  assert.deepEqual(messages.map((c) => c.provenance), ["host", "user", "host"]);

  const original = originalMap(entries);
  for (const folded of [
    new Set<string>(),
    new Set([`u1${AFFIX_FRAGMENT_PRE_SUFFIX}`, `u1${AFFIX_FRAGMENT_SUF_SUFFIX}`]),
  ]) {
    const final = coreOutToAgentMessages(survivingCores(messages, folded), original);
    const users = final.filter((m) => (m as { role?: string }).role === "user");
    assert.equal(users.length, 1);
    const content = (users[0] as { content?: unknown }).content;
    assert.ok(Array.isArray(content), "array content stays structurally valid");
    assert.ok(content.some((b) => (b as { type?: string; mimeType?: string }).type === "image" && (b as { mimeType?: string }).mimeType === "image/png"));
    const textBlocks = content.filter((b) => (b as { type?: string }).type === "text");
    assert.equal(textBlocks.length, 1);
    const text = (textBlocks[0] as { text?: string }).text ?? "";
    assert.ok(text.includes(BODY), "human body verbatim");
    if (folded.size === 2) {
      assert.ok(!text.includes("PRE") && !text.includes("SUFFIX"), "folded fragments removed");
    }
  }
});

test("latest-user emergency protection targets the human body, not a host suffix fragment", () => {
  const messages: CoreMessage[] = [
    { id: "u1", role: "user", contentType: "text", text: BODY, provenance: "user" },
    { id: `u1${AFFIX_FRAGMENT_SUF_SUFFIX}`, role: "user", contentType: "text", text: SUF, provenance: "host" },
  ];
  const state = createInitialState();
  state.messageRefs = assignRefs(messages, { existing: state.messageRefs, nextIndex: 1 }).map;
  const config = defaultConfig(100000);
  const out: CoreMessage[] = [
    { ...messages[0]!, text: "[truncated for context space]" },
    messages[1]!,
  ];
  const guard = protectLatestUserMessage(messages, out, config, 1);
  assert.equal(guard.restoredId, "u1");
  assert.equal(guard.messages[0]!.text, BODY);
});

test("kernel prune keeps the body and removes folded host fragments without base-id collision", () => {
  const entries: SessionEntry[] = [
    msgEntry("seed", userMsg("opening seed")),
    msgEntry("a1", assistantMsg("background ".repeat(200)), "seed"),
    evidenceEntry("ev1", "a1", { version: 1, prepend: PRE, append: SUF }),
    msgEntry("u1", userMsg(`${PRE}${BODY}${SUF}`), "ev1"),
    msgEntry("a2", assistantMsg("follow up ".repeat(200)), "u1"),
  ];
  const { messages, state, config } = setup(entries);
  const preRef = state.messageRefs.byRaw[`u1${AFFIX_FRAGMENT_PRE_SUFFIX}`]!;
  const sufRef = state.messageRefs.byRaw[`u1${AFFIX_FRAGMENT_SUF_SUFFIX}`]!;
  const core = createCore();
  const applied = core.applyCompression({
    messages,
    state,
    config,
    ranges: [
      { startRef: preRef, endRef: preRef, summary: SUMMARY },
      { startRef: sufRef, endRef: sufRef, summary: SUMMARY },
    ],
  });
  assert.equal(applied.result.blocksCreated, 2, applied.result.errors.join("; "));
  const turn = core.processTurn({ messages, state: applied.state, config, tokenCount: 1000 });
  const ids = turn.messages.map((m) => m.id);
  assert.ok(ids.includes("u1"), "body core survives prune");
  assert.ok(!ids.includes(`u1${AFFIX_FRAGMENT_PRE_SUFFIX}`), "folded prefix removed");
  assert.ok(!ids.includes(`u1${AFFIX_FRAGMENT_SUF_SUFFIX}`), "folded suffix removed");
  const originalUsers = coreOutToAgentMessages(turn.messages, originalMap(entries))
    .filter((m) => (m as { role?: string }).role === "user") as Array<{ content?: unknown }>;
  const bodyOut = originalUsers[1]?.content;
  assert.equal(typeof bodyOut, "string");
  assert.ok(String(bodyOut).includes(BODY), "human body kept verbatim");
  assert.ok(!String(bodyOut).includes("PRE") && !String(bodyOut).includes("SUFFIX"), "fragments removed from final user content");
});
