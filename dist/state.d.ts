import { type CompressionState } from "acp-kernel";
export declare const STATE_SUFFIX = ".acp.json";
export declare function readParentSessionPath(sessionFile: string): Promise<string | undefined>;
export declare class SessionStateStore {
    private cache;
    private prunedCallIds;
    private writes;
    private lastWritten;
    private observed;
    private protectedFiles;
    private warned;
    private tmpSeq;
    private warnOnce;
    load(sessionFile: string | undefined, sessionId: string): Promise<CompressionState>;
    getPrunedCallIds(sessionFile: string | undefined, sessionId: string): string[];
    addPrunedCallIds(state: CompressionState, ids: readonly string[], sessionFile: string | undefined, sessionId: string): Promise<string[]>;
    /** Stamp the effective prompt pack for the live session (audit trail:
     *  persisted into the sidecar on the next save). */
    setActivePack(sessionFile: string | undefined, sessionId: string, activePack: string): void;
    getActivePack(sessionFile: string | undefined, sessionId: string): string | undefined;
    save(state: CompressionState, sessionFile: string | undefined, sessionId: string): Promise<void>;
    invalidate(): void;
    private tryLoadParentState;
}
