import { expect, test } from "nsh/test";
import { createComposerState } from "./Composer";

test("a photo pick stops being live once its session is pruned, and other sessions' picks stay live", () => {
  const state = createComposerState();
  const a = state.beginPick("m:a");
  const b = state.beginPick("m:b");
  state.prunePrefix("m:", new Set(["m:b"]));
  expect(a.live()).toBe(false);
  expect(b.live()).toBe(true);
  a.end();
  b.end();
  const again = state.beginPick("m:a");
  expect(again.live()).toBe(true);
});
