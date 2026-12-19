import { expect, test } from "nsh/test";
import { forAll, type Rng } from "../prop";
import type { FileEntry } from "../protocol/FileEntry";
import type { Session } from "../protocol/Session";
import { recentCommands } from "./model";
import { marks, matchCommands, matchFiles, mention, mentioned, menuWord, slashOpen, spans, trigger } from "./Suggest";

const TEXT = ["a", "b", " ", "\n", "@", "/", ".", "é", "İ"];
const PATH = ["a", "B", "c", "/", ".", "+", "(", "[", "$", "^", "\\", "@", "é", "İ", "ß", "Σ"];
const draw = (rng: Rng, alphabet: readonly string[], max: number) => Array.from({ length: rng.int(0, max) }, () => rng.pick(alphabet)).join("");
const isSpace = (c: string | undefined) => c !== undefined && /\s/.test(c);

/** The "@" word around the caret, found by scanning instead of by pattern. */
function scan(text: string, caret: number) {
  let start = caret;
  while (start > 0 && !isSpace(text[start - 1])) start--;
  if (text[start] !== "@" || start === caret) return null;
  let end = caret;
  while (end < text.length && !isSpace(text[end])) end++;
  return { kind: "file", query: text.slice(start + 1, caret), start, end };
}

test("I79 trigger property: an @ word triggers at any caret that ends it, from the text's start or after a space, and the word runs on to the next space; else a text that starts with / is the command menu's query", async () => {
  await forAll(2000, (rng, log) => {
    const text = draw(rng, TEXT, 14);
    const caret = rng.int(0, text.length);
    log.push(JSON.stringify(text), String(caret));
    const want = scan(text, caret) ?? (text.startsWith("/") ? { kind: "command", query: text.slice(1), start: 0, end: text.length } : null);
    expect(trigger(text, caret)).toEqual(want);
  });
});

test("I79 pick property: a pick writes @path in the word's place and leaves the rest; a file gets one space and is named by the text, a folder keeps the menu on its whole path, spaces and @ included, as more is typed", async () => {
  await forAll(2000, (rng, log) => {
    const text = draw(rng, TEXT, 12);
    const caret = rng.int(0, text.length);
    const at = trigger(text, caret);
    if (!at || at.kind !== "file") return;
    const path = draw(rng, [...PATH.filter((c) => c !== "/"), " "], 6).trim() || "x";
    const value = rng.bool() ? `${path}/` : path;
    log.push(JSON.stringify(text), String(caret), JSON.stringify(value));
    const out = mention(text, at, value);
    const tail = text.slice(at.end);
    const dir = value.endsWith("/");
    for (let c = at.start + 1; c <= at.start + 1 + value.length; c++) {
      const again = trigger(out.text, c, [value]);
      expect([again?.start, again?.end]).toEqual([at.start, at.start + 1 + value.length]);
      expect(mention(out.text, again!, value).text).toBe(out.text);
    }
    expect(out.text).toBe(`${text.slice(0, at.start)}@${value}${dir || isSpace(tail[0]) ? "" : " "}${tail}`);
    if (dir) {
      expect(out.caret).toBe(at.start + 1 + value.length);
      const more = draw(rng, ["a", "b", "."], 3);
      const typed = out.text.slice(0, out.caret) + more + out.text.slice(out.caret);
      expect(trigger(typed, out.caret + more.length, [value])?.query).toBe(value + more);
    } else {
      expect(isSpace(out.text[out.caret - 1])).toBe(true);
      expect(trigger(out.text, out.caret)?.kind).not.toBe("file");
      expect(mentioned(out.text, [value])).toEqual([value]);
    }
  });
});

test("I79 named property: without spaces in paths, a file is named exactly by a word @file and a folder by a word starting @folder, the longest path a word fits taking it", async () => {
  await forAll(2000, (rng, log) => {
    const plain = PATH.filter((c) => c !== "/" && c !== "@");
    const paths = Array.from({ length: rng.int(1, 4) }, () => {
      const p = draw(rng, plain, 4) || "p";
      return rng.bool() ? `${p}/` : rng.bool() ? `${p}/${draw(rng, plain, 2) || "q"}` : p;
    });
    const words = Array.from({ length: rng.int(0, 6) }, () => (rng.bool() ? `@${rng.pick(paths)}${rng.bool() ? "" : rng.pick(plain)}` : draw(rng, PATH, 4)));
    const text = words.join(rng.pick([" ", "\n", "  "]));
    log.push(JSON.stringify(text), JSON.stringify(paths));
    const named = new Set<string>();
    for (const w of text.split(/\s+/)) {
      const fits = paths.filter((p) => (p.endsWith("/") ? w.startsWith(`@${p}`) : w === `@${p}`)).sort((x, y) => y.length - x.length);
      if (fits.length) named.add(fits[0]);
    }
    expect(mentioned(text, paths)).toEqual(paths.filter((p) => named.has(p)));
  });
});

test("I79 named property: a path inside a longer picked path's word is not named there", () => {
  expect(mentioned("@foo bar/", ["foo", "foo bar/"])).toEqual(["foo bar/"]);
  expect(mentioned("@foo bar.txt", ["foo", "foo bar.txt"])).toEqual(["foo bar.txt"]);
  expect(mentioned("@foo @foo bar.txt", ["foo", "foo bar.txt"])).toEqual(["foo", "foo bar.txt"]);
  expect(mentioned("@My Docs/a.txt x", ["My Docs/", "My Docs/a.txt"])).toEqual(["My Docs/a.txt"]);
  expect(mentioned("@a @b cd", ["b cd", "a @b"])).toEqual(["b cd"]);
});

test("T139a T125①: spans claims, longest path first, every whole @path word not already claimed, also where a skipped claim overlaps the next word", async () => {
  expect(mentioned("@z @a @a @a", ["z @a", "a @a"])).toEqual(["z @a", "a @a"]);
  expect(spans("@x @x @x", ["x @x", "x"]).map((s) => [s.path, s.start])).toEqual([["x @x", 0], ["x", 6]]);
  await forAll(400, (rng, log) => {
    const text = draw(rng, ["a", "b", " @", " ", "@", "/"], 12);
    const paths = Array.from({ length: rng.int(1, 3) }, () => draw(rng, ["a", "b", " @", "/"], 3)).filter((p) => p.length > 0);
    log.push(`text ${JSON.stringify(text)} paths ${JSON.stringify(paths)}`);
    const taken = new Set<number>();
    const want: { path: string; start: number; end: number }[] = [];
    for (const p of [...new Set(paths)].sort((x, y) => y.length - x.length)) {
      for (let a = 0; a + 1 + p.length <= text.length; a++) {
        const b = a + 1 + p.length;
        const whole = text.slice(a, b) === `@${p}` && (a === 0 || isSpace(text[a - 1])) && (p.endsWith("/") || b === text.length || isSpace(text[b]));
        if (!whole || taken.has(a) || taken.has(b - 1)) continue;
        for (let i = a; i < b; i++) taken.add(i);
        want.push({ path: p, start: a, end: b });
      }
    }
    expect(spans(text, paths)).toEqual(want);
  });
});

test("I79 named property: 100,000 copies of one path are named and searched in linear time", () => {
  const text = "@a ".repeat(100_000);
  const t0 = Date.now();
  expect(mentioned(text, ["a", "b/"])).toEqual(["a"]);
  expect(trigger(text, text.length - 1, ["a"])?.start).toBe(text.length - 3);
  expect(Date.now() - t0).toBeLessThan(2000);
});

test("I79 menu property: the menu's word is none while text is selected or for the word Escape closed, and another word of the same text still opens", async () => {
  await forAll(1000, (rng, log) => {
    const words = Array.from({ length: rng.int(2, 4) }, () => (rng.bool() ? `@${draw(rng, ["a", "b"], 2)}` : draw(rng, ["a", "b"], 3) || "a"));
    const text = words.join(" ");
    const caret = rng.int(0, text.length);
    const other = rng.int(0, text.length);
    log.push(JSON.stringify(text), String(caret), String(other));
    const open = trigger(text, caret);
    expect(menuWord(text, { start: caret, end: caret }, [], null)).toEqual(open);
    if (other !== caret) expect(menuWord(text, { start: Math.min(caret, other), end: Math.max(caret, other) }, [], null)).toBe(null);
    if (!open) return;
    const closed = { text, start: open.start };
    expect(menuWord(text, { start: caret, end: caret }, [], closed)).toBe(null);
    expect(menuWord(`${text}x`, { start: caret, end: caret }, [], closed)).toEqual(trigger(`${text}x`, caret));
    const there = trigger(text, other);
    expect(menuWord(text, { start: other, end: other }, [], closed)).toEqual(there && there.start !== open.start ? there : null);
  });
});

/** Core's tiers over the whole lower-cased path: the name or the path contains the query, or the path holds its characters in order. */
function coreMatches(path: string, query: string): boolean {
  const p = path.toLowerCase();
  const q = query.toLowerCase();
  if (p.includes(q)) return true;
  const rest = Array.from(p);
  let i = 0;
  return Array.from(q).every((c) => {
    while (i < rest.length && rest[i] !== c) i++;
    return i++ < rest.length;
  });
}

test("I79 marks property: rows match exactly when Core matches the whole lower-cased path; ranges are in order, apart and inside it, and in the file name when the query is; ASCII paths spell the query", async () => {
  await forAll(3000, (rng, log) => {
    const path = draw(rng, PATH, 10);
    const query = rng.bool() && path ? Array.from(path).slice(rng.int(0, path.length), rng.int(0, path.length + 1)).join("") : draw(rng, [...PATH, "i", "σ", "ς", "ss"], 3);
    log.push(JSON.stringify(path), JSON.stringify(query));
    const got = marks(path, query);
    const bare = path.replace(/\/$/, "");
    expect(got.length > 0).toBe(query.length > 0 && coreMatches(bare, query));
    let last = -1;
    for (const [a, b] of got) {
      expect(a > last && a < b && b <= bare.length).toBe(true);
      last = b;
    }
    if (/^[\x00-\x7f]*$/.test(path + query) && got.length) expect(got.map(([a, b]) => path.slice(a, b)).join("").toLowerCase()).toBe(query.toLowerCase());
    const name = bare.slice(bare.lastIndexOf("/") + 1);
    if (query && name.toLowerCase().includes(query.toLowerCase())) expect(got.length === 1 && got[0][0] >= bare.lastIndexOf("/") + 1).toBe(true);
  });
  expect(marks("İ.txt", "i")).toEqual([[0, 1]]);
  expect(marks("dir/ΟΔΟΣ", "ς")).toEqual([[7, 8]]);
});

test("I79 list property: the @ menu lists Core's entries in Core's order, at most 8, a folder with a trailing slash, and only those the query still matches", async () => {
  await forAll(1000, (rng, log) => {
    const entries: FileEntry[] = Array.from({ length: rng.int(0, 14) }, () => ({ path: draw(rng, PATH.filter((c) => c !== "/"), 4) || "f", dir: rng.bool(), changed: rng.bool() }));
    const query = draw(rng, ["a", "b", "c", "B", "/"], 2);
    log.push(JSON.stringify(entries), query);
    const want = entries.filter((e) => !query || coreMatches(e.path, query)).map((e) => (e.dir ? `${e.path}/` : e.path)).slice(0, 8);
    expect(matchFiles(entries, query)).toEqual(want);
  });
});

test("I80 recent property: a new session offers the commands of the agent's latest session with commands in its folder, else in any folder, else none", async () => {
  await forAll(1000, (rng, log) => {
    const sessions = Array.from({ length: rng.int(0, 6) }, (_, i) => ({ id: `s${i}`, agent: rng.pick(["a", "b"]), dir: rng.pick(["/p", "/q"]), active: rng.int(0, 4), commands: rng.bool() ? [{ name: `c${i}`, description: "" }] : rng.bool() ? [] : undefined }) as unknown as Session);
    const agent = rng.pick(["a", "b", null]);
    const dir = rng.pick(["/p", "/q", ""]);
    log.push(JSON.stringify(sessions.map((s) => [s.agent, s.dir, s.active, s.commands?.length ?? null])), String(agent), dir);
    const offered = sessions.filter((s) => s.agent === agent && (s.commands?.length ?? 0) > 0);
    const latest = (list: Session[]) => [...list].sort((x, y) => y.active - x.active)[0];
    const want = latest(offered.filter((s) => s.dir === dir)) ?? latest(offered);
    expect(recentCommands(sessions, agent, dir)).toEqual(want?.commands ?? []);
  });
});

test("I80 match property: for names as Core allows them, the / menu lists those whose lower-cased name holds the lower-cased query, the one spelled exactly first, then those it starts, in their order, and typing any name puts it first", async () => {
  await forAll(1000, (rng, log) => {
    const names = new Set(Array.from({ length: rng.int(0, 12) }, () => draw(rng, ["a", "A", "b", " ", "İ", "i", "ß", "1"], 5).trim() || "a"));
    const list = [...names].map((name) => ({ name, description: "" }));
    const query = rng.bool() && list.length ? rng.pick(list).name : draw(rng, ["a", "A", "b", " ", "i", "İ"], 3);
    log.push(JSON.stringify(list.map((c) => c.name)), JSON.stringify(query));
    const q = query.toLowerCase();
    const holds = list.filter((c) => c.name.toLowerCase().includes(q));
    const tier = (n: string) => (n === query ? 0 : n.toLowerCase().startsWith(q) ? 1 : 2);
    expect(matchCommands(list, query)).toEqual([0, 1, 2].flatMap((k) => holds.filter((c) => tier(c.name) === k)));
    for (const c of list) expect(matchCommands(list, c.name)[0].name).toBe(c.name);
  });
  expect(matchCommands([{ name: "İ" }, { name: "i" }], "i")[0].name).toBe("i");
  expect(matchCommands([...["ABCD", "ABCd", "ABcD", "AbCD", "aBCD", "ABcd", "AbCd", "aBCd"].map((name) => ({ name })), { name: "abcd" }], "abcd")[0].name).toBe("abcd");
});

test("I80 open property: the / menu opens on a word while there are commands or skills to ask; with a space it is a listed command's arguments and stays shut, else it opens on the skills the query names", async () => {
  await forAll(1000, (rng, log) => {
    const commands = Array.from({ length: rng.int(0, 2) }, () => ({ name: rng.pick(["fix", "review"]), description: "" }));
    const skills = rng.pick([null, "loading", "failed", [{ name: "fix bug", description: "", path: "/s/a", enabled: true }, { name: "tidy", description: "", path: "/s/b", enabled: true }]] as const);
    const query = rng.pick(["", "fix", "fix bug", "fix ", "review x", "tidy", "t", "x y", "fix  bug", "bug"]);
    log.push(JSON.stringify(commands), JSON.stringify(skills), JSON.stringify(query));
    const words = query.split(/\s/);
    const want = !/\s/.test(query)
      ? commands.length > 0 || skills !== null
      : !commands.some((c) => c.name === words[0]) && Array.isArray(skills) && skills.some((k) => k.name.toLowerCase().includes(query.toLowerCase()));
    expect(slashOpen(query, commands, skills)).toBe(want);
  });
  const fixBug = [{ name: "fix bug", description: "", path: "/s/a", enabled: true }];
  expect([slashOpen("fix bug", [{ name: "fix", description: "" }], fixBug), slashOpen("fix bug", [], fixBug), slashOpen("fix bug", [], "loading")]).toEqual([false, true, false]);
});
