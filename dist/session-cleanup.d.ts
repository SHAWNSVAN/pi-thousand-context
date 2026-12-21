import type { SessionEntry } from "@earendil-works/pi-coding-agent";
export type ToolFailureKind = "empty" | "timeout" | "cancelled" | "diagnostic";
export interface ResumeCleanupPlan {
    droppedEntryIds: Set<string>;
    droppedCallIds: Set<string>;
    normalizedEntryText: Map<string, string>;
}
export declare function messageText(content: unknown): string;
export declare function classifyToolFailure(text: string): ToolFailureKind;
export declare function formatGrepMatch(path: string, line: number | string, text: string): string;
export declare function normalizeGrepOutput(text: string, toolName?: string): string;
export declare function planResumeCleanup(entries: SessionEntry[]): ResumeCleanupPlan;
export declare function applyResumeCleanup(entries: SessionEntry[], plan: ResumeCleanupPlan): SessionEntry[];
