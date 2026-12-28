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
import { entriesToCoreMessages, EntryProjectionCache } from "../src/messages.js";
import type { SessionEntry, SessionMessageEntry } from "@earendil-works/pi-coding-agent";

const SINGLE_NOTICE =
  "You have 1 orchestration message. Run `orca orchestration check --run run_fixed000001 --terminal term_fixed-0001`.";
const MULTI_NOTICE =
  "You have 2 orchestration messages. Run `orca orchestration check --run run_fixed000001 --terminal term_fixed-0001`.";
const SUMMARY =
  "A detailed summary retaining the original findings and decisions, long enough to pass the summary gate.";

function msgEntry(id: string, message: object): SessionMessageEntry {
  return {
    type: "message",
    id,
    parentId: null,
    timestamp: new Date().toISOString(),
    message: message as SessionMessageEntry["message"],
  };
}
function userMsg(text: string): object {
  return { role: "user", content: text, timestamp: Date.now() };
}
function userBlocks(text: string): object {
  return { role: "user", content: [{ type: "text", text }], timestamp: Date.now() };
}
function assistantMsg(text: string): object {
  return { role: "assistant", content: [{ type: "text", text }], timestamp: Date.now() };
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

test("complete Orca receipt notices project as host provenance", () => {
  const cores = entriesToCoreMessages([
    msgEntry("u1", userMsg("ordinary human message")),
    msgEntry("n1", userMsg(SINGLE_NOTICE)),
    msgEntry("n2", userBlocks(MULTI_NOTICE)),
  ]);
  assert.deepEqual(cores.map((c) => [c.id, c.provenance]), [
    ["u1", "user"],
    ["n1", "host"],
    ["n2", "host"],
  ]);
  assert.equal(cores[1]!.text, SINGLE_NOTICE);
  assert.equal(cores[2]!.text, MULTI_NOTICE);
});

test("Orca receipt notices accept every positive plural count", () => {
  const counts = [2, 5, 10, 19, 20, 100];
  const notices = counts.map((n) => `You have ${n} orchestration messages. Run \`orca orchestration check --run run_fixed000001 --terminal term_fixed-0001\`.`);
  const cores = entriesToCoreMessages(notices.map((text, i) => msgEntry(`n${i}`, userMsg(text))));
  assert.deepEqual(cores.map((c) => c.provenance), counts.map(() => "host"));
});

test("lookalike and incomplete Orca text stays user provenance", () => {
  const negatives = [
    "ordinary user text",
    "You have 1 orchestration message. Please read the notice.",
    `> ${SINGLE_NOTICE}`,
    "```\n" + SINGLE_NOTICE + "\n```",
    SINGLE_NOTICE + "\n\nExtra prose from a person.",
    "You have 1 orchestration message.",
    "You have 1 orchestration message. Run `orca orchestration check --run run_fixed000001`.",
    "You have 2 orchestration message. Run `orca orchestration check --run run_fixed000001 --terminal term_fixed-0001`.",
    "You have 10 orchestration message. Run `orca orchestration check --run run_fixed000001 --terminal term_fixed-0001`.",
    "You have 1 orchestration messages. Run `orca orchestration check --run run_fixed000001 --terminal term_fixed-0001`.",
    "You have 01 orchestration message. Run `orca orchestration check --run run_fixed000001 --terminal term_fixed-0001`.",
    "You have 02 orchestration messages. Run `orca orchestration check --run run_fixed000001 --terminal term_fixed-0001`.",
    " " + SINGLE_NOTICE,
  ];
  const entries = negatives.map((text, i) => msgEntry(`u${i}`, userMsg(text)));
  const cores = entriesToCoreMessages(entries);
  assert.equal(cores.length, negatives.length);
  for (let i = 0; i < negatives.length; i++) {
    assert.equal(cores[i]!.provenance, "user", negatives[i]);
    assert.equal(cores[i]!.text, negatives[i]);
  }
});

test("full and incremental projections agree on mixed Orca and human history", () => {
  const cache = new EntryProjectionCache();
  const first: SessionEntry[] = [
    msgEntry("u1", userMsg("first human question")),
    msgEntry("a1", assistantMsg("answer one")),
    msgEntry("n1", userMsg(SINGLE_NOTICE)),
    msgEntry("a2", assistantMsg("answer two")),
  ];
  assert.deepEqual(cache.project(first), entriesToCoreMessages(first));

  const second: SessionEntry[] = [
    msgEntry("n2", userBlocks(MULTI_NOTICE)),
    msgEntry("u2", userMsg("second human question")),
    msgEntry("u3", userMsg(SINGLE_NOTICE + "\n\nnot a notice")),
    msgEntry("a3", assistantMsg("answer three")),
    msgEntry("n3", userMsg(SINGLE_NOTICE)),
  ];
  let entries = [...first];
  for (const entry of second) {
    entries = [...entries, entry];
    const incremental = cache.project(entries);
    const full = entriesToCoreMessages(entries);
    assert.deepEqual(incremental, full);
  }
  const byId = new Map(entriesToCoreMessages(entries).map((c) => [c.id, c]));
  assert.equal(byId.get("u1")!.provenance, "user");
  assert.equal(byId.get("u2")!.provenance, "user");
  assert.equal(byId.get("u3")!.provenance, "user");
  assert.equal(byId.get("n1")!.provenance, "host");
  assert.equal(byId.get("n2")!.provenance, "host");
  assert.equal(byId.get("n3")!.provenance, "host");
});

test("five recent Orca notices do not displace human messages from the recent-five protection", () => {
  const entries: SessionEntry[] = [
    msgEntry("u1", userMsg("older human instruction")),
    ...Array.from({ length: 5 }, (_, i) => msgEntry(`n${i + 1}`, userMsg(i % 2 === 0 ? SINGLE_NOTICE : MULTI_NOTICE))),
    msgEntry("u2", userMsg("latest human instruction")),
  ];
  const { messages, state, config } = setup(entries);
  const protectedRefs = computeProtectedRefs(messages, state, config);
  assert.deepEqual([...protectedRefs].sort(), ["m00001", "m00007"]);
  for (let ref = 2; ref <= 6; ref++) {
    assert.ok(!protectedRefs.has(`m0000${ref}`), `notice m0000${ref} must not be protected`);
  }
});

test("recommendation and manual compression fold notices while protecting human messages", () => {
  const body = (n: number) => `body ${n} `.repeat(1000);
  const entries: SessionEntry[] = [
    msgEntry("a1", assistantMsg(body(1))),
    msgEntry("n1", userMsg(SINGLE_NOTICE)),
    msgEntry("a2", assistantMsg(body(2))),
    msgEntry("u-old", userMsg("older human instruction that must stay verbatim")),
    msgEntry("n2", userBlocks(MULTI_NOTICE)),
    msgEntry("a3", assistantMsg(body(3))),
    msgEntry("u-recent", userMsg("recent human instruction that must stay verbatim")),
    msgEntry("n3", userMsg(SINGLE_NOTICE)),
    msgEntry("a4", assistantMsg(body(4))),
  ];
  const { messages, state, config } = setup(entries);
  const refOf = (id: string) => state.messageRefs.byRaw[id]!;

  const protectedRefs = computeProtectedRefs(messages, state, config);
  assert.ok(protectedRefs.has(refOf("u-old")));
  assert.ok(protectedRefs.has(refOf("u-recent")));
  for (const id of ["n1", "n2", "n3"]) assert.ok(!protectedRefs.has(refOf(id)), id);

  const recommended = buildCompressibleRanges(messages, state, config, protectedRefs).compressible;
  assert.ok(recommended.length > 0, "expected compressible ranges around protected human messages");
  for (const range of recommended) {
    for (const human of ["u-old", "u-recent"]) {
      const humanRef = refOf(human);
      assert.ok(
        !(range.startRef <= humanRef && range.endRef >= humanRef),
        `range ${range.startRef}..${range.endRef} spans protected ${human}`,
      );
    }
  }
  const coversNotice = recommended.some((range) => {
    for (const id of ["n1", "n2", "n3"]) {
      const noticeRef = refOf(id);
      if (range.startRef <= noticeRef && range.endRef >= noticeRef) return true;
    }
    return false;
  });
  assert.ok(coversNotice, "recommended ranges must include Orca notices");

  const core = createCore();

  const folded = core.applyCompression({
    messages,
    state,
    config,
    ranges: recommended.map((range) => ({ startRef: range.startRef, endRef: range.endRef, summary: SUMMARY })),
  });
  assert.equal(folded.result.errors.length, 0, folded.result.errors.join("; "));
  assert.ok(folded.result.blocksCreated > 0, "recommended ranges must fold notices");
  const foldedIds = new Set(folded.state.blocks.filter((b) => b.active).flatMap((b) => b.effectiveMessageIds));
  for (const id of ["n1", "n2", "n3"]) {
    const noticeRef = refOf(id);
    if (recommended.some((range) => range.startRef <= noticeRef && range.endRef >= noticeRef)) {
      assert.ok(foldedIds.has(id), `notice ${id} should be folded by its recommended range`);
    }
  }
  assert.ok(!foldedIds.has("u-old"));
  assert.ok(!foldedIds.has("u-recent"));

  // fresh state has no messageRefs; re-assign for a standalone manual compression
  const manualState = createInitialState();
  manualState.messageRefs = assignRefs(messages, { existing: manualState.messageRefs, nextIndex: 1 }).map;
  const noticeRange = core.applyCompression({
    messages,
    state: manualState,
    config,
    ranges: [{ startRef: refOf("a1"), endRef: refOf("a2"), summary: SUMMARY }],
  });
  assert.equal(noticeRange.result.errors.length, 0, noticeRange.result.errors.join("; "));
  assert.equal(noticeRange.result.blocksCreated, 1);
  assert.ok(noticeRange.state.blocks.some((b) => b.active && b.effectiveMessageIds.includes("n1")));

  const humanState = createInitialState();
  humanState.messageRefs = assignRefs(messages, { existing: humanState.messageRefs, nextIndex: 1 }).map;
  const rejected = core.applyCompression({
    messages,
    state: humanState,
    config,
    ranges: [{ startRef: refOf("a2"), endRef: refOf("n2"), summary: SUMMARY }],
  });
  assert.equal(rejected.result.blocksCreated, 0);
  assert.match(rejected.result.errors.join("\n"), /verbatim user/);
});
