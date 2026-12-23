import { expect, test } from "nsh/test";
import { forAll, type Rng } from "../prop";
import { fileChip } from "./Attachments";
import { createComposerState } from "./state";

const MARK = "\u001f";
const PIECES = [MARK, "{", "}", '"', ":", ",", "[", "]", "null", "7", '"text"', '"files"', '{"text":"a","files":[]}', '{"text":"a","files":[7]}', '{"text":7,"files":["b"]}', '{"files":["b"]}', "@a", " ", "\n", "\\", "日本", "\u{1F600}", "\ud800"];
const draw = (rng: Rng, max: number) => Array.from({ length: rng.int(0, max) }, () => rng.pick(PIECES)).join("");

function disk(at: Map<string, string>) {
  const store = { getItem: async (k: string) => at.get(k) ?? null, setItem: async (k: string, v: string) => void at.set(k, v), removeItem: async (k: string) => void at.delete(k), keys: async () => [...at.keys()] };
  return async () => {
    const state = createComposerState({ store, machine: () => "m" });
    for (let i = 0; i < 20; i++) await Promise.resolve();
    state.restore("m:s");
    return state;
  };
}
const read = (state: Awaited<ReturnType<ReturnType<typeof disk>>>) => [state.draft("m:s"), state.chips("m:s").map((c) => c.name)];

test("T207 property: a draft an older version stored as bare text reads back as that text, whatever it starts with", async () => {
  await forAll(1500, async (rng, log) => {
    const text = (rng.bool() ? MARK : "") + draw(rng, 5);
    log.push(JSON.stringify(text));
    expect(read(await disk(new Map([["draft:m:s", text]]))())).toEqual([text, []]);
  });
});

test("T207 property: any text and files stored now read back the same", async () => {
  await forAll(1500, async (rng, log) => {
    const text = (rng.bool() ? MARK : "") + draw(rng, 5) + "x";
    const files = [...new Set(Array.from({ length: rng.int(0, 3) }, () => `${draw(rng, 3)}f`))];
    log.push(JSON.stringify({ text, files }));
    const open = disk(new Map());
    const first = await open();
    first.setDraft("m:s", text);
    first.setChips("m:s", files.map(fileChip));
    await first.flushAll();
    expect(read(await open())).toEqual([text, files]);
  });
});
