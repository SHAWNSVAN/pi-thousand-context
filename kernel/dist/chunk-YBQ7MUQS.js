// src/tokenize.ts
import { createRequire } from "module";
var require2 = createRequire(import.meta.url);
function defaultCountTokens(text) {
  if (!text) return 0;
  const cjk = text.match(/[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/g);
  const cjkCount = cjk?.length ?? 0;
  return cjkCount + Math.ceil((text.length - cjkCount) / 4);
}
function thinkingTokenValue(thinking) {
  return typeof thinking === "number" && Number.isFinite(thinking) && thinking > 0 ? thinking : 0;
}
function countMessageTokens(message, countTokens = defaultCountTokens) {
  return countTokens(message.text ?? "") + thinkingTokenValue(message.thinkingTokens);
}
function estimateTokensFast(text) {
  if (!text) return 0;
  return Math.ceil(text.length / 4);
}
var BPE_SIZE_GUARD = 1e5;
function createBpeTokenizer() {
  try {
    const mod = require2("@anthropic-ai/tokenizer");
    const bpeCount = mod.countTokens ?? mod.default?.countTokens;
    if (typeof bpeCount !== "function") return defaultCountTokens;
    return (text) => {
      if (text.length > BPE_SIZE_GUARD) return defaultCountTokens(text);
      try {
        return bpeCount(text);
      } catch {
        return defaultCountTokens(text);
      }
    };
  } catch {
    return defaultCountTokens;
  }
}

export {
  defaultCountTokens,
  thinkingTokenValue,
  countMessageTokens,
  estimateTokensFast,
  createBpeTokenizer
};
//# sourceMappingURL=chunk-YBQ7MUQS.js.map