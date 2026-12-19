import { expect, test } from "nsh/test";
import { fileChip } from "./Attachments";
import { createComposerState } from "./state";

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

test("T139a T125②: a file reference picked onto unchanged text while a send is out keeps the draft and the reference when that send succeeds", () => {
  const state = createComposerState();
  state.setDraft("m:s", "@notes ");
  const gen = state.draftGen("m:s");
  state.setChips("m:s", [fileChip("notes")]);
  expect(state.draft("m:s")).toBe("@notes ");
  state.clearDraftIf("m:s", gen);
  expect([state.draft("m:s"), state.chips("m:s").map((c) => c.name)]).toEqual(["@notes ", ["notes"]]);
});

test("T139a T125③: pruning a session drops its draft generation with the draft", () => {
  const state = createComposerState();
  state.setDraft("m:a", "x");
  state.setDraft("m:b", "y");
  state.prunePrefix("m:", new Set(["m:b"]));
  expect([state.draftGen("m:a"), state.draftGen("m:b") > 0]).toEqual([0, true]);
});
