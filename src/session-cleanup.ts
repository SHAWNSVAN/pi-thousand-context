import type { SessionEntry } from "@earendil-works/pi-coding-agent";

type ToolMessage = {
  role?: string;
  content?: unknown;
  isError?: boolean;
  toolCallId?: string;
  toolName?: string;
  name?: string;
};

type ContentBlock = { type?: string; id?: string; text?: string };

const FILE_TOOL_NAMES = new Set(["read", "edit", "write"]);

export type ToolFailureKind = "empty" | "timeout" | "cancelled" | "diagnostic";

export interface ResumeCleanupPlan {
  droppedEntryIds: Set<string>;
  droppedCallIds: Set<string>;
  normalizedEntryText: Map<string, string>;
}

const TIMEOUT_LINE = /^(?:(?:error|command|process|operation|request|tool|bash)\s*[: ]\s*)?(?:timed?\s*out|timeout|etimedout|deadline exceeded)(?:\s+(?:after|in)\s+\d+(?:\.\d+)?\s*(?:ms|s|sec(?:onds)?|m|min(?:utes)?))?[.!]?$/i;
const CANCELLED_LINE = /^(?:(?:error|command|process|operation|request|tool|bash)\s*[: ]\s*)?(?:cancel+ed|abort(?:ed)?|interrupt(?:ed)?|terminated)(?:\s+by\s+(?:user|signal|host))?(?:\s*\((?:sigint|sigterm|abort_err)\))?[.!]?$/i;
const SIGNAL_LINE = /^(?:sigint|sigterm)$/i;
const GREP_MATCH_ROW = /^(.+?):(\d+): ?(.*)$/;
const GREP_CONTEXT_ROW = /^(.+?)-(\d+)- ?(.*)$/;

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
  if (Array.isArray(content)) {
    for (const block of content) {
      if (!block || typeof block !== "object") continue;
      const b = block as { type?: unknown };
      if (b.type === "text") continue;
      return true;
    }
    return false;
  }
  return Boolean(content && typeof content === "object");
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

export function formatGrepMatch(path: string, line: number | string, text: string): string {
  return `${path}:${line}: ${text}`;
}

interface GrepNormalization {
  text: string;
  sawRow: boolean;
  sawMatch: boolean;
  sawContext: boolean;
  unparsed: boolean;
}

function normalizeGrepTextDetailed(text: string): GrepNormalization {
  const trailingNewline = text.endsWith("\n");
  const body = trailingNewline ? text.slice(0, -1) : text;
  const lines = body.split(/\r?\n/);
  const kept: string[] = [];
  let sawRow = false;
  let sawMatch = false;
  let sawContext = false;
  let unparsed = false;
  for (const raw of lines) {
    const line = raw.replace(/\r$/, "");
    const match = GREP_MATCH_ROW.exec(line);
    if (match) {
      sawRow = true;
      sawMatch = true;
      kept.push(formatGrepMatch(match[1] ?? "", match[2] ?? "", match[3] ?? ""));
      continue;
    }
    const context = GREP_CONTEXT_ROW.exec(line);
    if (context) {
      sawRow = true;
      sawContext = true;
      continue;
    }
    if (line.trim().length > 0) unparsed = true;
    kept.push(line);
  }
  const normalized = kept.join("\n") + (trailingNewline ? "\n" : "");
  return { text: normalized, sawRow, sawMatch, sawContext, unparsed };
}

export function normalizeGrepOutput(text: string, toolName?: string): string {
  const result = normalizeGrepTextDetailed(text);
  if (!result.sawRow) return text;
  if (toolName === "grep") {
    return result.text === text ? text : result.text;
  }
  if (toolName === "bash") {
    if (result.unparsed || !result.sawMatch) return text;
    return result.text === text ? text : result.text;
  }
  return text;
}

function toolCallPath(arguments_: unknown): string | undefined {
  let value = arguments_;
  if (typeof value === "string") {
    try {
      value = JSON.parse(value);
    } catch {
      return undefined;
    }
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const path = (value as { path?: unknown }).path;
  if (typeof path !== "string" || path.trim().length === 0) return undefined;
  return path;
}

function fileCallIndex(entries: SessionEntry[]): { calls: Map<string, { name: string; path?: string }>; ambiguous: Set<string> } {
  const calls = new Map<string, { name: string; path?: string }>();
  const ambiguous = new Set<string>();
  for (const entry of entries) {
    if (entry.type !== "message") continue;
    const message = entry.message as { role?: string; content?: unknown };
    if (message?.role !== "assistant" || !Array.isArray(message.content)) continue;
    for (const raw of message.content as ContentBlock[]) {
      const block = raw as { type?: string; id?: string; name?: string; arguments?: unknown };
      if (block?.type !== "toolCall" || typeof block.id !== "string" || block.id.length === 0) continue;
      if (typeof block.name !== "string" || !FILE_TOOL_NAMES.has(block.name)) continue;
      if (calls.has(block.id)) {
        ambiguous.add(block.id);
        continue;
      }
      calls.set(block.id, { name: block.name, path: toolCallPath(block.arguments) });
    }
  }
  return { calls, ambiguous };
}

export function planResumeCleanup(entries: SessionEntry[]): ResumeCleanupPlan {
  const droppedEntryIds = new Set<string>();
  const droppedCallIds = new Set<string>();
  const normalizedEntryText = new Map<string, string>();
  const { calls, ambiguous } = fileCallIndex(entries);
  const resultPaths = new Map<string, string>();
  const latestByPath = new Map<string, string>();
  for (const entry of entries) {
    if (entry.type !== "message") continue;
    const message = entry.message as ToolMessage;
    if (message?.role !== "toolResult" || message.isError === true) continue;
    const callId = typeof message.toolCallId === "string" ? message.toolCallId : "";
    if (ambiguous.has(callId)) continue;
    const call = calls.get(callId);
    if (!call?.path) continue;
    resultPaths.set(entry.id, call.path);
    latestByPath.set(call.path, entry.id);
  }
  for (const entry of entries) {
    if (entry.type !== "message") continue;
    const message = entry.message as ToolMessage;
    if (message?.role !== "toolResult") continue;
    const path = resultPaths.get(entry.id);
    if (path !== undefined && latestByPath.get(path) !== entry.id) {
      normalizedEntryText.set(entry.id, `[expired: ${path}]`);
      continue;
    }
    const nonText = hasNonTextPayload(message.content);
    const text = messageText(message.content);
    const toolName = message.toolName ?? message.name;
    if (!nonText && message.isError !== true) {
      const normalized = normalizeGrepOutput(text, toolName);
      if (normalized !== text) normalizedEntryText.set(entry.id, normalized);
    }
    if (message.isError !== true) continue;
    if (nonText) continue;
    if (classifyToolFailure(text) === "diagnostic") continue;
    droppedEntryIds.add(entry.id);
    if (typeof message.toolCallId === "string" && message.toolCallId.length > 0) {
      droppedCallIds.add(message.toolCallId);
    }
  }
  return { droppedEntryIds, droppedCallIds, normalizedEntryText };
}

function replaceMessageText(message: ToolMessage, text: string): ToolMessage | null {
  if (messageText(message.content) === text) return null;
  if (typeof message.content === "string") return { ...message, content: text };
  if (!Array.isArray(message.content)) return null;
  return { ...message, content: [{ type: "text", text }] };
}

export function applyResumeCleanup(entries: SessionEntry[], plan: ResumeCleanupPlan): SessionEntry[] {
  if (
    plan.droppedEntryIds.size === 0 &&
    plan.droppedCallIds.size === 0 &&
    plan.normalizedEntryText.size === 0
  ) {
    return entries;
  }
  let changed = false;
  const out: SessionEntry[] = [];
  for (const entry of entries) {
    if (plan.droppedEntryIds.has(entry.id)) {
      changed = true;
      continue;
    }
    if (entry.type === "message") {
      const message = entry.message as { role?: string; content?: unknown } & ToolMessage;
      if (plan.normalizedEntryText.has(entry.id)) {
        const normalized = plan.normalizedEntryText.get(entry.id) ?? "";
        const replaced = replaceMessageText(message, normalized);
        if (replaced) {
          changed = true;
          out.push({ ...entry, message: replaced } as SessionEntry);
          continue;
        }
      }
      if (plan.droppedCallIds.size > 0) {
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
    }
    out.push(entry);
  }
  return changed ? out : entries;
}
