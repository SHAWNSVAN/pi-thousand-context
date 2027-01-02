import { promises as fs } from "node:fs";
import { createHash } from "node:crypto";
import * as path from "node:path";
import { createInitialState, type CompressionBlock, type CompressionState } from "acp-kernel";
import { logError, logInfo, logWarn } from "./log.js";
import { SIDECAR_SCHEMA_VERSION, sidecarProducer } from "./contract.js";

export const STATE_SUFFIX = ".acp.json";

interface StateCacheSlot {
  state: CompressionState;
  activePack?: string;
  extras?: Record<string, unknown>;
}

const KNOWN_SIDECAR_KEYS = new Set([
  "schemaVersion",
  "producer",
  "activePack",
  "prunedToolCallIds",
  "blocks",
  "messageRefs",
  "tokenSnapshot",
  "nudge",
  "stats",
  "absorbed",
  "rules",
  "nextRuleId",
  "terminalStreak",
  "emergencyTruncateLatch",
  "nextBlockId",
  "nextRunId",
]);

function sidecarExtras(parsed: Record<string, unknown>): Record<string, unknown> {
  const extras: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(parsed)) {
    if (!KNOWN_SIDECAR_KEYS.has(key)) extras[key] = value;
  }
  return extras;
}

interface FileSnapshot {
  hash: string;
  dev: string;
  ino: string;
}

type SidecarParsed = CompressionState & {
  activePack?: unknown;
  schemaVersion?: unknown;
  producer?: unknown;
  prunedToolCallIds?: unknown;
};

type SidecarRead =
  | { kind: "missing" }
  | { kind: "valid"; parsed: SidecarParsed; snapshot: FileSnapshot }
  | { kind: "newer"; schemaVersion: number }
  | { kind: "parse-error"; error: string }
  | { kind: "read-error"; error: string }
  | { kind: "invalid"; reason: string };

function stateFileFor(sessionFile: string | undefined): string | null {
  if (sessionFile) return sessionFile + STATE_SUFFIX;
  return null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

function isStringRecord(value: unknown): value is Record<string, string> {
  return isRecord(value) && Object.values(value).every((item) => typeof item === "string");
}

function isNumberRecord(value: unknown): value is Record<string, number> {
  return isRecord(value) && Object.values(value).every((item) => typeof item === "number" && Number.isFinite(item));
}

function isValidBlock(value: unknown): value is CompressionBlock {
  if (!isRecord(value)) return false;
  if (typeof value.blockId !== "string" || !/^b[0-9]+$/.test(value.blockId)) return false;
  if (typeof value.runId !== "string") return false;
  if (value.tier !== 1 && value.tier !== 2 && value.tier !== 3) return false;
  if (value.topic !== undefined && typeof value.topic !== "string") return false;
  if (typeof value.summary !== "string") return false;
  if (!isStringArray(value.directMessageIds)) return false;
  if (!isStringArray(value.effectiveMessageIds)) return false;
  if (!isStringArray(value.directBlockIds)) return false;
  if (!isNonNegativeInteger(value.compressedTokens)) return false;
  if (typeof value.createdAt !== "number" || !Number.isFinite(value.createdAt)) return false;
  if (!isNonNegativeInteger(value.survivedCount)) return false;
  if (value.generation !== "young" && value.generation !== "old") return false;
  if (typeof value.active !== "boolean") return false;
  if (value.expanded !== undefined && typeof value.expanded !== "boolean") return false;
  if (value.durationMs !== undefined && (typeof value.durationMs !== "number" || !Number.isFinite(value.durationMs))) return false;
  if (value.compressCallId !== undefined && typeof value.compressCallId !== "string") return false;
  if (value.startRef !== undefined && typeof value.startRef !== "string") return false;
  if (value.endRef !== undefined && typeof value.endRef !== "string") return false;
  return true;
}

type ParsedSidecar = { kind: "valid"; parsed: SidecarParsed } | { kind: "newer"; schemaVersion: number } | { kind: "invalid"; reason: string };

function isValidAbsorbRecord(value: unknown): boolean {
  return isRecord(value) &&
    typeof value.toolCallId === "string" &&
    typeof value.callMessageId === "string" &&
    typeof value.resultMessageId === "string" &&
    (value.absorbCallId === undefined || typeof value.absorbCallId === "string") &&
    typeof value.summary === "string" &&
    Number.isFinite(value.tokensReclaimed) &&
    (value.createdAt === undefined || Number.isFinite(value.createdAt));
}

function isValidRuleRecord(value: unknown): boolean {
  return isRecord(value) && typeof value.id === "string" && typeof value.text === "string";
}

function validateSidecar(value: unknown): ParsedSidecar {
  if (!isRecord(value)) return { kind: "invalid", reason: "root-not-object" };
  if (value.schemaVersion !== undefined) {
    if (typeof value.schemaVersion !== "number" || !Number.isInteger(value.schemaVersion)) {
      return { kind: "invalid", reason: "invalid-schema-version" };
    }
    if (value.schemaVersion > SIDECAR_SCHEMA_VERSION) {
      return { kind: "newer", schemaVersion: value.schemaVersion };
    }
    if (value.schemaVersion !== SIDECAR_SCHEMA_VERSION) {
      return { kind: "invalid", reason: `unsupported-schema-version:${value.schemaVersion}` };
    }
  }
  if (value.messageRefs !== undefined) {
    if (!isRecord(value.messageRefs) || !isStringRecord(value.messageRefs.byRaw) || !isStringRecord(value.messageRefs.byRef)) {
      return { kind: "invalid", reason: "messageRefs-invalid" };
    }
  }
  if (value.tokenSnapshot !== undefined && !isNumberRecord(value.tokenSnapshot)) {
    return { kind: "invalid", reason: "tokenSnapshot-invalid" };
  }
  if (value.nudge !== undefined && !isRecord(value.nudge)) return { kind: "invalid", reason: "nudge-invalid" };
  if (value.stats !== undefined && !isRecord(value.stats)) return { kind: "invalid", reason: "stats-invalid" };
  if (value.absorbed !== undefined && (!Array.isArray(value.absorbed) || !value.absorbed.every(isValidAbsorbRecord))) {
    return { kind: "invalid", reason: "absorbed-invalid" };
  }
  if (value.rules !== undefined && (!Array.isArray(value.rules) || !value.rules.every(isValidRuleRecord))) {
    return { kind: "invalid", reason: "rules-invalid" };
  }
  if (value.terminalStreak !== undefined && !isNonNegativeInteger(value.terminalStreak)) {
    return { kind: "invalid", reason: "terminalStreak-invalid" };
  }
  for (const key of ["nextRuleId", "nextBlockId", "nextRunId"] as const) {
    const cursor = value[key];
    if (cursor !== undefined && (!isNonNegativeInteger(cursor) || cursor < 1)) {
      return { kind: "invalid", reason: `${key}-invalid` };
    }
  }
  if (!Array.isArray(value.blocks)) return { kind: "invalid", reason: "blocks-not-array" };
  for (let i = 0; i < value.blocks.length; i++) {
    if (!isValidBlock(value.blocks[i])) return { kind: "invalid", reason: `bad-block:${i}` };
  }
  return { kind: "valid", parsed: value as unknown as SidecarParsed };
}

function hashBytes(value: Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

function hashBody(value: string): string {
  return hashBytes(Buffer.from(value, "utf8"));
}

async function readFileWithSnapshot(file: string): Promise<{ buffer: Buffer; snapshot: FileSnapshot } | null> {
  let handle: Awaited<ReturnType<typeof fs.open>>;
  try {
    handle = await fs.open(file, "r");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw e;
  }
  try {
    const st = await handle.stat({ bigint: true });
    const buffer = await handle.readFile();
    return {
      buffer,
      snapshot: { hash: hashBytes(buffer), dev: st.dev.toString(), ino: st.ino.toString() },
    };
  } finally {
    await handle.close().catch(() => undefined);
  }
}

async function currentSnapshot(file: string): Promise<FileSnapshot | null> {
  return (await readFileWithSnapshot(file))?.snapshot ?? null;
}

function sameSnapshot(a: FileSnapshot | null, b: FileSnapshot | null): boolean {
  if (!a || !b) return a === b;
  return a.hash === b.hash && a.dev === b.dev && a.ino === b.ino;
}

async function readSidecarFile(file: string): Promise<SidecarRead> {
  let read: { buffer: Buffer; snapshot: FileSnapshot } | null;
  try {
    read = await readFileWithSnapshot(file);
  } catch (e) {
    return { kind: "read-error", error: e instanceof Error ? e.message : String(e) };
  }
  if (!read) return { kind: "missing" };
  let value: unknown;
  try {
    value = JSON.parse(read.buffer.toString("utf8"));
  } catch (e) {
    return { kind: "parse-error", error: e instanceof Error ? e.message : String(e) };
  }
  const parsed = validateSidecar(value);
  if (parsed.kind === "valid") return { kind: "valid", parsed: parsed.parsed, snapshot: read.snapshot };
  return parsed;
}

export async function readParentSessionPath(sessionFile: string): Promise<string | undefined> {
  try {
    const handle = await fs.open(sessionFile, "r");
    try {
      const buf = Buffer.alloc(65536);
      const { bytesRead } = await handle.read(buf, 0, buf.length, 0);
      if (bytesRead === 0) return undefined;
      const firstLine = buf.subarray(0, bytesRead).toString("utf8").split("\n")[0] ?? "";
      if (!firstLine.startsWith("{")) return undefined;
      const header = JSON.parse(firstLine);
      return typeof header.parentSession === "string" ? header.parentSession : undefined;
    } finally {
      await handle.close();
    }
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code !== "ENOENT") {
      logWarn("state", { event: "read-parent-header-failed", file: sessionFile, error: e instanceof Error ? e.message : String(e) });
    }
    return undefined;
  }
}

function cacheKey(sessionFile: string | undefined, sessionId: string): string {
  return sessionFile ? `file:${sessionFile}` : `session:${sessionId}`;
}

export class SessionStateStore {
  private cache = new Map<string, StateCacheSlot>();
  private prunedCallIds = new Map<string, string[]>();
  private writes = new Map<string, Promise<void>>();
  private lastWritten = new Map<string, string>();
  private observed = new Map<string, FileSnapshot | null>();
  private protectedFiles = new Map<string, string>();
  private warned = new Set<string>();
  private tmpSeq = 0;

  private warnOnce(file: string, event: string, fields: Record<string, unknown> = {}): void {
    const key = `${event}:${file}`;
    if (this.warned.has(key)) return;
    this.warned.add(key);
    logWarn("state", { event, file, ...fields });
  }

  async load(sessionFile: string | undefined, sessionId: string): Promise<CompressionState> {
    const file = stateFileFor(sessionFile);
    const key = cacheKey(sessionFile, sessionId);
    const cached = this.cache.get(key);
    if (cached) return cached.state;
    let state = createInitialState();
    let activePack: string | undefined;
    let extras: Record<string, unknown> | undefined;
    let pruned: string[] = [];
    let canInherit = true;
    if (file) {
      const read = await readSidecarFile(file);
      if (read.kind === "missing") {
        this.protectedFiles.delete(file);
        this.observed.set(file, null);
      } else if (read.kind === "valid") {
        this.protectedFiles.delete(file);
        this.observed.set(file, read.snapshot);
        state = mergeInitialState(read.parsed);
        if (typeof read.parsed.activePack === "string" && read.parsed.activePack) activePack = read.parsed.activePack;
        extras = sidecarExtras(read.parsed as unknown as Record<string, unknown>);
        pruned = readPrunedCallIds(read.parsed.prunedToolCallIds);
      } else {
        canInherit = false;
        this.protectedFiles.set(file, read.kind);
        if (read.kind === "newer") {
          this.warnOnce(file, "schema-newer", { schemaVersion: read.schemaVersion, known: SIDECAR_SCHEMA_VERSION });
        } else if (read.kind === "parse-error" || read.kind === "read-error") {
          this.warnOnce(file, "load-failed", { error: read.error });
        } else {
          this.warnOnce(file, "invalid-structure", { reason: read.reason });
        }
      }
      // Inherit from parent when own state has no compression blocks.
      // Covers two cases: (1) ENOENT — file doesn't exist yet (new clone);
      // (2) empty blocks — file exists but was poisoned by a pre-fix resume
      // that saved createInitialState() before inheritance was added.
      if (canInherit && state.blocks.length === 0 && !state.emergencyTruncateLatch?.length && sessionFile) {
        const parentState = await this.tryLoadParentState(sessionFile);
        if (parentState) state = parentState;
      }
    }
    this.cache.set(key, { state, activePack, extras });
    this.prunedCallIds.set(key, pruned);
    return state;
  }

  getPrunedCallIds(sessionFile: string | undefined, sessionId: string): string[] {
    return [...(this.prunedCallIds.get(cacheKey(sessionFile, sessionId)) ?? [])];
  }

  async addPrunedCallIds(
    state: CompressionState,
    ids: readonly string[],
    sessionFile: string | undefined,
    sessionId: string,
  ): Promise<string[]> {
    const key = cacheKey(sessionFile, sessionId);
    const existing = this.prunedCallIds.get(key) ?? [];
    const seen = new Set(existing);
    const merged = existing.slice();
    for (const id of ids) {
      if (typeof id !== "string" || id.length === 0 || seen.has(id)) continue;
      seen.add(id);
      merged.push(id);
    }
    if (merged.length === existing.length) return [...existing];
    this.prunedCallIds.set(key, merged);
    await this.save(state, sessionFile, sessionId);
    return [...merged];
  }

  /** Stamp the effective prompt pack for the live session (audit trail:
   *  persisted into the sidecar on the next save). */
  setActivePack(sessionFile: string | undefined, sessionId: string, activePack: string): void {
    const key = cacheKey(sessionFile, sessionId);
    const slot = this.cache.get(key);
    if (slot) this.cache.set(key, { ...slot, activePack });
  }

  getActivePack(sessionFile: string | undefined, sessionId: string): string | undefined {
    return this.cache.get(cacheKey(sessionFile, sessionId))?.activePack;
  }

  async save(state: CompressionState, sessionFile: string | undefined, sessionId: string): Promise<void> {
    const file = stateFileFor(sessionFile);
    const key = cacheKey(sessionFile, sessionId);
    const prev = this.cache.get(key);
    const activePack = prev?.activePack;
    // Cache update is unconditional: file-less (in-memory) sessions have no
    // sidecar to persist, but their state must still survive across turns in
    // this process — otherwise every compress result is dropped and the model
    // re-compresses the same original context forever (issue #322).
    this.cache.set(key, { state, activePack, extras: prev?.extras });
    if (!file) return;
    if (this.protectedFiles.has(file)) return;
    const dir = path.dirname(file);
    // #368 contract headers last: state fields can never clobber them.
    const payload: Record<string, unknown> = {
      ...(prev?.extras ?? {}),
      ...state,
      schemaVersion: SIDECAR_SCHEMA_VERSION,
      producer: sidecarProducer(),
    };
    if (activePack) payload.activePack = activePack;
    const pruned = this.prunedCallIds.get(key);
    if (pruned && pruned.length > 0) payload.prunedToolCallIds = pruned;
    // Snapshot and enqueue before any await, so the file reflects call order
    // rather than the order in which earlier awaits happened to resolve.
    const body = JSON.stringify(payload);
    // Lean: writes to one sidecar are serialized and each uses its own temp
    // file. A shared `.acp-tmp-<name>` let two overlapping saves rename the
    // same temp twice (ENOENT) or publish a half-written file.
    const prevWrite = this.writes.get(file) ?? Promise.resolve();
    const write = prevWrite.then(async () => {
      const expected = this.observed.has(file) ? this.observed.get(file)! : null;
      const refuseExternalChange = async (): Promise<boolean> => {
        let current: FileSnapshot | null;
        try {
          current = await currentSnapshot(file);
        } catch (e) {
          logWarn("state", { event: "save-check-failed", file, error: e instanceof Error ? e.message : String(e) });
          return true;
        }
        if (sameSnapshot(current, expected)) return false;
        logWarn("state", {
          event: "external-change",
          file,
          expectedHash: expected?.hash ?? null,
          currentHash: current?.hash ?? null,
        });
        return true;
      };
      if (await refuseExternalChange()) return;
      if (this.lastWritten.get(file) === body) return;
      await fs.mkdir(dir, { recursive: true }).catch((e: unknown) => {
        logError("state", { event: "save-mkdir-failed", dir, error: e instanceof Error ? e.message : String(e) });
      });
      const tmp = path.join(dir, `.acp-tmp-${path.basename(file)}.${process.pid}.${++this.tmpSeq}`);
      try {
        await fs.writeFile(tmp, body, "utf8");
        if (await refuseExternalChange()) {
          await fs.rm(tmp, { force: true }).catch(() => undefined);
          return;
        }
        const tmpStat = await fs.stat(tmp, { bigint: true });
        await fs.rename(tmp, file);
        this.lastWritten.set(file, body);
        this.observed.set(file, { hash: hashBody(body), dev: tmpStat.dev.toString(), ino: tmpStat.ino.toString() });
      } catch (e) {
        logError("state", { event: "save-failed", file, error: e instanceof Error ? e.message : String(e) });
        await fs.rm(tmp, { force: true }).catch(() => undefined);
      }
    });
    this.writes.set(file, write);
    try {
      await write;
    } finally {
      if (this.writes.get(file) === write) this.writes.delete(file);
    }
  }

  invalidate(): void {
    this.cache.clear();
    this.prunedCallIds.clear();
    this.lastWritten.clear();
  }

  private async tryLoadParentState(sessionFile: string): Promise<CompressionState | undefined> {
    const MAX_CHAIN_DEPTH = 8;
    let current = sessionFile;
    for (let depth = 0; depth < MAX_CHAIN_DEPTH; depth++) {
      const parentJsonl = await readParentSessionPath(current);
      if (!parentJsonl) return undefined;
      const parentAcp = stateFileFor(parentJsonl);
      if (!parentAcp) return undefined;
      const read = await readSidecarFile(parentAcp);
      if (read.kind === "missing") {
        current = parentJsonl;
        continue;
      }
      if (read.kind === "valid") {
        if (read.parsed.blocks.length > 0 || readTruncationLatch(read.parsed.emergencyTruncateLatch).length > 0) {
          logInfo("state", { event: "inherited-parent-state", file: parentAcp, depth, blocks: read.parsed.blocks.length, tokensCompressed: read.parsed.stats?.tokensCompressed ?? 0 });
          return mergeInitialState(read.parsed);
        }
      } else if (read.kind === "newer") {
        this.warnOnce(parentAcp, "parent-schema-newer", { schemaVersion: read.schemaVersion, known: SIDECAR_SCHEMA_VERSION });
        return undefined;
      } else if (read.kind === "parse-error" || read.kind === "read-error") {
        this.warnOnce(parentAcp, "parent-state-load-failed", { error: read.error });
        return undefined;
      } else {
        this.warnOnce(parentAcp, "parent-invalid-structure", { reason: read.reason });
        return undefined;
      }
      current = parentJsonl;
    }
    logWarn("state", { event: "parent-chain-exhausted", file: sessionFile, maxDepth: MAX_CHAIN_DEPTH });
    return undefined;
  }
}

function readTruncationLatch(value: unknown): NonNullable<CompressionState["emergencyTruncateLatch"]> {
  if (!Array.isArray(value)) return [];
  return value.filter((entry): entry is NonNullable<CompressionState["emergencyTruncateLatch"]>[number] =>
    entry !== null && typeof entry === "object" && typeof entry.ref === "string" &&
    (entry.fingerprint === undefined ||
      (typeof entry.fingerprint === "string" && /^[a-f0-9]{64}$/.test(entry.fingerprint))) &&
    typeof entry.text === "string" && entry.text.includes("[truncated for context space]"),
  ).slice(-64);
}

function readPrunedCallIds(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const id of value) {
    if (typeof id !== "string" || id.length === 0 || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

function mergeInitialState(parsed: CompressionState): CompressionState {
  const fresh = createInitialState();
  return {
    blocks: parsed.blocks ?? fresh.blocks,
    messageRefs: parsed.messageRefs ?? fresh.messageRefs,
    tokenSnapshot: parsed.tokenSnapshot ?? fresh.tokenSnapshot,
    nudge: { ...fresh.nudge, ...(parsed.nudge ?? {}) },
    stats: { ...fresh.stats, ...(parsed.stats ?? {}) },
    absorbed: parsed.absorbed ?? fresh.absorbed,
    rules: parsed.rules ?? fresh.rules,
    nextRuleId: parsed.nextRuleId ?? fresh.nextRuleId,
    ...(parsed.terminalStreak !== undefined ? { terminalStreak: parsed.terminalStreak } : {}),
    emergencyTruncateLatch: readTruncationLatch(parsed.emergencyTruncateLatch),
    nextBlockId: parsed.nextBlockId ?? fresh.nextBlockId,
    nextRunId: parsed.nextRunId ?? fresh.nextRunId,
  };
}
