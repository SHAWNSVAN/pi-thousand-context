export interface ExportOptions {
    output?: string;
    full?: boolean;
}
export declare function exportSession(selector: string | undefined, opts: ExportOptions, sessionDir: string): Promise<string>;
export declare function parseExportArgs(args: string): {
    selector?: string;
    full: boolean;
    output?: string;
    error?: string;
};
