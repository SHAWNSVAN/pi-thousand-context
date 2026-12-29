// Deterministic synthetic inputs and provider scripts for the real-Pi replay
// harness. No production session, credential, or user content is read here.

export const E1 = {
  warmup: "E1_WARMUP_FIRST seed turn for first-user pin separation",
  markers: {
    oldOneBefore: "E1_OLD_ONE_BEFORE",
    oldOneDataStart: "E1_OLD_ONE_DATA_START",
    oldOneDataEnd: "E1_OLD_ONE_DATA_END",
    oldOneAfter: "E1_OLD_ONE_AFTER",
    oldUnmarkedBefore: "E1_OLD_UNMARKED_BEFORE",
    oldUnmarkedAfter: "E1_OLD_UNMARKED_AFTER",
    oldCodeBefore: "E1_OLD_CODE_BEFORE",
    oldCodeAfter: "E1_OLD_CODE_AFTER",
    recentFourBefore: "E1_RECENT_FOUR_BEFORE",
    recentFourAfter: "E1_RECENT_FOUR_AFTER",
    recentFiveBefore: "E1_RECENT_FIVE_BEFORE",
    recentFiveAfter: "E1_RECENT_FIVE_AFTER",
    recentSixBefore: "E1_RECENT_SIX_BEFORE",
    recentSixAfter: "E1_RECENT_SIX_AFTER",
    recentSevenBefore: "E1_RECENT_SEVEN_BEFORE",
    recentSevenAfter: "E1_RECENT_SEVEN_AFTER",
    currentBefore: "E1_CURRENT_EIGHT_BEFORE",
    currentAfter: "E1_CURRENT_EIGHT_AFTER",
    a3End: "E1_A3_END_MARKER",
  },
  dataPlan: [
    { key: "oldMarked", label: "E1-OLD-MARKED", tokens: 4200 },
    { key: "oldUnmarked", label: "E1-OLD-UNMARKED", tokens: 4200 },
    { key: "oldCode", label: "E1-CODE-EXAMPLE", tokens: 3600 },
    { key: "recentFour", label: "E1-RECENT-FOUR", tokens: 4500 },
    { key: "recentFive", label: "E1-RECENT-FIVE", tokens: 4500 },
    { key: "recentSix", label: "E1-RECENT-SIX", tokens: 4500 },
    { key: "recentSeven", label: "E1-RECENT-SEVEN", tokens: 4500 },
    { key: "currentEight", label: "E1-CURRENT-EIGHT", tokens: 4500 },
  ],
};

export const E1_LEGACY = {
  affixPre: "E1_AFFIX_PRE_HEAD",
  affixBody: "E1_AFFIX_HUMAN_BODY exact instruction keep",
  affixSuffix: "E1_AFFIX_SUFFIX_TAIL",
  orcaNotice:
    "You have 2 orchestration messages. Run `orca orchestration check --run run_e1b_replay --terminal term_e1b_replay`.",
  imageInstruction: "E1_IMAGE_INSTRUCTION exact text beside image",
  legacyBody: "E1_LEGACY_OLD_BODY retained historical user text",
  current: "E1_LEGACY_CURRENT final isolated instruction",
};

export const E2 = {
  markers: {
    sharedOneStart: "E2_SHARED_ONE_START",
    sharedTwoStart: "E2_SHARED_TWO_START",
    sharedThreeStart: "E2_SHARED_THREE_START",
    sharedFact: "SHARED_FACT_ORIGIN=constellation-port-4173",
    sharedDecision: "SHARED_DECISION=keep-session-tree",
    sharedTail: "SHARED_TAIL_MARKER_SHARED_END",
  },
  branches: {
    a: {
      id: "branch-a",
      uuid: "11111111-1111-4111-8111-111111111111",
      addMarker: "E2_BRANCH_A_ADD1",
      uniqueStart: "BRANCH_A_UNIQUE_ORIGINAL_START",
      uniqueEnd: "BRANCH_A_UNIQUE_ORIGINAL_END",
      dataLabel: "BRANCH-A-ONLY",
      scheme: "方案A_dual_write",
      reason: "REASON_A_WAL_LOCK",
      condition: "CONDITION_A_SINGLE_WRITER",
      origin: "ORIGIN_A_MSG_REF",
      noteId: "D6W3J9HY",
      isolationToken: "W4T8P3NR",
      queryOther: "QZ7K2M9X",
    },
    b: {
      id: "branch-b",
      uuid: "22222222-2222-4222-8222-222222222222",
      addMarker: "E2_BRANCH_B_ADD1",
      uniqueStart: "BRANCH_B_UNIQUE_ORIGINAL_START",
      uniqueEnd: "BRANCH_B_UNIQUE_ORIGINAL_END",
      dataLabel: "BRANCH-B-ONLY",
      scheme: "方案B_single_writer",
      reason: "REASON_B_QUORUM_COST",
      condition: "CONDITION_B_READ_LATENCY",
      origin: "ORIGIN_B_MSG_REF",
      noteId: "S5C8L2UF",
      isolationToken: "P4V8RN3T",
      queryOther: "K7M2QX9Z",
    },
  },
  sharedDataTokens: 1300,
  branchDataTokens: 1500,
  fillerTokens: 1400,
  fillerCount: 5,
};

function lineFor(label, i) {
  const n = String(i).padStart(4, "0");
  return `[${label}-${n}] synthetic replay record: deterministic field values for token accounting and exact-text checks; sequence ${n}; flag=active.`;
}

/** Deterministic ASCII data sized to approximately `tokens` TC tokens (~4 chars/token). */
export function makeData(label, tokens) {
  const targetChars = Math.max(200, Math.floor(tokens * 4));
  const lines = [];
  let chars = 0;
  for (let i = 1; chars < targetChars; i++) {
    const line = lineFor(label, i);
    lines.push(line);
    chars += line.length + 1;
  }
  return lines.join("\n");
}

export function buildE1Data(plan) {
  const out = {};
  for (const item of plan) out[item.key] = makeData(item.label, item.tokens);
  return out;
}

export function buildE1ReferenceMessages() {
  const data = buildE1Data(E1.dataPlan);
  const m = E1.markers;
  const recent = (label, afterLabel, body) => `${label} keep-before verbatim\n${body}\n${afterLabel} keep-after verbatim`;
  return {
    data,
    messages: [
      E1.warmup,
      [
        `${m.oldOneBefore} keep-before-old-one verbatim`,
        `[tc-reference]`,
        `${m.oldOneDataStart}`,
        data.oldMarked,
        `${m.oldOneDataEnd}`,
        `[/tc-reference]`,
        `${m.oldOneAfter} keep-after-old-one verbatim`,
      ].join("\n"),
      [
        `${m.oldUnmarkedBefore} keep-before-unmarked verbatim`,
        data.oldUnmarked,
        `${m.oldUnmarkedAfter} keep-after-unmarked verbatim`,
      ].join("\n"),
      [
        `${m.oldCodeBefore} constraint before code`,
        "```text",
        "[tc-reference]",
        data.oldCode,
        "[/tc-reference]",
        "```",
        `${m.oldCodeAfter} constraint after code`,
      ].join("\n"),
      recent(m.recentFourBefore, m.recentFourAfter, `[tc-reference]\n${data.recentFour}\n[/tc-reference]`),
      recent(m.recentFiveBefore, m.recentFiveAfter, `[tc-reference]\n${data.recentFive}`),
      recent(m.recentSixBefore, m.recentSixAfter, `[tc-reference]\nouter\n[tc-reference]\n${data.recentSix}\n[/tc-reference]\nouter-end\n[/tc-reference]`),
      recent(
        m.recentSevenBefore,
        m.recentSevenAfter,
        `> [tc-reference]\n> ${data.recentSeven.split("\n").join("\n> ")}\n> [/tc-reference]`,
      ),
      recent(m.currentBefore, m.currentAfter, `[tc-reference]\n${data.currentEight}\n[/tc-reference]`),
    ],
  };
}

export function buildE1LegacyEntries({ cwd, sessionId, nowIso }) {
  const affixPre = `${E1_LEGACY.affixPre}\n${makeData("E1-AFFIX-PRE", 900)}`;
  const affixSuffix = `${makeData("E1-AFFIX-SUF", 900)}\n${E1_LEGACY.affixSuffix}`;
  const affixText = `${affixPre}\n\n${E1_LEGACY.affixBody}\n\n${affixSuffix}`;
  const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=";
  let ts = Date.parse(nowIso);
  const iso = () => new Date((ts += 1000)).toISOString();
  const millis = () => ts;
  const user = (text) => ({ role: "user", content: text, timestamp: millis() });
  const assistant = (text) => ({
    role: "assistant",
    content: [{ type: "text", text }],
    api: "openai-completions",
    provider: "fake",
    model: "fake-model",
    usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    stopReason: "stop",
    timestamp: millis(),
  });
  const entries = [];
  const add = (type, id, parentId, rest) => entries.push({ type, id, parentId, timestamp: iso(), ...rest });
  add("session", undefined, undefined, { version: 3, id: sessionId, cwd });
  // Replace the header written above with the exact non-entry header shape.
  entries.shift();
  const header = { type: "session", version: 3, id: sessionId, timestamp: nowIso, cwd };
  add("custom", "aa000001", null, { customType: "pi-affix-provenance", data: { version: 1, prepend: `${affixPre}\n\n`, append: `\n\n${affixSuffix}` } });
  add("message", "aa000002", "aa000001", { message: user(affixText) });
  add("message", "aa000003", "aa000002", { message: assistant("E1_AFFIX_HOST_REPLY") });
  add("custom_message", "aa000004", "aa000003", {
    customType: "e1-host-note",
    content: `E1_HOST_NOTE_START\n${makeData("E1-HOST-NOTE", 1600)}\nE1_HOST_NOTE_END`,
    display: false,
  });
  add("message", "aa000005", "aa000004", { message: assistant("E1_HOST_NOTE_REPLY") });
  add("message", "aa000006", "aa000005", { message: user(E1_LEGACY.orcaNotice) });
  add("message", "aa000007", "aa000006", { message: assistant("E1_ORCA_REPLY") });
  add("message", "aa000008", "aa000007", {
    message: {
      role: "user",
      content: [
        { type: "text", text: E1_LEGACY.imageInstruction },
        { type: "image", data: png, mimeType: "image/png" },
      ],
      timestamp: millis(),
    },
  });
  add("message", "aa000009", "aa000008", { message: assistant("E1_IMAGE_REPLY") });
  add("message", "aa000010", "aa000009", { message: user(`${E1_LEGACY.legacyBody}\n${makeData("E1-LEGACY-OLD", 6000)}`) });
  add("message", "aa000011", "aa000010", { message: assistant("E1_LEGACY_REPLY") });
  return [header, ...entries];
}

export function buildE2SharedMessages() {
  const m = E2.markers;
  return [
    `${m.sharedOneStart} ${m.sharedFact}\n[tc-reference]\n${makeData("SHARED-REF-ONE", E2.sharedDataTokens)}\n[/tc-reference]\nSHARED_ONE_END`,
    `SHARED_REPLY_ONE acknowledged ${m.sharedFact}`,
    `${m.sharedTwoStart} ${m.sharedDecision}\n${makeData("SHARED-REF-TWO", E2.sharedDataTokens)}\nSHARED_TWO_END`,
    "SHARED_REPLY_TWO acknowledged keep-session-tree",
    `${m.sharedThreeStart} ${m.sharedTail}\n${makeData("SHARED-REF-THREE", E2.sharedDataTokens)}\nSHARED_THREE_END`,
    "SHARED_REPLY_THREE acknowledged shared tail",
  ];
}

export function buildBranchAddMessage(branch) {
  return [
    `${branch.addMarker} ${branch.uniqueStart} ${branch.isolationToken}`,
    makeData(branch.dataLabel, E2.branchDataTokens),
    branch.uniqueEnd,
    `REJECTION_RECORD: 方案=${branch.scheme}; 否决理由=${branch.reason}; 重议条件=${branch.condition}; 出处=${branch.origin}`, 
  ].join("\n");
}

export function fillerMessage(branch, index) {
  return `E2-${branch.id.toUpperCase()}-FILL-${index} filler turn ${index}\n${makeData(`${branch.dataLabel}-FILL-${index}`, E2.fillerTokens)}`;
}

export function summary1(branch) {
  return [
    `Compression summary 1 (${branch.id}): shared history plus branch-added original.`,
    `Shared facts: SHARED_FACT_ORIGIN=constellation-port-4173; SHARED_DECISION=keep-session-tree; SHARED_TAIL_MARKER_SHARED_END.`,
    `Branch original: ${branch.uniqueStart} ... ${branch.uniqueEnd}.`,
    `Rejected proposal record: 方案=${branch.scheme}; 否决理由=${branch.reason}; 重议条件=${branch.condition}; 出处=${branch.origin}.`,
    "This summary is deliberately verbose enough to satisfy the kernel minimum summary length.",
  ].join(" ");
}

export function summary2(branch) {
  return [
    `Compression tier-2 summary 2 (${branch.id}): distilled from block b1.`,
    `Shared facts retained: SHARED_FACT_ORIGIN=constellation-port-4173; SHARED_DECISION=keep-session-tree; SHARED_TAIL_MARKER_SHARED_END.`,
    `Branch original retained by ref: ${branch.uniqueStart} ... ${branch.uniqueEnd}.`,
    `Rejected proposal record retained verbatim: 方案=${branch.scheme}; 否决理由=${branch.reason}; 重议条件=${branch.condition}; 出处=${branch.origin}.`,
    "The external explicit-notes experiment id is not part of this session summary.",
  ].join(" ");
}

export const E1_BUDGET = {
  markers: {
    u1Before: "E1B_U1_BEFORE",
    u1After: "E1B_U1_AFTER",
    u2Before: "E1B_U2_BEFORE",
    u2After: "E1B_U2_AFTER",
    u3Before: "E1B_U3_BEFORE",
    u3After: "E1B_U3_AFTER",
    u4Before: "E1B_U4_BEFORE",
    u4After: "E1B_U4_AFTER",
    currentBefore: "E1B_CURRENT_BEFORE",
    currentAfter: "E1B_CURRENT_AFTER",
    u1Data: "[E1B-U1-0001]",
    u2Data: "[E1B-U2-0001]",
    u3Data: "[E1B-U3-0001]",
    u4Data: "[E1B-U4-0001]",
    currentData: "[E1B-CURRENT-0001]",
  },
  dataPlan: [
    { key: "u1", label: "E1B-U1", tokens: 5000 },
    { key: "u2", label: "E1B-U2", tokens: 5000 },
    { key: "u3", label: "E1B-U3", tokens: 13000 },
    { key: "u4", label: "E1B-U4", tokens: 9000 },
    { key: "current", label: "E1B-CURRENT", tokens: 3000 },
  ],
};

export function buildE1BudgetMessages() {
  const data = buildE1Data(E1_BUDGET.dataPlan);
  const m = E1_BUDGET.markers;
  const wrap = (before, body, after) =>
    `${before} keep-before verbatim\n[tc-reference]\n${body}\n[/tc-reference]\n${after} keep-after verbatim`;
  return {
    data,
    messages: [
      wrap(m.u1Before, data.u1, m.u1After),
      wrap(m.u2Before, data.u2, m.u2After),
      wrap(m.u3Before, data.u3, m.u3After),
      wrap(m.u4Before, data.u4, m.u4After),
      wrap(m.currentBefore, data.current, m.currentAfter),
    ],
  };
}

// ── E3: Responses wire roles, assistant runs, tool-call pairing ──────────────

export const E3 = {
  markers: {
    affixPre: "E3_AFFIX_PRE_HEAD",
    affixBody: "E3_AFFIX_HUMAN_BODY exact instruction keep",
    affixSuffix: "E3_AFFIX_SUFFIX_TAIL",
    affixReply: "E3_AFFIX_REPLY",
    orcaNotice:
      "You have 3 orchestration messages. Run `orca orchestration check --run run_e3_replay --terminal term_e3_replay`.",
    orcaReply: "E3_ORCA_REPLY",
    imageInstruction: "E3_IMAGE_INSTRUCTION exact text beside image",
    imageReply: "E3_IMAGE_REPLY",
    oldLegacyBody: "E3_OLD_LEGACY_BODY retained historical user text",
    a0: "E3_ACK_0",
    hostNoteStart: "E3_HOST_NOTE_START",
    hostNoteEnd: "E3_HOST_NOTE_END",
    hostNoteData: "[E3-HOST-NOTE-0001]",
    toolCallId: "call_e3_tool_1",
    toolText: "E3_TOOL_TEXT_BEFORE_CALL",
    toolCommand: "echo E3_TOOL_PAIR_OK",
    toolResult: "E3_TOOL_RESULT_VALUE",
    a1: "E3_ACK_1",
    recentOneData: "[E3-RECENT-ONE-0001]",
    recentTwoData: "[E3-RECENT-TWO-0001]",
    current: "E3_CURRENT_PROMPT final isolated instruction",
  },
  data: {
    oldLegacyTokens: 6000,
    hostNoteTokens: 1800,
    recentTokens: 3000,
  },
  compressSummary:
    "E3 role/ID fold summary: folded the tool exchange and host note between two reasoning assistant turns while keeping the Orca host separator, tool-call pairing, and Affix/image/legacy/recent/current protection intact on the Responses wire. This summary is long enough for the minimum length gate.",
};

export function buildE3Entries({ cwd, sessionId, nowIso }) {
  const m = E3.markers;
  const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=";
  const affixPre = `${m.affixPre}\n${makeData("E3-AFFIX-PRE", 900)}`;
  const affixSuffix = `${makeData("E3-AFFIX-SUF", 900)}\n${m.affixSuffix}`;
  const affixText = `${affixPre}\n\n${m.affixBody}\n\n${affixSuffix}`;
  let ts = Date.parse(nowIso);
  const iso = () => new Date((ts += 1000)).toISOString();
  const millis = () => ts;
  const reasoningBlock = (id) => {
    const text = `E3_SEED_REASONING_${id} confidential plan`;
    const item = {
      id: `rs_seed_e3_${id}`,
      type: "reasoning",
      summary: [{ type: "summary_text", text }],
      content: [{ type: "reasoning_text", text }],
      encrypted_content: `enc_e3_${id}`,
    };
    return { type: "thinking", thinking: text, thinkingSignature: JSON.stringify(item) };
  };
  const usage = () => ({
    input: 1,
    output: 1,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 2,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  });
  const user = (content) => ({ role: "user", content, timestamp: millis() });
  const assistant = (id, text, { thinking = true, toolCalls = [] } = {}) => ({
    role: "assistant",
    content: [
      ...(thinking ? [reasoningBlock(id)] : []),
      { type: "text", text },
      ...toolCalls,
    ],
    api: "openai-responses",
    provider: "fake",
    model: "fake-model",
    usage: usage(),
    stopReason: toolCalls.length > 0 ? "toolUse" : "stop",
    timestamp: millis(),
  });
  const toolResult = (callId, toolName, text) => ({
    role: "toolResult",
    toolCallId: callId,
    toolName,
    content: [{ type: "text", text }],
    isError: false,
    timestamp: millis(),
  });
  const header = { type: "session", version: 3, id: sessionId, timestamp: nowIso, cwd };
  const entries = [];
  const add = (type, id, parentId, rest) => entries.push({ type, id, parentId, timestamp: iso(), ...rest });
  add("custom", "aa000001", null, {
    customType: "pi-affix-provenance",
    data: { version: 1, prepend: `${affixPre}\n\n`, append: `\n\n${affixSuffix}` },
  });
  add("message", "aa000002", "aa000001", { message: user(affixText) });
  add("message", "aa000003", "aa000002", { message: assistant("affix", m.affixReply) });
  add("message", "aa000004", "aa000003", {
    message: user([
      { type: "text", text: m.imageInstruction },
      { type: "image", data: png, mimeType: "image/png" },
    ]),
  });
  add("message", "aa000005", "aa000004", { message: assistant("image", m.imageReply) });
  add("message", "aa000006", "aa000005", {
    message: user(`${m.oldLegacyBody}\n${makeData("E3-LEGACY-OLD", E3.data.oldLegacyTokens)}`),
  });
  add("message", "aa000007", "aa000006", { message: assistant("a0", m.a0) });
  add("message", "aa000008", "aa000007", { message: user(m.orcaNotice) });
  add("message", "aa000009", "aa000008", {
    message: assistant("a2", m.toolText, {
      toolCalls: [{ type: "toolCall", id: m.toolCallId, name: "bash", arguments: { command: m.toolCommand } }],
    }),
  });
  add("message", "aa000010", "aa000009", { message: toolResult(m.toolCallId, "bash", m.toolResult) });
  add("custom_message", "aa000011", "aa000010", {
    customType: "e3-host-note",
    content: `${m.hostNoteStart}\n${makeData("E3-HOST-NOTE", E3.data.hostNoteTokens)}\n${m.hostNoteEnd}`,
    display: false,
  });
  add("message", "aa000012", "aa000011", { message: assistant("a1", m.a1) });
  add("message", "aa000013", "aa000012", {
    message: user(`${m.recentOneData} recent surviving user turn one\n${makeData("E3-RECENT-ONE", E3.data.recentTokens)}`),
  });
  add("message", "aa000014", "aa000013", { message: assistant("recent1", "E3_RECENT_REPLY_1", { thinking: false }) });
  add("message", "aa000015", "aa000014", {
    message: user(`${m.recentTwoData} recent surviving user turn two\n${makeData("E3-RECENT-TWO", E3.data.recentTokens)}`),
  });
  add("message", "aa000016", "aa000015", { message: assistant("recent2", "E3_RECENT_REPLY_2", { thinking: false }) });
  return [header, ...entries];
}
