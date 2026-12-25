import { effect } from "nsh";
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

test("T207: a stored draft holds the files its text names, an older plain one is read as text, and deleting the word drops the reference from storage", async () => {
  const disk = new Map<string, string>([["draft:m:old", "plain @a"]]);
  const store = { getItem: async (k: string) => disk.get(k) ?? null, setItem: async (k: string, v: string) => void disk.set(k, v), removeItem: async (k: string) => void disk.delete(k), keys: async () => [...disk.keys()] };
  const open = async () => {
    const state = createComposerState({ store, machine: () => "m" });
    await new Promise((r) => setTimeout(r, 5));
    for (const k of ["m:old", "m:s"]) state.restore(k);
    return state;
  };
  const files = (s: Awaited<ReturnType<typeof open>>, k: string) => s.chips(k).map((c) => c.name);
  const first = await open();
  expect([first.draft("m:old"), files(first, "m:old")]).toEqual(["plain @a", []]);
  first.setDraft("m:s", "@a @b ");
  first.setChips("m:s", [fileChip("a"), fileChip("b")]);
  await first.flushAll();
  const second = await open();
  expect([second.draft("m:s"), files(second, "m:s")]).toEqual(["@a @b ", ["a", "b"]]);
  second.setDraft("m:s", "@b ");
  await second.flushAll();
  expect(files(await open(), "m:s")).toEqual(["b"]);
  second.setDraft("m:s", "b");
  await second.flushAll();
  expect(disk.get("draft:m:s")).toBe("b");
});

test("T207: what prunes drafts when the session lists change does not run again on typing", () => {
  const state = createComposerState();
  let runs = 0;
  effect(() => {
    runs++;
    state.prunePrefix("m:", new Set(["m:s"]));
  });
  for (const text of ["a", "ab", "abc"]) state.setDraft("m:s", text);
  expect([runs, state.draft("m:s")]).toEqual([1, "abc"]);
});

test("words quoted before the stored drafts are read go under the stored draft, files included, and are stored with it; into the session they were quoted in, whichever is open; and nowhere once it is gone", async () => {
  const disk = new Map<string, string>([["draft:m:s", "\u001f" + JSON.stringify({ text: "see @a", files: ["a"] })], ["draft:m:t", "other"], ["draft:m:gone", "old"]]);
  let open!: () => void;
  const gate = new Promise<void>((done) => (open = done));
  const store = { getItem: async (k: string) => disk.get(k) ?? null, setItem: async (k: string, v: string) => void disk.set(k, v), removeItem: async (k: string) => void disk.delete(k), keys: async () => (await gate, [...disk.keys()]) };
  const state = createComposerState({ store, machine: () => "m" });
  const add = (draft: string) => `${draft} > q`;
  const all = [state.append("m:s", add), state.append("m:s", add), state.append("m:gone", add)];
  state.restore("m:t");
  expect([state.draft("m:s"), state.picking("m:s")]).toEqual(["", true]);
  state.prunePrefix("m:", new Set(["m:s", "m:t"]));
  open();
  await Promise.all(all);
  state.restore("m:t");
  expect([state.draft("m:s"), state.chips("m:s").map((c) => c.name), state.draft("m:t"), state.draft("m:gone"), state.picking("m:s")]).toEqual(["see @a > q > q", ["a"], "other", "", false]);
  await state.flushAll();
  expect(["draft:m:s", "draft:m:t", "draft:m:gone"].map((k) => disk.get(k))).toEqual(["\u001f" + JSON.stringify({ text: "see @a > q > q", files: ["a"] }), "other", undefined]);
  await state.append("m:s", add);
  expect(state.draft("m:s")).toBe("see @a > q > q > q");
});
