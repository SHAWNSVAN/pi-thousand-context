import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext, RegisteredCommand } from "@earendil-works/pi-coding-agent";
import type { CompressibleRange } from "acp-kernel";
import { viableRanges } from "acp-kernel";
import type { AcpRuntime } from "./runtime.js";
import { displayTokenCount, adjustedTokenCount, measureTurnInputs } from "./tokens.js";
import { extractText } from "./messages.js";
import { logInfo, logWarn } from "./log.js";

export const MANUAL_PRUNE_CUSTOM_TYPE = "acp-manual-prune";

interface RangeSpan {
  startId: string;
  endId: string;
}

interface ManualPruneRun {
  expected: RangeSpan[];
}

interface RangeResultDetails {
  acpFolded?: {
    ranges?: Array<{ startId?: unknown; endId?: unknown }>;
  };
}

type CommandOptions = Omit<RegisteredCommand, "name" | "sourceInfo">;

function spanKey(span: RangeSpan): string {
  return `${span.startId}..${span.endId}`;
}

function formatSpan(span: RangeSpan): string {
  return `${span.startId}–${span.endId}`;
}

export function manualPrunePrompt(ranges: CompressibleRange[]): string {
  const lines = ranges.map(
    (range, index) => `${index + 1}. startId="${range.startRef}" endId="${range.endRef}" (${range.count} 条消息, ${range.tokens} tokens)`,
  );
  return [
    `[ACP 手动压缩] 请压缩以下全部 ${ranges.length} 个区间。`,
    "请对每段分别写一条自包含摘要（保留路径、签名、错误与决策），然后通过一次 compress 调用提交：content 数组中每个元素对应一个区间，startId/endId 必须与下列完全一致。不要遗漏任何区间，不要调用其他工具，不要重试。",
    "",
    ...lines,
  ].join("\n");
}

async function manualPruneRanges(runtime: AcpRuntime, ctx: ExtensionCommandContext): Promise<CompressibleRange[]> {
  const { state, coreMessages, entries } = await runtime.stateFor(ctx);
  const measurement = measureTurnInputs(runtime, ctx, { state, coreMessages, entries });
  const { config, imageTokens, fixedTokens, sentTokens } = measurement;
  const viewTokens = adjustedTokenCount(runtime.core, coreMessages, state, config, sentTokens, imageTokens, fixedTokens);
  const turn = runtime.core.processTurn({
    messages: coreMessages,
    state: structuredClone(state),
    config,
    tokenCount: displayTokenCount(viewTokens, measurement),
  });
  return viableRanges(turn.nudge?.compressibleRanges ?? []);
}

export function createManualPruneCommand(runtime: AcpRuntime, pi?: ExtensionAPI): { name: string; options: CommandOptions } {
  const runs = new Map<string, ManualPruneRun>();

  const safeSid = (ctx: ExtensionContext): string | undefined => {
    try {
      return ctx.sessionManager.getSessionId();
    } catch {
      return undefined;
    }
  };

  const disarmRun = (sid: string | undefined): void => {
    if (!sid) return;
    runs.delete(sid);
    runtime.disarmCompress(sid);
  };

  const finishRun = (ctx: ExtensionContext): void => {
    const sid = safeSid(ctx);
    if (!sid) return;
    const run = runs.get(sid);
    if (!run) return;
    const missing = run.expected.map(formatSpan).join("、");
    ctx.ui.notify(`压缩漏段：未收到 compress 提交，缺少 ${run.expected.length} 个区间（${missing}）。`, "warning");
    logInfo("manual-prune", { sid, event: "end-without-result", missing: run.expected.length });
    disarmRun(sid);
  };

  if (pi && typeof pi.on === "function") {
    pi.on("tool_result", (event, ctx) => {
      if (event.toolName !== "compress") return;
      const sid = safeSid(ctx);
      if (!sid) return;
      const run = runs.get(sid);
      if (!run) return;

      const folded = (event.details as RangeResultDetails | undefined)?.acpFolded?.ranges;
      const actual = Array.isArray(folded)
        ? folded.filter((range): range is { startId: string; endId: string } =>
            typeof range?.startId === "string" && typeof range?.endId === "string")
        : [];
      const text = extractText(event.content);

      if (event.isError || actual.length === 0) {
        const reason = text.trim().split("\n")[0]?.slice(0, 240) || "compress 未返回写入记录";
        ctx.ui.notify(`压缩被拒绝：${reason}`, "warning");
        logInfo("manual-prune", { sid, event: "refused", reason });
      } else {
        const actualKeys = new Set(actual.map((range) => spanKey(range)));
        const missing = run.expected.filter((span) => !actualKeys.has(spanKey(span)));
        if (missing.length > 0) {
          ctx.ui.notify(
            `压缩漏段：${missing.length}/${run.expected.length} 个区间未写入压缩记录（${missing.map(formatSpan).join("、")}）。`,
            "warning",
          );
          logInfo("manual-prune", { sid, event: "missing", missing: missing.map(formatSpan) });
        } else {
          ctx.ui.notify(`压缩成功：${run.expected.length} 个区间已写入压缩记录。`);
          logInfo("manual-prune", { sid, event: "success", ranges: run.expected.length });
        }
      }
      disarmRun(sid);
    });

    pi.on("agent_end", (_event, ctx) => finishRun(ctx));
    pi.on("session_shutdown", (_event, ctx) => {
      const sid = safeSid(ctx);
      if (sid) disarmRun(sid);
    });
  }

  return {
    name: "acp-prune",
    options: {
      description: "Manually compress all current kernel-recommended ranges in one turn. Usage: /acp-prune compress",
      handler: async (args: string, ctx: ExtensionCommandContext) => {
        const arg = typeof args === "string" ? args.trim() : "";
        if (arg !== "compress") {
          ctx.ui.notify("用法：/acp-prune compress（不需要范围或摘要参数）");
          return;
        }
        let sid: string | undefined;
        try {
          sid = safeSid(ctx);
          if (!sid) throw new Error("session id unavailable");
          const ranges = await manualPruneRanges(runtime, ctx);
          if (ranges.length === 0) {
            ctx.ui.notify("无可压内容");
            return;
          }
          if (!pi || typeof pi.sendMessage !== "function") {
            throw new Error("host sendMessage unavailable");
          }
          const expected = ranges.map((range) => ({ startId: range.startRef, endId: range.endRef }));
          runs.set(sid, { expected });
          runtime.armCompress(sid);
          try {
            pi.sendMessage(
              { customType: MANUAL_PRUNE_CUSTOM_TYPE, content: manualPrunePrompt(ranges), display: true },
              { triggerTurn: true },
            );
          } catch (e) {
            disarmRun(sid);
            throw e;
          }
          logInfo("manual-prune", { sid, event: "start", ranges: ranges.length });
          if (typeof ctx.waitForIdle === "function") {
            try {
              await ctx.waitForIdle();
            } catch (e) {
              logWarn("manual-prune", { sid, event: "wait-failed", error: e instanceof Error ? e.message : String(e) });
            }
            finishRun(ctx);
          }
        } catch (e) {
          disarmRun(sid);
          ctx.ui.notify(`压缩失败：${e instanceof Error ? e.message : String(e)}`, "error");
        }
      },
    },
  };
}
