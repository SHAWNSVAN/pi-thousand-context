export declare const STATE_FRAME_MARKER = "[ACP-STATE]";
export declare function normalizeStateFrameIdentity(frameText: string): string;
export declare function extractStateFrame(text: string): string | undefined;
export declare function findLatestStateFrame(visibleTexts: readonly string[]): string | undefined;
export declare function shouldEmitStateFrame(frameText: string, visibleTexts: readonly string[]): boolean;
