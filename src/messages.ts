import { createHash } from "node:crypto";
import type { SessionEntry, SessionMessageEntry } from "@earendil-works/pi-coding-agent";
import { defaultCountTokens, truncateLargeToolOutputs, type Config, type CoreMessage, type CompressionState } from "acp-kernel";
import { rewriteTagTokens } from "./tag-tokens.js";
import type { TurnBoundaryEntry } from "./turn-boundary.js";

type AgentMessage = SessionMessageEntry["message"];

type AnyMessage = {
  role?: string;
  content?: unknown;
  toolName?: string;
  toolCallId?: string;
  command?: string;
  output?: unknown;
  summary?: string;
};

// Refs are zero-padded to 5 digits below 100,000 and widen naturally above
// (acp-kernel >= 0.0.101, up to m9999999).
const REF_TAG_SOURCE = "(?:\x3cacp\\s[^>]*\x3em\\d{5,7}\x3c/acp\x3e|\\[m\\d{1,7}\\])";
const REF_TAG = new RegExp(`^${REF_TAG_SOURCE}\\s?\\n?`);
const TRAILING_REF_TAG = new RegExp(`\\n*${REF_TAG_SOURCE}\\s*$`);

/** Host-injected status-panel custom messages (written by src/commands.ts) —
 *  UI-only, never projected into LLM context, so never user-like entries. */
export const ACP_STATUS_CUSTOM_TYPE = "acp-status";

/** /acp-export handoff docs (src/export.ts) — UI-only transcript output,
 *  persistent in the session but never projected into LLM context (#255). */
export const ACP_EXPORT_CUSTOM_TYPE = "acp-export";

/** /acp-rule outputs (src/commands.ts) — UI-only transcript output, same
 *  exclusion as acp-status/acp-export (#526): the rules themselves already
 *  reach the model through the feature's own channel, so the human-facing
 *  report must never be re-billed as model context. */
export const ACP_RULE_CUSTOM_TYPE = "acp-rule";

/** Nudge persistence record (issue #326): written via pi.appendEntry as a
 *  type:"custom" entry — never projected into the sent view (see above), so
 *  the compact one-liner stays out of model context while surviving restarts. */
export const ACP_NUDGE_CUSTOM_TYPE = "acp-nudge";
export interface AcpNudgeRecord {
  text: string;
}

/** Pi-affix provenance custom entry (written via pi.appendEntry during the
 *  user message_end, immediately before Pi persists that message). The evidence
 *  sits as the message entry's persisted parent and names only the fragments
 *  Affix actually inserted (including the separating newlines). */
export const AFFIX_PROVENANCE_CUSTOM_TYPE = "pi-affix-provenance";
const AFFIX_PROVENANCE_VERSION = 1;
export const AFFIX_FRAGMENT_PRE_SUFFIX = ":affix-pre";
export const AFFIX_FRAGMENT_SUF_SUFFIX = ":affix-suf";

/** Fragment id suffix for valid [tc-reference] split pieces (data or
 *  instructions). First piece keeps the original entry id. */
export const REFERENCE_FRAGMENT_SUFFIX = ":tc-ref-";

function referenceFragmentIndex(id: string): number | null {
  const at = id.lastIndexOf(REFERENCE_FRAGMENT_SUFFIX);
  if (at <= 0) return null;
  const tail = id.slice(at + REFERENCE_FRAGMENT_SUFFIX.length);
  if (!/^\d+$/.test(tail)) return null;
  return Number(tail);
}

/** Session entry id for a projected fragment id (strips tc-ref suffix and
 *  tool-projection # suffix) so session-tree lookups still find the entry. */
export function baseSessionEntryId(id: string): string {
  let base = id;
  if (referenceFragmentIndex(base) !== null) {
    base = base.slice(0, base.lastIndexOf(REFERENCE_FRAGMENT_SUFFIX));
  }
  const hash = base.indexOf("#");
  return hash > 0 ? base.slice(0, hash) : base;
}

export interface AffixProvenance {
  prepend?: string;
  append?: string;
}

function parseAffixProvenanceEntry(entry: SessionEntry): AffixProvenance | undefined {
  const raw = entry as unknown as { type?: unknown; customType?: unknown; data?: unknown };
  if (raw.type !== "custom" || raw.customType !== AFFIX_PROVENANCE_CUSTOM_TYPE) return undefined;
  const data = raw.data;
  if (!data || typeof data !== "object" || Array.isArray(data)) return undefined;
  const rec = data as Record<string, unknown>;
  if (rec.version !== AFFIX_PROVENANCE_VERSION) return undefined;
  const prepend = rec.prepend;
  const append = rec.append;
  if (prepend !== undefined && (typeof prepend !== "string" || prepend.length === 0)) return undefined;
  if (append !== undefined && (typeof append !== "string" || append.length === 0)) return undefined;
  if (prepend === undefined && append === undefined) return undefined;
  return {
    ...(prepend !== undefined ? { prepend: prepend as string } : {}),
    ...(append !== undefined ? { append: append as string } : {}),
  };
}

function affixEvidenceForEntry(
  entry: SessionEntry,
  byId: Map<string, SessionEntry>,
): AffixProvenance | undefined {
  let cursor = (entry as unknown as { parentId?: string | null }).parentId ?? null;
  let steps = 0;
  while (cursor && steps++ < 64) {
    const parent = byId.get(cursor);
    if (!parent) return undefined;
    const raw = parent as unknown as { type?: string; parentId?: string | null };
    if (raw.type !== "custom") return undefined;
    const evidence = parseAffixProvenanceEntry(parent);
    if (evidence) return evidence;
    cursor = raw.parentId ?? null;
  }
  return undefined;
}

function splitAffixMessage(
  text: string,
  evidence: AffixProvenance,
): { prepend?: string; body: string; append?: string } | undefined {
  const { prepend, append } = evidence;
  if (!prepend && !append) return undefined;
  if (prepend !== undefined && !text.startsWith(prepend)) return undefined;
  if (append !== undefined && !text.endsWith(append)) return undefined;
  const preLen = prepend?.length ?? 0;
  const sufLen = append?.length ?? 0;
  if (text.length <= preLen + sufLen) return undefined;
  const body = text.slice(preLen, text.length - sufLen);
  if (body.length === 0) return undefined;
  return {
    ...(prepend !== undefined ? { prepend } : {}),
    body,
    ...(append !== undefined ? { append } : {}),
  };
}

/** Custom-message types excluded from LLM-context projection (#255, #380):
 *  UI-only panels/docs that persist in the session but must not reach the model. */
const CONTEXT_EXCLUDED_CUSTOM_TYPES = new Set<string>([ACP_STATUS_CUSTOM_TYPE, ACP_EXPORT_CUSTOM_TYPE, ACP_RULE_CUSTOM_TYPE]);

/** True for host-injected custom_message entries that participate in LLM
 *  context: non-empty custom_message except the UI-only types in
 *  CONTEXT_EXCLUDED_CUSTOM_TYPES (acp-status panels, acp-export docs,
 *  acp-rule reports)
 *  (Pi-native projection semantics, session-manager.d.ts). The non-empty gate
 *  uses the exact same extractText check as the projection below, so an entry
 *  either enters context or it doesn't. */
export function isCustomMessageEntry(entry: TurnBoundaryEntry): entry is TurnBoundaryEntry & { type: "custom_message" } {
  if (entry.type !== "custom_message") return false;
  if (entry.customType !== undefined && CONTEXT_EXCLUDED_CUSTOM_TYPES.has(entry.customType)) return false;
  return extractText(entry.content).length > 0;
}

export function entriesToCoreMessages(entries: SessionEntry[]): CoreMessage[] {
  const out: CoreMessage[] = [];
  const byId = new Map<string, SessionEntry>();
  for (const entry of entries) byId.set(entry.id, entry);
  for (const entry of entries) {
    if (entry.type !== "message") {
      // custom_message participates in LLM context per Pi native semantics
      // (session-manager.d.ts) — project it as a user message.
      if (isCustomMessageEntry(entry)) {
        const text = extractText(entry.content);
        if (text.length > 0) {
          out.push({ id: entry.id, role: "user", contentType: "text", text, provenance: "host" });
        }
      }
      continue;
    }
    const cores = projectEntry(entry, byId);
    out.push(...cores);
  }
  return withFacadeResultNames(out);
}

function projectEntry(entry: SessionMessageEntry, byId: Map<string, SessionEntry>): CoreMessage[] {
  const message = entry.message as AnyMessage;
  const evidence = message.role === "user" ? affixEvidenceForEntry(entry, byId) : undefined;
  return projectMessage(entry.message, entry.id, evidence);
}

/** Lean facade tool wrapping decompress/search_context/acp_status/acp_cache. */
const FACADE_TOOL = "acp_context";

/** The kernel keys recency policies (neverPreserveRecentTools, protected tool
 *  lists) on tool names; project acp_context calls under the operation they
 *  wrap so those policies keep working behind the Lean facade. Only the
 *  projection changes — outgoing messages keep the real tool name. */
function policyToolName(name: string, args: unknown): string {
  if (name !== FACADE_TOOL) return name;
  const op = (args as { op?: unknown } | null | undefined)?.op;
  return typeof op === "string" && op.length > 0 && op !== "help" ? op : name;
}

/** Give facade tool results the operation name of their call (see
 *  policyToolName). Returns `cores` itself when nothing changes. */
function withFacadeResultNames(cores: CoreMessage[]): CoreMessage[] {
  let callNames: Map<string, string> | undefined;
  let out = cores;
  for (let i = 0; i < cores.length; i++) {
    const c = cores[i]!;
    if (c.contentType !== "tool-result" || c.toolName !== FACADE_TOOL || !c.toolCallId) continue;
    callNames ??= new Map(
      cores.flatMap((m) => (m.contentType === "tool-call" && m.toolCallId && m.toolName ? [[m.toolCallId, m.toolName] as const] : [])),
    );
    const name = callNames.get(c.toolCallId);
    if (!name || name === FACADE_TOOL) continue;
    if (out === cores) out = cores.slice();
    out[i] = { ...c, toolName: name };
  }
  return out;
}

/** Pi `context_edit` entry (session-manager.d.ts ContextEditEntry, Pi >= 1.x;
 *  declared locally because the pinned dev types predate it). */
interface ContextEditLike {
  type: "context_edit";
  targetId: string;
  replacement: { content: unknown } | null;
}

function isContextEdit(entry: SessionEntry): boolean {
  return (entry as { type: string }).type === "context_edit";
}

/** Apply Pi `context_edit` entries the way Pi's own buildSessionProjection does
 *  (projectContextEntry): `replacement: null` omits the target from model
 *  context, otherwise only its content is replaced (assistant/toolResult string
 *  content becomes one text part). `buildContextEntries()` returns the raw path,
 *  so without this the rebuild re-sends attempts Pi omitted (auto-retry's
 *  _omitRecoveryAttempt) and ignores content replacements. The edit entries
 *  themselves stay in the array (they project to nothing) so callers can see
 *  where an edit happened. Returns `entries` itself when there is no edit. */
export function applyContextEdits(entries: SessionEntry[]): SessionEntry[] {
  let edits: Map<string, ContextEditLike> | undefined;
  for (const entry of entries) {
    if (isContextEdit(entry)) {
      const edit = entry as unknown as ContextEditLike;
      (edits ??= new Map()).set(edit.targetId, edit);
    }
  }
  if (!edits) return entries;
  const out: SessionEntry[] = [];
  for (const entry of entries) {
    const edit = edits.get(entry.id);
    if (!edit) out.push(entry);
    else if (edit.replacement !== null) out.push(replaceEntryContent(entry, edit.replacement.content));
  }
  return out;
}

function replaceEntryContent(entry: SessionEntry, content: unknown): SessionEntry {
  if (entry.type === "message") {
    const role = (entry.message as { role?: string }).role;
    if (role !== "user" && role !== "assistant" && role !== "toolResult" && role !== "custom") return entry;
    const next = (role === "assistant" || role === "toolResult") && typeof content === "string"
      ? [{ type: "text", text: content }]
      : content;
    return { ...entry, message: { ...entry.message, content: next } } as SessionEntry;
  }
  if (entry.type === "custom_message") return { ...entry, content } as SessionEntry;
  return entry;
}

// Conservative cap on how many entries an incremental projection may append in
// one turn: a healthy host appends a handful per turn, and anything larger means
// the structural assumption misfired — fall back to a full projection instead of
// extending a possibly-wrong cache (same posture as live-only-tail's tail cap).
const MAX_INCREMENTAL_ENTRIES = 64;

/** Append-only incremental cache for entriesToCoreMessages (issue #561).
 *
 *  Projection is a pure prefix-stable function: each entry contributes a fixed
 *  slice of CoreMessages, so projecting entries[0..n) then appending the
 *  projection of entries[n..m) equals projecting entries[0..m) — as long as the
 *  first n entries are UNCHANGED. Hosts rebuild the entries array (and the entry
 *  objects) from the append-only session jsonl every turn, so identity caching
 *  is useless; validate structurally instead:
 *    - count only ever GROWS (a drop = host rewind/truncate → full reproject),
 *    - the first and last cached boundary entries still carry the same ids
 *      (canaries against in-place rewrites the count check cannot see),
 *    - at most MAX_INCREMENTAL_ENTRIES new entries per turn,
 *    - no new `context_edit` entry (it rewrites an EARLIER entry's contribution).
 *  Any doubt → full entriesToCoreMessages, identical result, just slower. */
export class EntryProjectionCache {
  private count = 0;
  private firstId: string | null = null;
  private lastId: string | null = null;
  private cores: CoreMessage[] = [];
  private byId = new Map<string, SessionEntry>();

  /** Project `entries`, reusing the previous turn's work when the array is a
   *  structural extension of the last one seen. Returns a defensive copy: the
   *  internal array is shared across turns, and callers hand it to kernel code
   * that must never observe (or mutate) cross-turn state. */
  project(entries: SessionEntry[]): CoreMessage[] {
    if (
      this.count > 0 &&
      entries.length >= this.count &&
      entries.length - this.count <= MAX_INCREMENTAL_ENTRIES &&
      this.firstId !== null &&
      this.lastId !== null &&
      entries[0]?.id === this.firstId &&
      entries[this.count - 1]?.id === this.lastId &&
      !entries.slice(this.count).some(isContextEdit)
    ) {
      for (let i = this.count; i < entries.length; i++) {
        const entry = entries[i]!;
        this.byId.set(entry.id, entry);
        if (entry.type === "message") {
          this.cores.push(...projectEntry(entry, this.byId));
        } else if (isCustomMessageEntry(entry)) {
          const text = extractText(entry.content);
          if (text.length > 0) this.cores.push({ id: entry.id, role: "user", contentType: "text", text, provenance: "host" });
        }
      }
      this.count = entries.length;
      this.lastId = entries[entries.length - 1]!.id;
      return withFacadeResultNames(this.cores.slice());
    }
    this.cores = entriesToCoreMessages(entries);
    this.count = entries.length;
    this.firstId = entries[0]?.id ?? null;
    this.lastId = entries[entries.length - 1]?.id ?? null;
    this.byId = new Map(entries.map((entry) => [entry.id, entry]));
    return this.cores.slice();
  }

  /** Drop the cache (state rebuilt, session switched). */
  reset(): void {
    this.count = 0;
    this.firstId = null;
    this.lastId = null;
    this.cores = [];
    this.byId = new Map();
  }
}

// Orca receipt notices are emitted by the host in this exact shape (singular vs
// plural count, fixed check command). Anything else stays human provenance.
const ORCA_RECEIPT_NOTICE =
  /^You have ([1-9]\d*) orchestration (message|messages)\. Run `orca orchestration check --run [^\s`]+ --terminal [^\s`]+`\.$/;

function isOrcaReceiptNotice(text: string): boolean {
  const match = ORCA_RECEIPT_NOTICE.exec(text);
  return match !== null && match[0] === text && (match[1] === "1") === (match[2] === "message");
}

interface ReferencePiece {
  text: string;
  reference: boolean;
}

/** Split a plain-text human message with valid exclusive-line [tc-reference]
 *  pairs. Unclosed, nested, quoted, fenced-code, or non-text content stays
 *  conservative (returns null, no split). */
function splitReferenceMessage(text: string): ReferencePiece[] | null {
  const lines: { start: number; end: number; content: string }[] = [];
  let start = 0;
  while (start < text.length) {
    const nl = text.indexOf("\n", start);
    const end = nl < 0 ? text.length : nl + 1;
    const raw = text.slice(start, end);
    const content = raw.endsWith("\r\n")
      ? raw.slice(0, -2)
      : raw.endsWith("\n")
        ? raw.slice(0, -1)
        : raw;
    lines.push({ start, end, content });
    start = end;
  }
  const pairs: { open: number; close: number }[] = [];
  let open: number | null = null;
  let fenceChar: string | null = null;
  let fenceLen = 0;
  for (let i = 0; i < lines.length; i++) {
    const content = lines[i]!.content;
    const fence = /^\s*(`{3,}|~{3,})/.exec(content);
    if (fence) {
      const marker = fence[1]!;
      if (fenceChar === null) {
        fenceChar = marker[0]!;
        fenceLen = marker.length;
      } else if (marker[0] === fenceChar && marker.length >= fenceLen) {
        fenceChar = null;
        fenceLen = 0;
      }
      continue;
    }
    if (fenceChar !== null) continue;
    if (content === "[tc-reference]") {
      if (open !== null) return null;
      open = i;
    } else if (content === "[/tc-reference]") {
      if (open === null) return null;
      pairs.push({ open, close: i });
      open = null;
    }
  }
  if (open !== null || pairs.length === 0) return null;
  const pieces: ReferencePiece[] = [];
  let cursor = 0;
  for (const pair of pairs) {
    const openLine = lines[pair.open]!;
    const closeLine = lines[pair.close]!;
    const openEnd = openLine.end;
    const closeStart = closeLine.start;
    const body = text.slice(openEnd, closeStart);
    const sepLen = body.endsWith("\r\n") ? 2 : body.endsWith("\n") ? 1 : 0;
    const refEnd = closeStart - sepLen;
    const refText = text.slice(openEnd, refEnd);
    if (refText.length === 0) return null;
    if (openEnd > cursor) pieces.push({ text: text.slice(cursor, openEnd), reference: false });
    pieces.push({ text: refText, reference: true });
    cursor = refEnd;
  }
  if (cursor < text.length) pieces.push({ text: text.slice(cursor), reference: false });
  return pieces;
}

function projectReferenceFragments(text: string, id: string): CoreMessage[] | null {
  const pieces = splitReferenceMessage(text);
  if (!pieces) return null;
  return pieces.map((piece, index) => ({
    id: index === 0 ? id : `${id}${REFERENCE_FRAGMENT_SUFFIX}${index}`,
    role: "user",
    contentType: "text",
    text: piece.text,
    provenance: "user",
    originMessageId: id,
    ...(piece.reference ? { referenceSegment: true } : {}),
  }));
}

function projectMessage(message: AgentMessage, id: string, affix?: AffixProvenance): CoreMessage[] {
  const msg = message as AnyMessage;
  const role = msg.role;
  if (role === "user") {
    const text = extractText(msg.content);
    if (isOrcaReceiptNotice(text)) return [{ id, role: "user", contentType: "text", text, provenance: "host" }];
    if (affix) {
      const split = splitAffixMessage(text, affix);
      if (split) {
        const out: CoreMessage[] = [];
        if (split.prepend) {
          out.push({ id: `${id}${AFFIX_FRAGMENT_PRE_SUFFIX}`, role: "user", contentType: "text", text: split.prepend, provenance: "host" });
        }
        out.push({ id, role: "user", contentType: "text", text: split.body, provenance: isOrcaReceiptNotice(split.body) ? "host" : "user" });
        if (split.append) {
          out.push({ id: `${id}${AFFIX_FRAGMENT_SUF_SUFFIX}`, role: "user", contentType: "text", text: split.append, provenance: "host" });
        }
        return out;
      }
      return [{ id, role: "user", contentType: "text", text, provenance: "user" }];
    }
    const plain =
      typeof msg.content === "string"
        ? text
        : Array.isArray(msg.content) &&
            msg.content.length === 1 &&
            (msg.content[0] as { type?: string })?.type === "text" &&
            typeof (msg.content[0] as { text?: unknown }).text === "string"
          ? (msg.content[0] as { text: string }).text
          : null;
    if (plain !== null) {
      const fragments = projectReferenceFragments(plain, id);
      if (fragments) return fragments;
    }
    return [{ id, role: "user", contentType: "text", text, provenance: "user" }];
  }
  if (role === "toolResult") {
    return [{
      id,
      role: "tool",
      contentType: "tool-result",
      toolName: msg.toolName,
      toolCallId: msg.toolCallId,
      text: extractText(msg.content),
    }];
  }
  if (role === "assistant") {
    // Thinking rides in every request but never into the text projection — meter
    // it via CoreMessage.thinkingTokens (issue #353). Kernel contract: attach to
    // exactly one core per turn — the first emitted one.
    const thinking = thinkingTokenCount(msg.content);
    const thinkingField = thinking > 0 ? { thinkingTokens: thinking } : {};
    const calls = allToolCalls(msg.content);
    if (calls.length > 0) {
      const textParts = extractText(msg.content);
      if (calls.length === 1) {
        const call = calls[0]!;
        const argStr = stringifyArgs(call.arguments);
        const text = argStr && textParts ? `${textParts}\n${argStr}` : argStr || textParts;
        return [{ id, role: "assistant", contentType: "tool-call", toolName: policyToolName(call.name, call.arguments), toolCallId: call.id, text, ...thinkingField }];
      }
      return calls.map((call, i) => {
        const argStr = stringifyArgs(call.arguments);
        return {
          id: `${id}#${call.id}`,
          role: "assistant" as const,
          contentType: "tool-call" as const,
          toolName: policyToolName(call.name, call.arguments),
          toolCallId: call.id,
          text: argStr || textParts,
          ...(i === 0 ? thinkingField : {}),
        };
      });
    }
    const text = extractText(msg.content);
    // Drop thinking-only turns: empty assistant text makes OpenAI-compatible
    // providers (e.g. GLM) return 400 (no body), which Pi misreads as overflow.
    if (!text.trim()) return [];
    return [{ id, role: "assistant", contentType: "text", text, ...thinkingField }];
  }
  const customText = extractText(msg.content) || fallbackText(msg);
  return customText.length > 0
    ? [{ id, role: "user", contentType: "text", text: customText, provenance: "host" }]
    : [];
}

function fallbackText(msg: AnyMessage): string {
  const parts: string[] = [];
  if (msg.command) parts.push(`$ ${msg.command}`);
  const out = extractText(msg.output);
  if (out) parts.push(out);
  if (msg.summary) parts.push(msg.summary);
  return parts.join("\n").trim();
}

function stringifyArgs(args: unknown): string {
  if (!args) return "";
  if (typeof args === "string") return args;
  return safeStringify(args);
}


export function extractText(content: unknown): string {
  if (typeof content === "string") return stripRefTag(content);
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const block of content) {
    const b = block as { type?: string; text?: string };
    if (b.type === "text" && typeof b.text === "string") parts.push(stripRefTag(b.text));
  }
  return parts.join("\n");
}

// Thinking blocks are invisible to extractText but resent with every request —
// measure their volume so kernel counting sees the full payload (issue #353).
export function thinkingTokenCount(content: unknown): number {
  if (!Array.isArray(content)) return 0;
  const parts: string[] = [];
  for (const block of content) {
    const b = block as { type?: string; thinking?: string };
    if (b.type === "thinking" && typeof b.thinking === "string") parts.push(b.thinking);
  }
  return parts.length > 0 ? defaultCountTokens(parts.join("\n")) : 0;
}

function stripRefTag(text: string): string {
  return text.replace(REF_TAG, "").replace(TRAILING_REF_TAG, "");
}

export function countImageBlocks(content: unknown): number {
  if (!Array.isArray(content)) return 0;
  let n = 0;
  for (const block of content) {
    const b = block as { type?: string };
    if (b?.type === "image") n++;
  }
  return n;
}
export const TRUNCATION_MARKER = "[truncated for context space]";

function allToolCalls(content: unknown): { name: string; id: string; arguments?: unknown }[] {
  if (!Array.isArray(content)) return [];
  const calls: { name: string; id: string; arguments?: unknown }[] = [];
  for (const block of content) {
    const b = block as { type?: string; name?: string; id?: string; arguments?: unknown };
    if (b.type === "toolCall" && b.name) calls.push({ name: b.name, id: b.id ?? "", arguments: b.arguments });
  }
  return calls;
}

function safeStringify(value: unknown): string {
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

type AffixSegmentKind = "pre" | "body" | "suf";

function affixFragmentOf(coreId: string): { baseId: string; kind: "pre" | "suf" } | null {
  if (coreId.endsWith(AFFIX_FRAGMENT_PRE_SUFFIX)) {
    return { baseId: coreId.slice(0, -AFFIX_FRAGMENT_PRE_SUFFIX.length), kind: "pre" };
  }
  if (coreId.endsWith(AFFIX_FRAGMENT_SUF_SUFFIX)) {
    return { baseId: coreId.slice(0, -AFFIX_FRAGMENT_SUF_SUFFIX.length), kind: "suf" };
  }
  return null;
}

function coreBodyAndTag(coreText: string): { tag: string | null; body: string } {
  const match = coreText.match(REF_TAG);
  if (!match) return { tag: null, body: coreText };
  return { tag: match[0], body: coreBodyOf(coreText, match[0]) };
}

function reconstructAffixMessage(
  original: AgentMessage,
  group: Map<AffixSegmentKind, CoreMessage>,
): AgentMessage {
  const order: AffixSegmentKind[] = ["pre", "body", "suf"];
  let text = "";
  let bodyTag: string | null = null;
  let firstTag: string | null = null;
  for (const kind of order) {
    const core = group.get(kind);
    if (!core) continue;
    const parsed = coreBodyAndTag(core.text ?? "");
    text += parsed.body;
    if (kind === "body" && parsed.tag) bodyTag = parsed.tag;
    if (!firstTag && parsed.tag) firstTag = parsed.tag;
  }
  const tag = bodyTag ?? firstTag;
  const stableTag = tag ? rewriteTagTokens(tag, text) : null;
  const finalText = stableTag ? (text.length > 0 ? `${text}\n\n${stableTag}` : stableTag) : text;
  const base = original as AnyMessage;
  if (typeof base.content === "string") {
    return { ...(original as object), content: finalText } as AgentMessage;
  }
  if (Array.isArray(base.content)) {
    let replaced = false;
    const blocks: unknown[] = [];
    for (const block of base.content) {
      const b = block as { type?: string };
      if (b?.type === "text") {
        if (!replaced) {
          blocks.push({ ...(block as object), text: finalText });
          replaced = true;
        }
      } else {
        blocks.push(block);
      }
    }
    if (!replaced) blocks.unshift({ type: "text" as const, text: finalText });
    return { ...(original as object), content: blocks } as AgentMessage;
  }
  return { ...(original as object), content: finalText } as AgentMessage;
}

function reconstructReferenceMessage(
  original: AgentMessage,
  fragments: CoreMessage[],
): AgentMessage {
  let text = "";
  let firstTag: string | null = null;
  for (const core of fragments) {
    const parsed = coreBodyAndTag(core.text ?? "");
    text += parsed.body;
    if (!firstTag && parsed.tag) firstTag = parsed.tag;
  }
  const stableTag = firstTag ? rewriteTagTokens(firstTag, text) : null;
  const finalText = stableTag
    ? text.length > 0
      ? `${text}\n\n${stableTag}`
      : stableTag
    : text;
  const base = original as AnyMessage;
  if (typeof base.content === "string") {
    return { ...(original as object), content: finalText } as AgentMessage;
  }
  if (Array.isArray(base.content)) {
    let replaced = false;
    const blocks: unknown[] = [];
    for (const block of base.content) {
      const b = block as { type?: string };
      if (b?.type === "text") {
        if (!replaced) {
          blocks.push({ ...(block as object), text: finalText });
          replaced = true;
        }
      } else {
        blocks.push(block);
      }
    }
    if (!replaced) blocks.unshift({ type: "text" as const, text: finalText });
    return { ...(original as object), content: blocks } as AgentMessage;
  }
  return { ...(original as object), content: finalText } as AgentMessage;
}

export function coreOutToAgentMessages(
  coreOut: CoreMessage[],
  originalById: Map<string, AgentMessage>,
): AgentMessage[] {
  const out: AgentMessage[] = [];
  const emittedSplit = new Set<string>();
  const kernelTextByCallId = new Map<string, string>();
  for (const core of coreOut) {
    if (core.contentType === "tool-call" && core.toolCallId && core.text) {
      kernelTextByCallId.set(core.toolCallId, core.text);
    }
  }

  const referenceGroups = new Map<string, CoreMessage[]>();
  for (const core of coreOut) {
    if (core.id.startsWith("acp_summary_")) continue;
    const origin = core.originMessageId;
    if (!origin) continue;
    const original = originalById.get(origin);
    if (!original || (original as AnyMessage).role !== "user") continue;
    const group = referenceGroups.get(origin) ?? [];
    group.push(core);
    referenceGroups.set(origin, group);
  }
  for (const group of referenceGroups.values()) {
    group.sort(
      (a, b) =>
        (referenceFragmentIndex(a.id) ?? 0) -
        (referenceFragmentIndex(b.id) ?? 0),
    );
  }

  const affixGroups = new Map<string, Map<AffixSegmentKind, CoreMessage>>();
  for (const core of coreOut) {
    if (core.id.startsWith("acp_summary_")) continue;
    const frag = affixFragmentOf(core.id);
    if (!frag) continue;
    const original = originalById.get(frag.baseId);
    if (!original || (original as AnyMessage).role !== "user") continue;
    const group = affixGroups.get(frag.baseId) ?? new Map<AffixSegmentKind, CoreMessage>();
    group.set(frag.kind, core);
    affixGroups.set(frag.baseId, group);
  }
  if (affixGroups.size > 0) {
    for (const core of coreOut) {
      if (core.id.startsWith("acp_summary_")) continue;
      const group = affixGroups.get(core.id);
      if (group) group.set("body", core);
    }
  }

  for (const core of coreOut) {
    if (core.id.startsWith("acp_summary_")) continue;

    if (core.originMessageId && referenceGroups.has(core.originMessageId)) {
      const origin = core.originMessageId;
      if (emittedSplit.has(origin)) continue;
      emittedSplit.add(origin);
      const original = originalById.get(origin);
      const group = referenceGroups.get(origin);
      if (original && group) out.push(reconstructReferenceMessage(original, group));
      continue;
    }

    const frag = affixFragmentOf(core.id);
    if (frag) {
      if (emittedSplit.has(frag.baseId)) continue;
      emittedSplit.add(frag.baseId);
      const original = originalById.get(frag.baseId);
      const group = affixGroups.get(frag.baseId);
      if (original && group) out.push(reconstructAffixMessage(original, group));
      continue;
    }
    if (affixGroups.has(core.id)) {
      if (emittedSplit.has(core.id)) continue;
      emittedSplit.add(core.id);
      const original = originalById.get(core.id);
      const group = affixGroups.get(core.id)!;
      if (original) out.push(reconstructAffixMessage(original, group));
      continue;
    }

    const hashIdx = core.id.indexOf("#");
    if (hashIdx < 0) {
      const original = originalById.get(core.id);
      if (original) out.push(patchRefTag(original, core));
      continue;
    }

    const baseId = core.id.substring(0, hashIdx);
    if (emittedSplit.has(baseId)) continue;
    emittedSplit.add(baseId);

    const original = originalById.get(baseId);
    if (!original) continue;

    const survivingCallIds = new Set(
      coreOut
        .filter((c) => c.id.startsWith(`${baseId}#`) && !c.id.startsWith("acp_summary_"))
        .map((c) => c.toolCallId)
        .filter((id): id is string => !!id),
    );

    out.push(reconstructToolCallMessage(original, core, survivingCallIds, kernelTextByCallId));
  }

  return out;
}

function compactedArgsFrom(kernelText: string | undefined, originalArgs: unknown): unknown | null {
  if (!kernelText) return null;
  const start = kernelText.indexOf("{");
  if (start < 0) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(kernelText.slice(start));
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  if (safeStringify(parsed) === safeStringify(originalArgs)) return null;
  return parsed;
}

function syncToolCallArgs(
  blocks: unknown[],
  kernelTextFor: (callId: string) => string | undefined,
): unknown[] {
  let changed = false;
  const out = blocks.map((block) => {
    const b = block as { type?: string; id?: string; arguments?: unknown };
    if (b.type !== "toolCall" || !b.id) return block;
    const compacted = compactedArgsFrom(kernelTextFor(b.id), b.arguments);
    if (compacted === null) return block;
    changed = true;
    return { ...b, arguments: compacted };
  });
  return changed ? out : blocks;
}

function reconstructToolCallMessage(
  original: AgentMessage,
  firstCore: CoreMessage,
  survivingCallIds: Set<string>,
  kernelTextByCallId: Map<string, string>,
): AgentMessage {
  const base = original as AnyMessage;
  const match = firstCore.text ? firstCore.text.match(REF_TAG) : null;
  const tag = match ? match[0] : null;

  if (base.role === "assistant" || !tag) {
    const rawBlocks2: unknown[] = Array.isArray(base.content)
      ? base.content
      : typeof base.content === "string"
        ? [{ type: "text", text: base.content }]
        : [];
    const filtered2 = rawBlocks2.filter((block) => {
      const b = block as { type?: string; id?: string };
      if (b.type === "toolCall") return survivingCallIds.has(b.id ?? "");
      return true;
    });
    const peeled2 = syncToolCallArgs(
      peelRefTagBlocks(filtered2),
      (callId) => kernelTextByCallId.get(callId),
    );
    return { ...(original as object), content: peeled2 } as AgentMessage;
  }

  const rawBlocks: unknown[] = Array.isArray(base.content)
    ? base.content
    : typeof base.content === "string"
      ? [{ type: "text", text: base.content }]
      : [];

  const filtered = rawBlocks.filter((block) => {
    const b = block as { type?: string; id?: string };
    if (b.type === "toolCall") return survivingCallIds.has(b.id ?? "");
    return true;
  });

  const peeled = syncToolCallArgs(
    peelRefTagBlocks(filtered),
    (callId) => kernelTextByCallId.get(callId),
  );
  const stableTag = rewriteTagTokens(tag, coreBodyOf(firstCore.text ?? "", tag));
  const lastTextIdx = [...peeled].reverse().findIndex((b) => (b as { type?: string }).type === "text");
  if (lastTextIdx >= 0) {
    const idx = peeled.length - 1 - lastTextIdx;
    const lastBlock = peeled[idx] as { type: string; text: string };
    const baseText = lastBlock.text ?? "";
    peeled[idx] = { ...lastBlock, text: baseText.length > 0 ? `${baseText}\n\n${stableTag}` : stableTag };
    return { ...(original as object), content: peeled } as AgentMessage;
  }
  return { ...(original as object), content: [{ type: "text", text: stableTag }, ...peeled] } as AgentMessage;
}

function coreBodyOf(coreText: string, tag: string): string {
  const tagCore = tag.replace(/\s+$/, "");
  let bodyStart = tagCore.length;
  if (coreText.charAt(bodyStart) === "\n") bodyStart += 1;
  return coreText.slice(bodyStart);
}

function patchRefTag(original: AgentMessage, core: CoreMessage): AgentMessage {
  const base = original as AnyMessage;
  // Skip tag injection for assistant messages — the model sees tags on its own
  // previous responses and echoes them, causing visible tag fragments in the terminal.
  // The model can still reference assistant messages by inferring refs from context.
  if (base.role === "assistant") {
    if (core.contentType === "tool-call" && core.toolCallId) {
      const rawBlocks = Array.isArray(base.content) ? base.content : [];
      const synced = syncToolCallArgs(rawBlocks, (callId) =>
        callId === core.toolCallId ? core.text : undefined,
      );
      if (synced !== rawBlocks) {
        return { ...(original as object), content: synced } as AgentMessage;
      }
    }
    // Lean: emergency truncation also rewrites assistant text; the tag skip
    // above must not throw that rewrite away (the safety valve would report
    // savings the request never got).
    const truncatedBody = truncatedCoreBody(core, extractText(base.content));
    return truncatedBody === null ? original : rebuildBodyFromCore(original, truncatedBody);
  }
  const match = core.text ? core.text.match(REF_TAG) : null;
  const tag = match ? match[0] : null;
  if (!tag) {
    // Untagged (e.g. protected) messages still carry kernel rewrites/truncation.
    const coreBody = stripRefTag(core.text ?? "");
    const originalBody = extractText(base.content);
    if (coreBody === originalBody) return original;
    return rebuildBodyFromCore(original, coreBody);
  }
  // Honor kernel body mutations (emergency truncation of large tool-results,
  // future rewrites): if core.text's body differs from the original text,
  // rebuild from the kernel body — otherwise truncation never reaches the model.
  const coreBody = coreBodyOf(core.text ?? "", tag);
  const originalBody = extractText(base.content);
  const trimEnd = (s: string): string => s.replace(/\s+$/, "");
  if (coreBody && trimEnd(coreBody) !== trimEnd(originalBody)) {
    return rebuildBodyFromCore(original, coreBody, rewriteTagTokens(tag, coreBody));
  }
  const stableTag = rewriteTagTokens(tag, originalBody);
  const rawBlocks = Array.isArray(base.content)
    ? base.content
    : typeof base.content === "string"
      ? [{ type: "text" as const, text: base.content }]
      : [];
  const peeled = peelRefTagBlocks(rawBlocks);

  const newBlocks = [...peeled];
  let injected = false;
  for (let i = newBlocks.length - 1; i >= 0; i--) {
    const b = newBlocks[i] as { type?: string; text?: string };
    if (b?.type === "text" && typeof b.text === "string" && b.text.length > 0) {
      const baseText = b.text.replace(/\n*$/, "");
      newBlocks[i] = { ...b, text: `${baseText}\n\n${stableTag}` };
      injected = true;
      break;
    }
  }
  if (injected) {
    return { ...(original as object), content: newBlocks } as AgentMessage;
  }

  return {
    ...(original as object),
    content: [...peeled, { type: "text" as const, text: stableTag }],
  } as AgentMessage;
}


/** The kernel-truncated body of `core` (ref tag stripped), or null when the
 *  kernel did not newly truncate it relative to `originalBody`. */
function truncatedCoreBody(core: CoreMessage, originalBody: string): string | null {
  const body = stripRefTag(core.text ?? "");
  if (!body.includes(TRUNCATION_MARKER) || originalBody.includes(TRUNCATION_MARKER)) return null;
  return body;
}

export interface LatestUserGuardResult {
  messages: CoreMessage[];
  /** Id of the latest user message whose kernel truncation was undone. */
  restoredId?: string;
  /** Estimated request size after the guard (tokenCount scale). */
  remainingTokens: number;
}

/** Lean: the kernel protects the most recent user message from compression
 *  but its emergency truncation only protects the last N messages, so a big
 *  prompt followed by a few tool rounds lost its body without any summary.
 *  Undo that truncation and give the reclaimed budget to the other candidates
 *  (the kernel's own truncator, run with the user message hidden). */
export function protectLatestUserMessage(
  inMessages: CoreMessage[],
  outMessages: CoreMessage[],
  config: Config,
  tokenCount: number,
): LatestUserGuardResult {
  let latest: CoreMessage | undefined;
  for (let i = inMessages.length - 1; i >= 0; i--) {
    const msg = inMessages[i]!;
    if (msg.role === "user" && msg.provenance !== "host") { latest = msg; break; }
  }
  if (!latest) {
    for (let i = inMessages.length - 1; i >= 0; i--) {
      if (inMessages[i]!.role === "user") { latest = inMessages[i]; break; }
    }
  }
  if (!latest) return { messages: outMessages, remainingTokens: tokenCount };
  const latestOrigin = latest.originMessageId ?? latest.id;
  const latestFragments = inMessages.filter(
    (m) =>
      m.role === "user" &&
      (latest.provenance === "host" || m.provenance !== "host") &&
      (m.originMessageId ?? m.id) === latestOrigin,
  );
  const truncated: { at: number; out: CoreMessage; original: CoreMessage }[] = [];
  for (const original of latestFragments) {
    const at = outMessages.findIndex((m) => m.id === original.id);
    if (at < 0) continue;
    const out = outMessages[at]!;
    if (truncatedCoreBody(out, original.text ?? "") !== null) {
      truncated.push({ at, out, original });
    }
  }
  if (truncated.length === 0) {
    return { messages: outMessages, remainingTokens: tokenCount };
  }
  const truncatedIds = new Set(truncated.map((t) => t.out.id));
  const originalById = new Map(inMessages.map((m) => [m.id, m.text ?? ""]));
  let savedByOthers = 0;
  for (const m of outMessages) {
    if (truncatedIds.has(m.id)) continue;
    const before = originalById.get(m.id);
    if (before === undefined || truncatedCoreBody(m, before) === null) continue;
    savedByOthers += defaultCountTokens(before) - defaultCountTokens(stripRefTag(m.text ?? ""));
  }
  const hidden = outMessages.slice();
  const restored = truncated.map(({ at, out, original }) => {
    const tag = (out.text ?? "").match(REF_TAG)?.[0] ?? "";
    hidden[at] = { ...out, text: "" };
    return { at, core: { ...out, text: `${tag}${original.text ?? ""}` } as CoreMessage };
  });
  const pending = tokenCount - savedByOthers;
  const trunc = truncateLargeToolOutputs(hidden, pending, config, defaultCountTokens, {
    protectRecentMessages: config.preserveRecentMessages,
    includeTextMessages: true,
  });
  const messages = trunc.messages.slice();
  for (const r of restored) messages[r.at] = r.core;
  return { messages, restoredId: latest.id, remainingTokens: pending - trunc.savedTokens };
}

/** Kernel 0.0.228 owns the emergency-truncate latch (content-bound refs,
 * replay before the watermark check). The adapter reconciles it with the
 * final guarded view: prune entries restored whole (latest-user protection,
 * context_edit correction — persisting those clips would replay them next
 * turn and fight the guard), and latch alternate clips the guard itself
 * created, which the kernel never saw. */
export function rememberEmergencyTruncation(inMessages: CoreMessage[], outMessages: CoreMessage[], state: CompressionState): void {
  const outById = new Map(outMessages.map((m) => [m.id, m]));
  const restoredRefs = new Set<string>();
  const restoredFingerprints = new Set<string>();
  const additions: NonNullable<CompressionState["emergencyTruncateLatch"]> = [];
  for (const m of inMessages) {
    const out = outById.get(m.id);
    if (!out) continue;
    const ref = state.messageRefs.byRaw[m.id];
    if (ref === undefined) continue;
    const fingerprint = createHash("sha256").update(m.text ?? "").digest("hex");
    const clipped = truncatedCoreBody(out, m.text ?? "");
    if (clipped !== null) {
      additions.push({ ref, text: clipped, fingerprint });
    } else if (stripRefTag(out.text ?? "") === (m.text ?? "")) {
      // Final view carries the full original body (modulo the ref tag).
      if (ref !== "BLOCKED") restoredRefs.add(ref);
      restoredFingerprints.add(fingerprint);
    }
  }
  const keyOf = (e: { ref: string; fingerprint?: string }) =>
    e.ref === "BLOCKED" ? `fp:${e.fingerprint}` : e.ref;
  const kept = (state.emergencyTruncateLatch ?? []).filter((e) =>
    e.ref === "BLOCKED"
      ? e.fingerprint === undefined || !restoredFingerprints.has(e.fingerprint)
      : !restoredRefs.has(e.ref),
  );
  const keptKeys = new Set(kept.map(keyOf));
  for (const add of additions) {
    if (!keptKeys.has(keyOf(add))) kept.push(add);
  }
  const bounded = kept.slice(-64);
  state.emergencyTruncateLatch = bounded.length > 0 ? bounded : undefined;
}

function rebuildBodyFromCore(
  original: AgentMessage,
  coreBody: string,
  tag?: string,
): AgentMessage {
  const base = original as AnyMessage;
  const trimmed = coreBody.replace(/\s+$/, "");
  const text = tag ? `${trimmed}\n\n${tag}` : trimmed;
  if (typeof base.content === "string") {
    return { ...(original as object), content: text } as AgentMessage;
  }
  if (Array.isArray(base.content)) {
    const nonText = base.content.filter((b) => (b as { type?: string }).type !== "text");
    return {
      ...(original as object),
      content: [...nonText, { type: "text" as const, text }],
    } as AgentMessage;
  }
  return { ...(original as object), content: [{ type: "text" as const, text }] } as AgentMessage;
}

function peelRefTagBlocks(blocks: unknown[]): unknown[] {
  const out: unknown[] = [];
  for (const block of blocks) {
    const b = block as { type?: string; text?: string };
    if (b?.type === "text" && typeof b.text === "string") {
      const stripped = stripRefTag(b.text);
      if (stripped.length > 0 || b.text.length === 0) out.push({ ...b, text: stripped });
    } else {
      out.push(block);
    }
  }
  return out;
}
