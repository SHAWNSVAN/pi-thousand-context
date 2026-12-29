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
//# sourceMappingURL=turn-integrity.d.ts.map