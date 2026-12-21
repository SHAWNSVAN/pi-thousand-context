import type { SessionEntry } from "@earendil-works/pi-coding-agent";

type ToolMessage = {
  role?: string;
  content?: unknown;
  isError?: boolean;
  toolCallId?: string;
};

type ContentBlock = { type?: string; id?: string };

export type ToolFailureKind = "empty" | "timeout" | "cancelled" | "diagnostic";

export interface ResumeCleanupPlan {
  droppedEntryIds: Set<string>;
  droppedCallIds: Set<string>;
}

const TIMEOUT_LINE = /^(?:(?:error|command|process|operation|request|tool|bash)\s*[: ]\s*)?(?:timed?\s*out|timeout|etimedout|deadline exceeded)(?:\s+(?:after|in)\s+\d+(?:\.\d+)?\s*(?:ms|s|sec(?:onds)?|m|min(?:utes)?))?[.!]?$/i;
const CANCELLED_LINE = /^(?:(?:error|command|process|operation|request|tool|bash)\s*[: ]\s*)?(?:cancel+ed|abort(?:ed)?|interrupt(?:ed)?|terminated)(?:\s+by\s+(?:user|signal|host))?(?:\s*\((?:sigint|sigterm|abort_err)\))?[.!]?$/i;
const SIGNAL_LINE = /^(?:sigint|sigterm)$/i;

export function messageText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const block of content) {
    const b = block as { type?: string; text?: string };
    if (b?.type === "text" && typeof b.text === "string") parts.push(b.text);
  }
  return parts.join("\n");
}

function hasNonTextPayload(content: unknown): boolean {
  if (!Array.isArray(content)) return false;
  for (const block of content) {
    const b = block as { type?: string; data?: unknown; text?: string };
    if (b?.type === "text") {
      if (typeof b.text === "string" && b.text.trim().length > 0) return false;
      continue;
    }
    if (b && typeof b === "object") return true;
  }
  return false;
}

function isLowInfoLine(line: string): boolean {
  return TIMEOUT_LINE.test(line) || CANCELLED_LINE.test(line) || SIGNAL_LINE.test(line);
}

export function classifyToolFailure(text: string): ToolFailureKind {
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (lines.length === 0) return "empty";
  if (lines.every((line) => TIMEOUT_LINE.test(line))) return "timeout";
  if (lines.every((line) => CANCELLED_LINE.test(line) || SIGNAL_LINE.test(line))) return "cancelled";
  if (lines.every(isLowInfoLine)) return lines.some((line) => TIMEOUT_LINE.test(line)) ? "timeout" : "cancelled";
  return "diagnostic";
}

export function planResumeCleanup(entries: SessionEntry[]): ResumeCleanupPlan {
  const droppedEntryIds = new Set<string>();
  const droppedCallIds = new Set<string>();
  for (const entry of entries) {
    if (entry.type !== "message") continue;
    const message = entry.message as ToolMessage;
    if (message?.role !== "toolResult" || message.isError !== true) continue;
    if (hasNonTextPayload(message.content)) continue;
    if (classifyToolFailure(messageText(message.content)) === "diagnostic") continue;
    droppedEntryIds.add(entry.id);
    if (typeof message.toolCallId === "string" && message.toolCallId.length > 0) {
      droppedCallIds.add(message.toolCallId);
    }
  }
  return { droppedEntryIds, droppedCallIds };
}

export function applyResumeCleanup(entries: SessionEntry[], plan: ResumeCleanupPlan): SessionEntry[] {
  if (plan.droppedEntryIds.size === 0 && plan.droppedCallIds.size === 0) return entries;
  let changed = false;
  const out: SessionEntry[] = [];
  for (const entry of entries) {
    if (plan.droppedEntryIds.has(entry.id)) {
      changed = true;
      continue;
    }
    if (entry.type === "message" && plan.droppedCallIds.size > 0) {
      const message = entry.message as { role?: string; content?: unknown };
      if (message?.role === "assistant" && Array.isArray(message.content)) {
        const blocks = message.content as ContentBlock[];
        const kept = blocks.filter((block) => !(block?.type === "toolCall" && typeof block.id === "string" && plan.droppedCallIds.has(block.id)));
        if (kept.length !== blocks.length) {
          changed = true;
          if (kept.length === 0) continue;
          out.push({ ...entry, message: { ...message, content: kept } } as SessionEntry);
          continue;
        }
      }
    }
    out.push(entry);
  }
  return changed ? out : entries;
}
