export const STATE_FRAME_MARKER = "[ACP-STATE]";

const QUOTES = new Set(["'", '"', "`"]);
const ELAPSED_TOKEN = /(?<![A-Za-z0-9_./:-])\d+[smh](?![A-Za-z0-9_./:-])/g;
const HORIZONTAL_SPACE = /[ \t]/;

function stripElapsedFromUnquoted(segment: string): string {
  ELAPSED_TOKEN.lastIndex = 0;
  let out = "";
  let last = 0;
  for (let match = ELAPSED_TOKEN.exec(segment); match !== null; match = ELAPSED_TOKEN.exec(segment)) {
    const start = match.index;
    const end = start + match[0].length;
    out += segment.slice(last, start);
    if (out.length > 0 && HORIZONTAL_SPACE.test(out[out.length - 1]!)) {
      out = out.slice(0, -1);
      last = end;
    } else if (end < segment.length && HORIZONTAL_SPACE.test(segment[end]!)) {
      last = end + 1;
    } else {
      last = end;
    }
  }
  return out + segment.slice(last);
}

export function normalizeStateFrameIdentity(frameText: string): string {
  let out = "";
  let unquotedStart = 0;
  let i = 0;
  while (i < frameText.length) {
    const ch = frameText[i]!;
    if (!QUOTES.has(ch)) {
      i++;
      continue;
    }
    out += stripElapsedFromUnquoted(frameText.slice(unquotedStart, i));
    const quoteStart = i++;
    while (i < frameText.length) {
      if (frameText[i] === "\\") {
        i += 2;
        continue;
      }
      if (frameText[i] === ch) {
        i++;
        break;
      }
      i++;
    }
    out += frameText.slice(quoteStart, i);
    unquotedStart = i;
  }
  out += stripElapsedFromUnquoted(frameText.slice(unquotedStart));
  return out;
}

export function extractStateFrame(text: string): string | undefined {
  const index = text.lastIndexOf(STATE_FRAME_MARKER);
  return index === -1 ? undefined : text.slice(index);
}

export function findLatestStateFrame(visibleTexts: readonly string[]): string | undefined {
  for (let i = visibleTexts.length - 1; i >= 0; i--) {
    const frame = extractStateFrame(visibleTexts[i]!);
    if (frame !== undefined) return frame;
  }
  return undefined;
}

export function shouldEmitStateFrame(frameText: string, visibleTexts: readonly string[]): boolean {
  const candidate = extractStateFrame(frameText);
  if (candidate === undefined) return false;
  const previous = findLatestStateFrame(visibleTexts);
  if (previous === undefined) return true;
  return normalizeStateFrameIdentity(candidate) !== normalizeStateFrameIdentity(previous);
}
