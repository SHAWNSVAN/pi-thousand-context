import type { SessionMessageEntry } from "@earendil-works/pi-coding-agent";

type AgentMessage = SessionMessageEntry["message"];
type ContentBlock = {
  type?: string;
  text?: string;
  thinking?: string;
  id?: string;
  name?: string;
  arguments?: unknown;
};

export const COST_PRUNE_STUB = "[Output pruned to save context.]";
export const COST_PRUNE_PROTECTED_STEPS = 10;
export const COST_PRUNE_IDLE_MS = 60 * 60 * 1000;
export const DEFAULT_CACHE_READ_RATIO = 0.1;

export interface CostPruneConfig {
  enabled?: boolean;
}

export function resolveCostPrune(cfg?: boolean | CostPruneConfig): { enabled: boolean } {
  if (cfg === false) return { enabled: false };
  if (cfg === true || cfg === undefined) return { enabled: true };
  return { enabled: cfg.enabled !== false };
}

export function resolveCacheReadRatio(model: unknown): number {
  const cost = (model as { cost?: { input?: unknown; cacheRead?: unknown } } | null | undefined)?.cost;
  const input = typeof cost?.input === "number" ? cost.input : Number(cost?.input);
  const cacheRead = typeof cost?.cacheRead === "number" ? cost.cacheRead : Number(cost?.cacheRead);
  if (Number.isFinite(input) && input > 0 && Number.isFinite(cacheRead) && cacheRead >= 0) {
    return cacheRead / input;
  }
  return DEFAULT_CACHE_READ_RATIO;
}

const PROTECTED_TOOL_NAMES = new Set([
  "edit",
  "write",
  "patch",
  "subagent",
  "task",
  "skill",
  "todo",
  "todowrite",
  "todoread",
  "question",
  "askuserquestion",
  "compress",
  "squash",
  "decompress",
]);

function canonicalToolName(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]/g, "");
}

export function isProtectedToolName(name: string): boolean {
  if (!name) return false;
  const canonical = canonicalToolName(name);
  if (PROTECTED_TOOL_NAMES.has(canonical)) return true;
  return canonical.startsWith("goal") || canonical.startsWith("subagent") || canonical.startsWith("skill") || canonical.startsWith("todo");
}

function contentBlocks(content: unknown): ContentBlock[] {
  if (typeof content === "string") return [{ type: "text", text: content }];
  if (Array.isArray(content)) return content.filter((b): b is ContentBlock => Boolean(b) && typeof b === "object");
  if (content && typeof content === "object") return [content as ContentBlock];
  return [];
}

export function toolResultText(content: unknown): string {
  return contentBlocks(content)
    .filter((b) => b.type === "text" && typeof b.text === "string")
    .map((b) => b.text!)
    .join("\n");
}

function messageCharCount(msg: AgentMessage): number {
  const base = msg as { content?: unknown };
  let total = 0;
  for (const block of contentBlocks(base.content)) {
    if (block.type === "text" && typeof block.text === "string") {
      total += block.text.length;
    } else if (block.type === "thinking" && typeof block.thinking === "string") {
      total += block.thinking.length;
    } else if (block.type === "toolCall") {
      if (typeof block.name === "string") total += block.name.length;
      if (block.arguments !== undefined) {
        try {
          total += JSON.stringify(block.arguments)?.length ?? 0;
        } catch {
          total += String(block.arguments).length;
        }
      }
    } else if (block.type !== "image") {
      try {
        total += JSON.stringify(block)?.length ?? 0;
      } catch {
        total += String(block).length;
      }
    }
  }
  return total;
}

function collectToolCalls(messages: AgentMessage[]): Map<string, { name?: string; arguments?: unknown }> {
  const calls = new Map<string, { name?: string; arguments?: unknown }>();
  for (const msg of messages) {
    const base = msg as { role?: string; content?: unknown };
    if (base.role !== "assistant") continue;
    for (const block of contentBlocks(base.content)) {
      if (block.type !== "toolCall" || typeof block.id !== "string" || block.id.length === 0) continue;
      calls.set(block.id, { name: typeof block.name === "string" ? block.name : undefined, arguments: block.arguments });
    }
  }
  return calls;
}

function effectiveToolName(msg: AgentMessage, call: { name?: string; arguments?: unknown } | undefined): string {
  const resultName = (msg as { toolName?: unknown }).toolName;
  const name = typeof resultName === "string" ? resultName : call?.name ?? "";
  if (name === "acp_context" || call?.name === "acp_context") {
    const op = (call?.arguments as { op?: unknown } | undefined)?.op;
    if (typeof op === "string" && op.length > 0 && op !== "help") return op;
  }
  return name;
}

function isCompletedAssistant(msg: AgentMessage): boolean {
  const m = msg as { role?: string; stopReason?: string };
  if (m.role !== "assistant") return false;
  return m.stopReason !== "pending" && m.stopReason !== "error" && m.stopReason !== "aborted";
}

function messageTimestamp(msg: AgentMessage): number {
  const ts = (msg as { timestamp?: unknown }).timestamp;
  return typeof ts === "number" && Number.isFinite(ts) ? ts : 0;
}

function isStubContent(content: unknown): boolean {
  if (typeof content === "string") return content === COST_PRUNE_STUB;
  if (Array.isArray(content) && content.length === 1) {
    const block = content[0] as { type?: string; text?: string } | null | undefined;
    return block?.type === "text" && block.text === COST_PRUNE_STUB;
  }
  return false;
}

function withStubContent(msg: AgentMessage): AgentMessage {
  const base = msg as { content?: unknown };
  if (typeof base.content === "string") {
    return { ...(msg as object), content: COST_PRUNE_STUB } as AgentMessage;
  }
  return { ...(msg as object), content: [{ type: "text" as const, text: COST_PRUNE_STUB }] } as AgentMessage;
}

export interface CostPruneInput {
  messages: AgentMessage[];
  prunedIds: readonly string[];
  readRatio?: number;
  nowMs?: number;
  protectedSteps?: number;
  idleMs?: number;
}

export interface CostPruneResult {
  messages: AgentMessage[];
  newlyPruned: string[];
  prunedIds: string[];
  changed: boolean;
  triggered: boolean;
  idle: boolean;
  rent: number;
  rewrite: number;
}

export function applyCostPrune({
  messages,
  prunedIds,
  readRatio = DEFAULT_CACHE_READ_RATIO,
  nowMs = Date.now(),
  protectedSteps = COST_PRUNE_PROTECTED_STEPS,
  idleMs = COST_PRUNE_IDLE_MS,
}: CostPruneInput): CostPruneResult {
  const existingList: string[] = [];
  const existing = new Set<string>();
  for (const id of prunedIds) {
    if (typeof id !== "string" || id.length === 0 || existing.has(id)) continue;
    existing.add(id);
    existingList.push(id);
  }

  const calls = collectToolCalls(messages);
  const stepsAfter = new Array<number>(messages.length).fill(0);
  let assistantCount = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    stepsAfter[i] = assistantCount;
    if ((messages[i] as { role?: string }).role === "assistant") assistantCount++;
  }

  const candidates: { index: number; id: string; chars: number; stepsAfter: number }[] = [];
  const candidateIds = new Set<string>();
  let lastCompletedAssistantTs = 0;
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i]!;
    const base = msg as { role?: string; toolCallId?: unknown; isError?: unknown; content?: unknown };
    if (base.role === "assistant" && isCompletedAssistant(msg)) {
      lastCompletedAssistantTs = messageTimestamp(msg);
    }
    if (base.role !== "toolResult") continue;
    if (typeof base.toolCallId !== "string" || base.toolCallId.length === 0) continue;
    if (existing.has(base.toolCallId)) continue;
    if (candidateIds.has(base.toolCallId)) continue;
    if (base.isError === true) continue;
    if (isProtectedToolName(effectiveToolName(msg, calls.get(base.toolCallId)))) continue;
    const after = stepsAfter[i]!;
    if (after <= protectedSteps) continue;
    const chars = toolResultText(base.content).length;
    candidateIds.add(base.toolCallId);
    candidates.push({ index: i, id: base.toolCallId, chars, stepsAfter: after });
  }

  let rent = 0;
  let prunedChars = 0;
  let earliestIndex = -1;
  for (const candidate of candidates) {
    rent += candidate.chars * readRatio * (candidate.stepsAfter - protectedSteps);
    prunedChars += candidate.chars;
    if (earliestIndex < 0 || candidate.index < earliestIndex) earliestIndex = candidate.index;
  }
  let suffixChars = 0;
  if (earliestIndex >= 0) {
    for (let i = earliestIndex; i < messages.length; i++) {
      suffixChars += messageCharCount(messages[i]!);
    }
  }
  const rewrite = Math.max(0, suffixChars - prunedChars) * (1 - readRatio);
  const idle = lastCompletedAssistantTs > 0 && nowMs - lastCompletedAssistantTs > idleMs;
  const triggered = candidates.length > 0 && (idle || rent * 1.5 >= rewrite);
  const newlyPruned = triggered ? candidates.map((candidate) => candidate.id) : [];
  const allPrunedList = [...existingList, ...newlyPruned];
  const allPruned = new Set(allPrunedList);

  let changed = false;
  const out = messages.map((msg) => {
    const base = msg as { role?: string; toolCallId?: unknown; content?: unknown };
    if (base.role !== "toolResult" || typeof base.toolCallId !== "string" || !allPruned.has(base.toolCallId)) return msg;
    if (isStubContent(base.content)) return msg;
    changed = true;
    return withStubContent(msg);
  });

  return {
    messages: changed ? out : messages,
    newlyPruned,
    prunedIds: allPrunedList,
    changed,
    triggered,
    idle,
    rent,
    rewrite,
  };
}
