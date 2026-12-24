import { expect, test } from "nsh/test";
import { mentioned, mention, trigger } from "./Suggest";

const LETTERS = ["a", " ", "@", "/"];
const PICKED = [[], ["a"], ["a/"], ["a a"], ["a", "a a"], ["a/", "a/a"], ["@a", "a @a"], [" @a", " @"]] as const;
const space = (c: string | undefined) => c === undefined || c === " ";

/** Every word the text writes for a picked path, longest paths first, none over another: found by trying each place. */
function written(text: string, paths: readonly string[]) {
  const out: { path: string; start: number; end: number }[] = [];
  for (const path of [...paths].sort((x, y) => y.length - x.length))
    for (let start = 0; start < text.length; start++) {
      const end = start + 1 + path.length;
      const here = text.slice(start, end) === `@${path}` && end <= text.length && space(text[start - 1]) && (path.endsWith("/") || space(text[end]));
      if (here && !out.some((o) => o.start < end && start < o.end)) out.push({ path, start, end });
    }
  return out;
}
const wordEnd = (text: string, from: number) => {
  while (!space(text[from])) from++;
  return from;
};

test("I79 exhaustive: in every text of up to 6 of `a`, space, `@` and `/`, for every caret and set of picked paths, the menu's word is the picked path the caret is in with what follows it, else the `@` word it ends, else the text after a leading `/`; the picked paths still named are those written; and a pick again writes the path in its word's place", async () => {
  let cases = 0;
  const texts = [""];
  for (let from = 0, length = 1; length <= 6; length++) {
    const until = texts.length;
    for (; from < until; from++) for (const c of LETTERS) texts.push(texts[from] + c);
  }
  expect(texts.length).toBe(5_461);
  for (const [n, text] of texts.entries()) {
    if (n % 100 === 0) await new Promise((done) => setTimeout(done, 0));
    for (const paths of PICKED) {
      const words = written(text, paths);
      const at = JSON.stringify([text, paths]);
      const named = paths.filter((p) => words.some((w) => w.path === p));
      if (JSON.stringify(mentioned(text, paths)) !== JSON.stringify(named)) expect([at, mentioned(text, paths)]).toEqual([at, named]);
      for (let caret = 0; caret <= text.length; caret++) {
        cases++;
        const inside = words.find((w) => w.start < caret && caret <= wordEnd(text, w.end));
        let start = caret;
        while (start > 0 && text[start - 1] !== " ") start--;
        const want = inside
          ? { kind: "file", query: text.slice(inside.start + 1, caret), start: inside.start, end: wordEnd(text, inside.end) }
          : text[start] === "@" && start < caret
            ? { kind: "file", query: text.slice(start + 1, caret), start, end: wordEnd(text, caret) }
            : text.startsWith("/")
              ? { kind: "command", query: text.slice(1), start: 0, end: text.length }
              : null;
        const got = trigger(text, caret, paths);
        if (JSON.stringify(got) !== JSON.stringify(want)) expect([at, caret, got]).toEqual([at, caret, want]);
        if (want?.kind !== "file") continue;
        const tail = text.slice(want.end);
        const out = mention(text, got!, "a a").text;
        const wrote = `${text.slice(0, want.start)}@a a${tail.startsWith(" ") ? "" : " "}${tail}`;
        if (out !== wrote) expect([at, caret, out]).toEqual([at, caret, wrote]);
      }
    }
  }
  expect(cases).toBe(291_272);
}, 120_000);
