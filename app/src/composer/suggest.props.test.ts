import { expect, test } from "nsh/test";
import { forAll, type Rng } from "../prop";
import { tally } from "../tally";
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
  const seen = tally("an @ word at the text's start", "an @ word after a space", "a caret inside the word", "a / query", "an @ word in a text that starts with /", "nothing");
  await forAll(2000, (rng, log) => {
    const text = draw(rng, TEXT, 14);
    const caret = rng.int(0, text.length);
    log.push(JSON.stringify(text), String(caret));
    const want = scan(text, caret) ?? (text.startsWith("/") ? { kind: "command", query: text.slice(1), start: 0, end: text.length } : null);
    const got = trigger(text, caret);
    expect(got).toEqual(want);
    const at = got?.kind === "file" ? got : null;
    seen.saw("an @ word at the text's start", at?.start === 0);
    seen.saw("an @ word after a space", at && at.start > 0);
    seen.saw("a caret inside the word", at && at.start + 1 + at.query.length < at.end);
    seen.saw("an @ word in a text that starts with /", at && trigger(text, 0)?.kind === "command");
    seen.saw("a / query", got?.kind === "command");
    seen.saw("nothing", got === null);
  });
  seen.all();
});

test("I79 pick property: a pick writes @path in the word's place and leaves the rest; a file gets one space and is named by the text, a folder keeps the menu on its whole path, spaces and @ included, as more is typed", async () => {
  const seen = tally("a file", "a folder", "a path with a space", "a path with an @", "text after the word", "more typed after a folder");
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
    const wrote = out.text.slice(at.start + 1, at.start + 1 + value.length);
    seen.saw("a folder", wrote.endsWith("/"));
    seen.saw("a file", !wrote.endsWith("/"));
    seen.saw("a path with a space", wrote.includes(" "));
    seen.saw("a path with an @", wrote.includes("@"));
    seen.saw("text after the word", out.text.slice(out.caret));
    if (dir) {
      expect(out.caret).toBe(at.start + 1 + value.length);
      const more = draw(rng, ["a", "b", "."], 3);
      const typed = out.text.slice(0, out.caret) + more + out.text.slice(out.caret);
      const query = trigger(typed, out.caret + more.length, [value])?.query;
      expect(query).toBe(value + more);
      seen.saw("more typed after a folder", query!.length > wrote.length);
    } else {
      expect(isSpace(out.text[out.caret - 1])).toBe(true);
      expect(trigger(out.text, out.caret)?.kind).not.toBe("file");
      expect(mentioned(out.text, [value])).toEqual([value]);
    }
  });
  seen.all();
});

test("I79 named property: without spaces in paths, a file is named exactly by a word @file and a folder by a word starting @folder, the longest path a word fits taking it", async () => {
  const seen = tally("a file named", "a folder named", "a longer path takes the word", "a picked path not named");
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
    const got = mentioned(text, paths);
    expect(got).toEqual(paths.filter((p) => named.has(p)));
    seen.saw("a folder named", got.some((p) => p.endsWith("/")));
    seen.saw("a file named", got.some((p) => !p.endsWith("/")));
    // Named were it picked alone, so another path has its word.
    seen.saw("a longer path takes the word", paths.some((p) => !got.includes(p) && mentioned(text, [p]).length > 0));
    seen.saw("a picked path not named", got.length < paths.length);
  });
  seen.all();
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
  const seen = tally("a whole word claimed", "a whole word claimed already", "a skipped claim overlaps the next word");
  await forAll(2000, (rng, log) => {
    const text = rng.int(0, 3) ? draw(rng, ["a", "b", " @", " ", "@", "/"], 12) : `@b${" @a".repeat(rng.int(3, 5))}`;
    /** Up to two words of the text from one of its "@" on. */
    const taking = () => text.split("@").slice(rng.int(1, 5)).slice(0, rng.int(1, 2)).join("@").trimEnd();
    const paths = Array.from({ length: rng.int(1, 3) }, () => (rng.bool() ? taking() : draw(rng, ["a", "b", " @", "/"], 3))).filter((p) => p.length > 0);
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
    const got = spans(text, paths);
    expect(got).toEqual(want);
    seen.saw("a whole word claimed", got.length);
    seen.saw("a whole word claimed already", paths.some((p) => spans(text, [p]).length > got.filter((s) => s.path === p).length));
    seen.saw("a skipped claim overlaps the next word", got.some((s) => !spans(text, [s.path]).some((t) => t.start === s.start)));
  });
  seen.all();
});

test("I79 named property: a text eight times as long, all copies of one path, is searched for as long per copy", async () => {
  /** The shortest of a few runs, so a busy machine's pauses do not count; in whole milliseconds, as real windows have no finer clock. */
  const quickest = async (copies: number, times: number) => {
    const text = "@a ".repeat(copies);
    let best = Infinity;
    for (let run = 0; run < 5; run++) {
      const from = Date.now();
      let found = 0;
      for (let i = 0; i < times; i++) found += spans(text, ["a", "b/"]).length;
      best = Math.min(best, Date.now() - from);
      expect(found).toBe(copies * times);
      await new Promise((next) => setTimeout(next, 0));
    }
    return best;
  };
  let times = 8;
  while ((await quickest(250, times)) < 40) times *= 2;
  // The same number of copies either way: as long when a match looks only at its own ends, eight times as long when it looks at every earlier one.
  const [short, long] = [await quickest(250, times), await quickest(2_000, times / 8)];
  console.info(`${times * 250} copies: ${short} ms in short texts, ${long} ms in long ones`);
  expect([short, long, long < 2 * short]).toEqual([short, long, true]);
  const text = "@a ".repeat(100_000);
  expect(mentioned(text, ["a", "b/"])).toEqual(["a"]);
  expect(trigger(text, text.length - 1, ["a"])?.start).toBe(text.length - 3);
});

test("I79 menu property: the menu's word is none while text is selected or for the word Escape closed, and another word of the same text still opens", async () => {
  const seen = tally("text selected", "the closed word", "another text", "another word of the same text");
  await forAll(1000, (rng, log) => {
    const words = Array.from({ length: rng.int(2, 4) }, () => (rng.bool() ? `@${draw(rng, ["a", "b"], 2)}` : draw(rng, ["a", "b"], 3) || "a"));
    const text = words.join(" ");
    const caret = rng.int(0, text.length);
    const other = rng.int(0, text.length);
    log.push(JSON.stringify(text), String(caret), String(other));
    const open = trigger(text, caret);
    const plain = menuWord(text, { start: caret, end: caret }, [], null);
    expect(plain).toEqual(open);
    if (other !== caret) {
      const selected = menuWord(text, { start: Math.min(caret, other), end: Math.max(caret, other) }, [], null);
      expect(selected).toBe(null);
      seen.saw("text selected", open && !selected);
    }
    if (!open) return;
    const closed = { text, start: open.start };
    const shut = menuWord(text, { start: caret, end: caret }, [], closed);
    expect(shut).toBe(null);
    const changed = menuWord(`${text}x`, { start: caret, end: caret }, [], closed);
    expect(changed).toEqual(trigger(`${text}x`, caret));
    const there = trigger(text, other);
    const another = menuWord(text, { start: other, end: other }, [], closed);
    expect(another).toEqual(there && there.start !== open.start ? there : null);
    seen.saw("the closed word", plain && !shut);
    seen.saw("another text", changed);
    seen.saw("another word of the same text", another);
  });
  seen.all();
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
  const seen = tally("in the file name", "in the path only", "in order only", "no match", "letters whose lower case is longer");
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
    seen.saw("no match", query && !got.length);
    seen.saw("in the file name", got.length === 1 && got[0][0] >= bare.lastIndexOf("/") + 1);
    seen.saw("in the path only", got.length === 1 && got[0][0] < bare.lastIndexOf("/") + 1);
    seen.saw("in order only", got.length > 1);
    seen.saw("letters whose lower case is longer", got.some(([a, b]) => path.slice(a, b).toLowerCase().length > b - a));
  });
  seen.all();
  expect(marks("İ.txt", "i")).toEqual([[0, 1]]);
  expect(marks("dir/ΟΔΟΣ", "ς")).toEqual([[7, 8]]);
});

test("I79 list property: the @ menu lists Core's entries in Core's order, at most 8, a folder with a trailing slash, and only those the query still matches", async () => {
  const seen = tally("more than 8 match", "a folder listed", "one left out");
  await forAll(1000, (rng, log) => {
    const entries: FileEntry[] = Array.from({ length: rng.int(0, 14) }, () => ({ path: draw(rng, PATH.filter((c) => c !== "/"), 4) || "f", dir: rng.bool(), changed: rng.bool() }));
    const query = draw(rng, ["a", "b", "c", "B", "/"], 2);
    log.push(JSON.stringify(entries), query);
    const all = entries.filter((e) => !query || coreMatches(e.path, query)).map((e) => (e.dir ? `${e.path}/` : e.path));
    const want = all.slice(0, 8);
    const got = matchFiles(entries, query);
    expect(got).toEqual(want);
    const alone = entries.filter((e) => matchFiles([e], query).length > 0).length;
    seen.saw("more than 8 match", got.length === 8 && alone > 8);
    seen.saw("a folder listed", got.some((p) => p.endsWith("/")));
    seen.saw("one left out", alone < entries.length);
  });
  seen.all();
  const core = ["src/", "src/main.rs", "src/lib.rs", "notes", "notes old/", "README.md"].map((p) => ({ path: p.replace(/\/$/, ""), dir: p.endsWith("/"), changed: false }));
  expect(["", "notes", "md", "slb", "zz"].map((q) => matchFiles(core, q))).toEqual([["src/", "src/main.rs", "src/lib.rs", "notes", "notes old/", "README.md"], ["notes", "notes old/"], ["README.md"], ["src/lib.rs"], []]);
});

test("I80 recent property: a new session offers the commands of the agent's latest session with commands in its folder, else in any folder, else none", async () => {
  const seen = tally("one in the folder", "one in the folder older than another's", "only elsewhere", "none");
  await forAll(1000, (rng, log) => {
    const sessions = Array.from({ length: rng.int(0, 6) }, (_, i) => ({ id: `s${i}`, agent: rng.pick(["a", "b"]), dir: rng.pick(["/p", "/q"]), active: rng.int(0, 4), commands: rng.bool() ? [{ name: `c${i}`, description: "" }] : rng.bool() ? [] : undefined }) as unknown as Session);
    const agent = rng.pick(["a", "b", null]);
    const dir = rng.pick(["/p", "/q", ""]);
    log.push(JSON.stringify(sessions.map((s) => [s.agent, s.dir, s.active, s.commands?.length ?? null])), String(agent), dir);
    const offered = sessions.filter((s) => s.agent === agent && (s.commands?.length ?? 0) > 0);
    const latest = (list: Session[]) => [...list].sort((x, y) => y.active - x.active)[0];
    const near = latest(offered.filter((s) => s.dir === dir));
    const want = near ?? latest(offered);
    const got = recentCommands(sessions, agent, dir);
    expect(got).toEqual(want?.commands ?? []);
    const from = (commands: typeof got) => sessions.find((s) => commands.length && s.commands?.[0]?.name === commands[0].name);
    const [here, anywhere] = [from(got), from(recentCommands(sessions, agent, ""))];
    seen.saw("one in the folder", here?.dir === dir);
    seen.saw("only elsewhere", here && here.dir !== dir);
    seen.saw("none", !got.length);
    seen.saw("one in the folder older than another's", here?.dir === dir && anywhere!.active > here.active);
  });
  seen.all();
});

test("I80 match property: for names as Core allows them, repeated ones too, the / menu lists those whose lower-cased name holds the lower-cased query, the one spelled exactly first, then those it starts, in their order, and typing any name puts it first", async () => {
  const seen = tally("spelled exactly", "started", "held within", "left out", "a name of whole words", "a name listed twice");
  await forAll(1000, (rng, log) => {
    const names = Array.from({ length: rng.int(0, 12) }, () => (rng.int(0, 3) === 0 ? rng.pick(["review", "compact", "fix bug", "tidy", "note", "lint"]) : draw(rng, ["a", "A", "b", " ", "İ", "i", "ß", "1"], 5).trim()) || "a");
    const list = names.map((name) => ({ name, description: "" }));
    const query = rng.bool() && list.length ? rng.pick(list).name : draw(rng, ["a", "A", "b", " ", "i", "İ", "e", "t"], 3);
    log.push(JSON.stringify(list.map((c) => c.name)), JSON.stringify(query));
    const q = query.toLowerCase();
    const holds = list.filter((c) => c.name.toLowerCase().includes(q));
    const tier = (n: string) => (n === query ? 0 : n.toLowerCase().startsWith(q) ? 1 : 2);
    const got = matchCommands(list, query);
    expect(got).toEqual([0, 1, 2].flatMap((k) => holds.filter((c) => tier(c.name) === k)));
    for (const [k, name] of (["spelled exactly", "started", "held within"] as const).entries()) seen.saw(name, got.some((c) => tier(c.name) === k));
    seen.saw("left out", got.length < list.length);
    seen.saw("a name listed twice", new Set(got.map((c) => c.name)).size < got.length);
    seen.saw("a name of whole words", got.some((c) => c.name.length > 5));
    for (const c of list) expect(matchCommands(list, c.name)[0].name).toBe(c.name);
  });
  seen.all();
  expect(matchCommands([{ name: "İ" }, { name: "i" }], "i")[0].name).toBe("i");
  expect(matchCommands([...["ABCD", "ABCd", "ABcD", "AbCD", "aBCD", "ABcd", "AbCd", "aBCd"].map((name) => ({ name })), { name: "abcd" }], "abcd")[0].name).toBe("abcd");
});

test("I80 open property: the / menu opens on a word while there are commands or skills to ask; with a space it is a listed command's arguments and stays shut, else it opens on the skills the query names", async () => {
  const seen = tally("a word", "a word with nothing to ask", "a command's arguments", "a skill with a space in its name", "words that name nothing");
  await forAll(1000, (rng, log) => {
    const commands = Array.from({ length: rng.int(0, 2) }, () => ({ name: rng.pick(["fix", "review"]), description: "" }));
    const skills = rng.pick([null, "loading", "failed", [{ name: "fix bug", description: "", path: "/s/a", enabled: true }, { name: "tidy", description: "", path: "/s/b", enabled: true }]] as const);
    const query = rng.pick(["", "fix", "fix bug", "fix ", "review x", "tidy", "t", "x y", "fix  bug", "bug"]);
    log.push(JSON.stringify(commands), JSON.stringify(skills), JSON.stringify(query));
    const words = query.split(/\s/);
    const want = !/\s/.test(query)
      ? commands.length > 0 || skills !== null
      : !commands.some((c) => c.name === words[0]) && Array.isArray(skills) && skills.some((k) => k.name.toLowerCase().includes(query.toLowerCase()));
    const got = slashOpen(query, commands, skills);
    expect(got).toBe(want);
    const spaced = /\s/.test(query);
    const free = slashOpen(query, [], skills);
    seen.saw("a word", !spaced && got);
    seen.saw("a word with nothing to ask", !spaced && !got);
    // It would open on the skills it names, were the command not listed.
    seen.saw("a command's arguments", spaced && !got && free);
    seen.saw("a skill with a space in its name", spaced && got);
    seen.saw("words that name nothing", spaced && !free);
  });
  seen.all();
  const fixBug = [{ name: "fix bug", description: "", path: "/s/a", enabled: true }];
  expect([slashOpen("fix bug", [{ name: "fix", description: "" }], fixBug), slashOpen("fix bug", [], fixBug), slashOpen("fix bug", [], "loading")]).toEqual([false, true, false]);
});

test("I79 trigger lengths: an @ word of 1 to 3, 1,021 to 1,025, 2,046 to 2,049 and 5,000 letters is found from its caret, after a space or at the start, and not when it follows a letter", () => {
  for (const before of ["", " ", "a ", "a", `${"b".repeat(1500)} `, `${"b".repeat(1500)}\n`]) {
    for (const long of [1, 2, 3, 1021, 1022, 1023, 1024, 1025, 2046, 2047, 2048, 2049, 5000]) {
      const text = `${before}@${"x".repeat(long - 1)} tail`;
      const caret = before.length + long;
      const want = caret > before.length && !before.endsWith("a") ? { kind: "file", query: "x".repeat(long - 1), start: before.length, end: caret } : null;
      expect([before.length, long, trigger(text, caret)]).toEqual([before.length, long, want]);
    }
  }
});
