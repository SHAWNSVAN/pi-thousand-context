import type { ExtensionAPI, RegisteredCommand } from "@earendil-works/pi-coding-agent";
import type { CompressibleRange } from "acp-kernel";
import type { AcpRuntime } from "./runtime.js";
export declare const MANUAL_PRUNE_CUSTOM_TYPE = "acp-manual-prune";
type CommandOptions = Omit<RegisteredCommand, "name" | "sourceInfo">;
export declare function manualPrunePrompt(ranges: CompressibleRange[]): string;
export declare function createManualPruneCommand(runtime: AcpRuntime, pi?: ExtensionAPI): {
    name: string;
    options: CommandOptions;
};
export {};
