export const TOOL_LIMIT_MIN = 1;
export const TOOL_LIMIT_MAX = 100;

export function assertToolLimit(limit: number | undefined): void {
  if (limit === undefined) return;
  if (!Number.isInteger(limit) || limit < TOOL_LIMIT_MIN || limit > TOOL_LIMIT_MAX) {
    throw new Error(`limit must be an integer between ${TOOL_LIMIT_MIN} and ${TOOL_LIMIT_MAX}`);
  }
}
