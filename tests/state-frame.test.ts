import { test } from "node:test";
import assert from "node:assert/strict";
import {
  extractStateFrame,
  findLatestStateFrame,
  normalizeStateFrameIdentity,
  shouldEmitStateFrame,
} from "../src/state-frame.js";

const frame = (lines: string[]) => `[ACP-STATE]\n${lines.join("\n")}`;

test("normalizeStateFrameIdentity: elapsed changes keep the same identity", () => {
  const a = frame(["turn 4 | running | job 17 | 'build' | 3/10 | 5s"]);
  const b = frame(["turn 4 | running | job 17 | 'build' | 3/10 | 12m"]);
  const c = frame(["turn 4 | running | job 17 | 'build' | 3/10 | 2h"]);
  assert.equal(normalizeStateFrameIdentity(a), normalizeStateFrameIdentity(b));
  assert.equal(normalizeStateFrameIdentity(b), normalizeStateFrameIdentity(c));

  const d = frame(["turn 4 | running", "  job 17 | 'build'", "  progress 3/10 5s"]);
  const e = frame(["turn 4 | running", "  job 17 | 'build'", "  progress 3/10 12m"]);
  assert.equal(normalizeStateFrameIdentity(d), normalizeStateFrameIdentity(e));
});

test("normalizeStateFrameIdentity: status, exit code, id, label, progress, and line order all matter", () => {
  const base = frame(["turn 4 | running | exit 0 | job 17 | 'build' | 3/10 | 5s"]);
  const variants = [
    frame(["turn 4 | done | exit 0 | job 17 | 'build' | 3/10 | 5s"]),
    frame(["turn 4 | running | exit 1 | job 17 | 'build' | 3/10 | 5s"]),
    frame(["turn 4 | running | exit 0 | job 18 | 'build' | 3/10 | 5s"]),
    frame(["turn 4 | running | exit 0 | job 17 | 'test' | 3/10 | 5s"]),
    frame(["turn 4 | running | exit 0 | job 17 | 'build' | 4/10 | 5s"]),
    frame(["turn 5 | running | exit 0 | job 17 | 'build' | 3/10 | 5s"]),
    `[ACP-STATE]\nprogress 3/10 5s\nturn 4 | running | exit 0 | job 17 | 'build'`,
  ];
  const baseId = normalizeStateFrameIdentity(base);
  for (const variant of variants) {
    assert.notEqual(normalizeStateFrameIdentity(variant), baseId);
  }
});

test("normalizeStateFrameIdentity: elapsed-like text in quoted labels is preserved", () => {
  const a = frame(["turn 4 | running | job 17 | 'wait 5s then 2h' | 0/1 | 5s"]);
  const b = frame(["turn 4 | running | job 17 | 'wait 5s then 2h' | 0/1 | 12m"]);
  assert.equal(normalizeStateFrameIdentity(a), normalizeStateFrameIdentity(b));
  assert.match(normalizeStateFrameIdentity(a), /'wait 5s then 2h'/);

  const c = frame(["turn 4 | running | job 17 | 'timeout 5s' | 0/1 | 5s"]);
  const d = frame(["turn 4 | running | job 17 | 'timeout 12m' | 0/1 | 5s"]);
  assert.notEqual(normalizeStateFrameIdentity(c), normalizeStateFrameIdentity(d));
  assert.match(normalizeStateFrameIdentity(c), /'timeout 5s'/);
});

test("normalizeStateFrameIdentity: identifier and turn-timestamp text is not mistaken for elapsed", () => {
  const text = frame(["turn 12:30 | running | job-5s | path/a20s | 'x' | 5s"]);
  assert.equal(normalizeStateFrameIdentity(text), frame(["turn 12:30 | running | job-5s | path/a20s | 'x' |"]));
});

test("extractStateFrame/findLatestStateFrame: ignore non-state-frame text and pick the newest frame", () => {
  assert.equal(extractStateFrame("plain message 5s"), undefined);
  assert.equal(findLatestStateFrame([]), undefined);
  assert.equal(findLatestStateFrame(["hello", "still not a frame 12m"]), undefined);

  const older = frame(["turn 1 | running | job 1 | 'a' | 0/1 | 5s"]);
  const newer = frame(["turn 2 | done | job 1 | 'a' | 1/1 | 9s"]);
  assert.equal(
    findLatestStateFrame([older, "assistant chatter", `prefix ${newer}`]),
    newer,
  );
});

test("shouldEmitStateFrame: emits with no previous frame, skips equal identity, emits on change", () => {
  const current = frame(["turn 2 | running | job 3 | 'build' | 4/9 | 5s"]);
  assert.equal(shouldEmitStateFrame(current, []), true);
  assert.equal(shouldEmitStateFrame(current, ["non-frame only"]), true);

  const sameIdentity = frame(["turn 2 | running | job 3 | 'build' | 4/9 | 2h"]);
  assert.equal(shouldEmitStateFrame(sameIdentity, [current]), false);

  const changed = frame(["turn 2 | running | job 3 | 'build' | 5/9 | 5s"]);
  assert.equal(shouldEmitStateFrame(changed, [current]), true);
  assert.equal(shouldEmitStateFrame(changed, [current, "not a frame"]), true);
});

test("shouldEmitStateFrame: non-state-frame candidate is never emitted", () => {
  assert.equal(shouldEmitStateFrame("ordinary text 5s", []), false);
  assert.equal(shouldEmitStateFrame("ordinary text", [frame(["turn 1 | running"])]), false);
});
