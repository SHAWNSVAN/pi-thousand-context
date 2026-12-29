import type { CoreMessage } from "./types.js";
/**
 * Atomic turn groups for compression integrity (#684).
 *
 * A turn is a reasoning run, the assistant text/tool-call burst that follows
 * it, and every tool-result paired (by toolCallId) to the burst's calls.
 * Strict-echo thinking providers (DeepSeek: "The `reasoning_content` in the
 * thinking mode must be passed back to the API") reject a rebuilt request
 * whose assistant tool-call turn survives without its reasoning, and every
 * OpenAI-wire provider rejects a result whose call is gone. Turns are
 * therefore atomic for folding: all members fold together, or none do.
 *
 * Grouping is adjacency-based, mirroring {@link adjustBoundariesForReasoningPairs}:
 * a reasoning run pairs with the assistant burst immediately following it.
 * Bursts without a preceding reasoning run still group with their sibling
 * calls and results. Messages belonging to no turn (user messages, system,
 * orphan reasoning, summaries) get no group — they carry no pairing
 * constraint. Groups are disjoint.
 *
 * @returns disjoint member-id arrays; a message appears in at most one group.
 */
export declare function computeTurnGroups(messages: CoreMessage[]): string[][];
/** Which folded ids the rebuild cannot keep folded, and how many turns,
 *  call/result pairs, and assistant-run junctions that covers. */
export interface IntegrityWithdrawals {
    withdrawn: Set<string>;
    splitTurnCount: number;
    splitPairCount: number;
    /** #9122: assistant-run junctions the gate had to separate — pairs of
     *  visible assistant messages from different turns that the fold's
     *  (strippable) anchors would otherwise join into a single assistant run. */
    splitRunCount: number;
}
/** Precomputed per-MESSAGE inputs of {@link computeIntegrityWithdrawals} (#5337
 *  option A): everything that depends only on `messages`, not on `foldedIds`,
 *  is an O(n) pass repeated for every screened unit — hoisting it to one
 *  build-per-turn cuts the dominant term of the O(n²) recommend screening.
 *  Build via {@link buildIntegrityPre}; omit the parameter to compute inline
 *  (single-call paths keep the legacy behavior). */
export interface IntegrityPre {
    reasoningIds: Set<string>;
    callIds: Set<string>;
    /** The tool-call messages themselves (id present) — the fixed-point pair
     *  loop iterates these instead of re-scanning ALL messages per pass. */
    callMessages: CoreMessage[];
    callIdByMessageId: Map<string, string>;
    resultIdByCallId: Map<string, string>;
    groups: string[][];
    /** #9122: per-message assistant-run key. Grouped members share their group
     *  index; an orphan reasoning run (no companion burst) gets a distinct
     *  negative key per contiguous run, so the members of ONE orphan run never
     *  flag each other while different runs do. Every assistant wire item with
     *  an id has a key. */
    turnKeyById: Map<string, number>;
    /** #9398: raw id -> first index in `messages`. The scoped gate locates
     *  every folded id by index instead of re-scanning the history; first
     *  occurrence wins (the kernel contract guarantees ids are unique within a
     *  session, so duplicates cannot arise). */
    idIndex: Map<string, number>;
    /** #9398: grouped message id -> its group index (INV1 candidate lookup). */
    groupByMessageId: Map<string, number>;
    /** #9398: toolCallId -> the tool-result id answering it (first result wins,
     *  mirroring resultIdByCallId). Inverse lookup for INV2 candidates when the
     *  folded id is the result half of a pair. */
    resultToCallId: Map<string, string>;
    /** #9398: toolCallId -> positions in {@link IntegrityPre.callMessages} of
     *  every call message carrying it, ascending. INV2 iterates its candidates
     *  in callMessages order without re-scanning the full call list per pass. */
    callMsgPositionsByCallId: Map<string, number[]>;
}
/** One-pass build of {@link IntegrityPre} for a message array. */
export declare function buildIntegrityPre(messages: CoreMessage[]): IntegrityPre;
/**
 * Fold-integrity gate (#684): given the ids a fold removes from the visible
 * stream, return the ids that must stay visible instead.
 *
 *   - INV1 — a kept assistant tool-call must keep its reasoning run, so a turn
 *     whose reasoning folds while a call of the same turn stays visible is
 *     withdrawn wholesale (all members stay visible).
 *   - INV2 — a tool-call and its tool-result are one exchange: a pair the fold
 *     would split is withdrawn together.
 *   - INV3 — (#9122) when the fold's strippable anchors would leave two
 *     assistant messages from different turns adjacent — merging them into a
 *     single assistant run — one non-assistant separator message is withdrawn
 *     so the two runs stay separated on every wire.
 *
 * The two invariants feed each other. Withdrawing a call for INV2 leaves a turn
 * whose reasoning still folds while its call now stays visible — exactly the
 * INV1 split — and withdrawing a turn for INV1 can strand a result whose call
 * survived outside the turn. One pass in a fixed order misses both, so the gate
 * repeats until nothing changes; a turn or pair is acted on once and reported
 * once.
 *
 * The reverse direction stays allowed (#564): reasoning and text may stay
 * visible while the call and its result fold. INV3 (#9122) is what keeps that
 * promise real on strict wires: the joined stream must never place two
 * assistant turns adjacent without a separator, or the server-side anchor
 * strip merges them into one illegal assistant run.
 *
 * Coverage is not "kept". An id in `invisibleIds` is already hidden by an
 * active block: it neither counts as folding nor as kept-visible. A covered
 * tool-call therefore cannot strand its turn's reasoning — without this, a
 * #564 reverse split (call+result inside an existing block, reasoning+text
 * visible) withdraws the stranded pair wholesale FOREVER: they leave no gap a
 * range can span, so every later fold reclaims only everything else and the
 * residue grows monotonically until nothing left is big enough to fold
 * (billion-context#5531). Omit the parameter for the legacy model where
 * everything not folded reads as visible.
 */
export declare function computeIntegrityWithdrawals(messages: CoreMessage[], foldedIds: ReadonlySet<string>, pre?: IntegrityPre, invisibleIds?: ReadonlySet<string>): IntegrityWithdrawals;
/** #9398: visibility-skip pointers for the scoped run-separation walk.
 *  nextPassable[i] = the smallest index >= i whose message is *passable*
 *  (carries an id, is not a strippable summary anchor, is not covered by
 *  invisibleIds); messages.length when none remains. prevPassable[i]
 *  mirrors it backwards (-1 when none). Built once per (messages,
 *  invisibleIds) pair: the pointers depend only on the message array and
 *  the coverage set, never on the fold's own ids, so one build serves
 *  every candidate unit of a screening pass. */
export interface IntegrityScope {
    nextPassable: Int32Array;
    prevPassable: Int32Array;
}
/** #9398: build the scoped walk's visibility pointers for one
 *  (messages, invisibleIds) pair. O(n), once per screening pass (see
 *  IntegrityScope).
 *
 *  Mutation contract: the pointers snapshot invisibleIds at build time.
 *  A caller that caches the result (ProjectionShared.integrityScopes keys
 *  the cache on the Set identity) MUST treat the coverage Set as immutable
 *  afterwards - mutating it in place would silently stale the cached
 *  pointers. Every current caller passes a stable set per screening pass:
 *  the fresh path reuses one preExistingCoverage object for the whole
 *  pass, the merge paths pass undefined. */
export declare function buildIntegrityScope(messages: CoreMessage[], invisibleIds?: ReadonlySet<string>): IntegrityScope;
/**
 * #9398: the scoped fold-integrity gate. Same judgment, same fixed point and
 * same outputs as {@link computeIntegrityWithdrawals}, but the per-pass work
 * is bounded by the unit's own span instead of the whole message history —
 * the recommendation chain screened every candidate unit with a full
 * O(n) walk per invariant, so total cost was O(units x n x passes) and #9122
 * (a third full scan per pass) quadrupled the constant.
 *
 * Exactness argument (pinned by the differential fuzz in
 * tests/issue9398-scoped-integrity-fuzz.test.ts):
 *
 * - remaining only ever shrinks from foldedIds, so a turn group, call /
 *   result pair or run junction whose every touching id is outside
 *   foldedIds can never fire: INV1 needs a group member in remaining,
 *   INV2 needs a pair half in remaining, and INV3 only acts on junctions
 *   whose gap still holds a remaining id (both the separator candidates
 *   and gapHasFoldOwned require it). Candidate sets derived once from
 *   foldedIds therefore stay valid for every pass — and a pair whose two
 *   halves both start folded but diverge later (one withdrawn by INV1/INV3)
 *   is still covered, because the call half is in foldedIds from the start.
 *
 * - The run walk is windowed to [sL, sR]: sL = the last passable message
 *   before the first folded index, sR = the first passable after the last.
 *   A junction left of sL would have to span sL — sL is permanently visible
 *   (passable, and no index <= hmin-1 is ever folded) — and the full walk
 *   breaks such a junction at sL exactly as this walk starts fresh there.
 *   Junctions right of sR have gaps beyond hmax, holding no folded id. So
 *   the window loses no junction the full walk could act on, and inside it
 *   the walk sees the same visible sequence with the same prev-chain state.
 *
 * - Stale folded ids (absent from messages) and summary anchors are inert
 *   for the full walk; this version keeps them in remaining (so the
 *   needsFullWithdrawal size check and the caller's recheck loops see
 *   identical sets) but never locates them by index. An all-stale fold set
 *   short-circuits to the empty result the full walk also produces.
 */
export declare function computeIntegrityWithdrawalsScoped(messages: CoreMessage[], foldedIds: ReadonlySet<string>, pre?: IntegrityPre, invisibleIds?: ReadonlySet<string>, scope?: IntegrityScope): IntegrityWithdrawals;
//# sourceMappingURL=turn-integrity.d.ts.map