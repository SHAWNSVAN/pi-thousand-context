import type { SessionMessageEntry } from "@earendil-works/pi-coding-agent";
type AgentMessage = SessionMessageEntry["message"];
export declare const COST_PRUNE_STUB = "[Output pruned to save context.]";
export declare const COST_PRUNE_PROTECTED_STEPS = 10;
export declare const COST_PRUNE_IDLE_MS: number;
export declare const DEFAULT_CACHE_READ_RATIO = 0.1;
export interface CostPruneConfig {
    enabled?: boolean;
}
export declare function resolveCostPrune(cfg?: boolean | CostPruneConfig): {
    enabled: boolean;
};
export declare function resolveCacheReadRatio(model: unknown): number;
export declare function isProtectedToolName(name: string): boolean;
export declare function toolResultText(content: unknown): string;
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
export declare function applyCostPrune({ messages, prunedIds, readRatio, nowMs, protectedSteps, idleMs, }: CostPruneInput): CostPruneResult;
export {};
