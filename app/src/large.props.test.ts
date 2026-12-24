import { expect, test } from "nsh/test";
import { clock, weekBlocks, type WeekBlock } from "./automations/model";
import { FRAME, pastFrame, textSize } from "./composer/Attachments";
import { matchCommands } from "./composer/Suggest";
import { modelSpoken } from "./composer/model";
import { CLIP_CHARS, CLIP_LINES, clip, type Clip } from "./flow/model";
import { buildVisibleTree } from "./panel/files";
import { forAll } from "./prop";
import type { AutomationEntry } from "./protocol/AutomationEntry";
import type { FileEntry } from "./protocol/FileEntry";
import { tally } from "./tally";

/** What `run` takes at best over a few tries, in milliseconds a call, each try long enough for the clock. */
async function cost(run: () => unknown): Promise<number> {
  let best = Infinity;
  for (let k = 0; k < 5; k++) {
    await new Promise((next) => setTimeout(next, 0));
    let n = 0;
    const from = Date.now();
    while (Date.now() - from < 25) (run(), n++);
    best = Math.min(best, (Date.now() - from) / n);
  }
  return best;
}

/** A clip as the text's lines split whole give it, and whether it holds a part of a line. */
function clipped(text: string, from: "head" | "tail"): { clip: Clip; cut: boolean } {
  const all = text ? text.replace(/\r?\n$/, "").split(/\r\n|\n/) : [];
  const kept: string[] = [];
  let [size, whole, cut] = [0, 0, false];
  for (const line of from === "head" ? all : [...all].reverse()) {
    if (kept.length === CLIP_LINES || size >= CLIP_CHARS) break;
    const room = CLIP_CHARS - size;
    if (line.length > room) {
      cut = true;
      kept.push(from === "head" ? line.slice(0, room).replace(/[\uD800-\uDBFF]$/, "") : line.slice(line.length - room).replace(/^[\uDC00-\uDFFF]/, ""));
      break;
    }
    kept.push(line);
    size += line.length + 1;
    whole++;
  }
  return { clip: { text: (from === "tail" ? kept.reverse() : kept).join("\n"), hidden: all.length - whole, from }, cut };
}

test("I59 property: a clip is the first or last lines the whole text split gives, whatever its line ends", async () => {
  const seen = tally("lines hidden", "a line cut", "a CRLF line end", "a lone CR kept", "an empty text", "whole");
  await forAll(300, (rng, log) => {
    const many = rng.pick([1, 2, 5, 199, 200, 201, 260]);
    const long = many > 5 ? [10, 100] : [10, 100, 19_999, 20_000, 20_001];
    const text = rng.int(0, 30) === 0 ? "" : Array.from({ length: many }, () => rng.pick(["", "a", "\r", "one two", "a\rb", "😀".repeat(rng.int(1, 60)), "x".repeat(rng.pick(long))]) + rng.pick(["\n", "\n", "\r\n", ""])).join("");
    const from = rng.pick(["head", "tail"] as const);
    log.push(from, String(text.length));
    const got = clip(text, from);
    const want = clipped(text, from);
    expect(got).toEqual(want.clip);
    seen.saw("lines hidden", got.hidden > 1);
    seen.saw("a line cut", want.cut);
    const [one, two] = got.text.split("\n");
    seen.saw("a CRLF line end", two !== undefined && one !== "" && text.includes(`${one.slice(-9)}\r\n${two.slice(0, 9)}`));
    seen.saw("a lone CR kept", got.text.includes("\r"));
    seen.saw("an empty text", got.text === "" && got.hidden === 0);
    seen.saw("whole", got.text !== "" && got.hidden === 0);
  });
  seen.all();
});

test("I59: clipping a long output takes a small part of splitting it by a pattern", async () => {
  const out = "a line of build output that is of an ordinary length\n".repeat(20_000);
  const [ours, split] = [await cost(() => clip(out, "tail")), await cost(() => clipped(out, "tail"))];
  expect([ours < split / 4, ours, split]).toEqual([true, ours, split]);
});

/** The tree's rows built anew from its entries, as a list never seen before gives them. */
const anew = (entries: readonly FileEntry[], open: ReadonlySet<string>) => buildVisibleTree([...entries], open);

test("I60 property: folding and opening folders of a listed tree in any order shows what building it anew shows", async () => {
  const seen = tally("a folder open", "a folder open in another", "folded again", "a changed file on top");
  await forAll(150, (rng, log) => {
    const paths = new Set<string>();
    for (let i = rng.int(1, 40); i > 0; i--) paths.add(Array.from({ length: rng.int(1, 4) }, () => rng.pick(["a", "b", ".c", "D", "é", "10", "9"])).join("/"));
    const dirs = new Set([...paths].flatMap((p) => p.split("/").slice(0, -1).map((_, i, all) => all.slice(0, i + 1).join("/"))));
    const entries = [...new Set(rng.bool() ? [...paths, ...dirs] : [...dirs, ...paths])].map((path) => ({ path, dir: dirs.has(path), changed: !dirs.has(path) && rng.int(0, 4) === 0 }));
    const open = new Set<string>();
    let was = 0;
    for (let step = 0; step < 8; step++) {
      if (dirs.size) {
        const path = rng.pick([...dirs]);
        if (!open.delete(path)) open.add(path);
        log.push(path);
      }
      const rows = buildVisibleTree(entries, new Set(open));
      expect([log.join(), rows]).toEqual([log.join(), anew(entries, open)]);
      const opened = rows.filter((r) => r.expanded);
      seen.saw("a folder open", opened.length > 0);
      seen.saw("a folder open in another", opened.some((r) => r.depth > 0));
      seen.saw("folded again", opened.length < was);
      was = opened.length;
      seen.saw("a changed file on top", rows[0]?.pinned);
    }
  });
  seen.all();
});

test("I60: folding a large folder costs a small part of building its tree", async () => {
  const entries: FileEntry[] = [{ path: "d", dir: true, changed: false }, ...Array.from({ length: 5000 }, (_, i) => ({ path: `d/file${i}.ts`, dir: false, changed: false }))];
  const open = new Set(["d"]);
  const [again, first] = [await cost(() => buildVisibleTree(entries, open)), await cost(() => anew(entries, open))];
  expect([again < first / 5, again, first]).toEqual([true, again, first]);
});

/** The week's blocks with every run of an every-N rule placed one by one. */
function placed(entries: readonly AutomationEntry[], now: number): WeekBlock[] {
  const day = (ms: number, on = 0) => ((d) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + on).getTime())(new Date(ms));
  const clock = (ms: number) => ((d) => `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`)(new Date(ms));
  const out: (WeekBlock & { at: number })[] = [];
  for (const { automation: a, next } of entries) {
    if (a.rule.kind !== "every" || !a.enabled || next === null || next >= day(now, 7)) continue;
    const runs = [Math.max(next, now)];
    const step = a.rule.minutes * 60_000;
    for (let at = next + step; at < day(now, 7); at += step) if (at > runs[0]) runs.push(at);
    for (const d of new Set(runs.map((r) => day(r)))) {
      const mine = runs.filter((r) => day(r) === d);
      const to = Math.min(Math.max(mine[mine.length - 1], mine[0] + 3_600_000), day(d, 1) - 60_000);
      out.push({ at: mine[0], day: Math.round((d - day(now)) / 86_400_000), from: clock(mine[0]), to: clock(to), automation: a });
    }
  }
  return out.sort((x, y) => x.at - y.at).map(({ at: _, ...b }) => b);
}

test("I84 property: an every-N rule's week blocks are its runs placed one by one, for any interval, overdue or far off", async () => {
  const seen = tally("a run overdue", "days with no run between", "every day", "none this week");
  await forAll(300, (rng, log) => {
    const now = new Date(2026, rng.int(0, 11), rng.int(1, 28), rng.int(0, 23), rng.int(0, 59), rng.int(0, 59)).getTime();
    const entries = Array.from({ length: rng.int(1, 3) }, (_, i) => {
      const minutes = rng.pick([5, 7, 30, 45, 60, 90, 720, 1440, 1441, 2000, 5000, 20_000]);
      const next = now + rng.pick([-3 * minutes * 60_000 - 1, -60_000, 0, 60_000, rng.int(0, 9 * 24 * 60) * 60_000]);
      log.push(`${new Date(now).toISOString()} every ${minutes} next ${next - now}`);
      return { automation: { id: `a${i}`, name: "n", prompt: "p", dir: "/", agent: "a", goal: false, rule: { kind: "every", minutes }, enabled: true, creator: { kind: "person" } }, next } as AutomationEntry;
    });
    const got = weekBlocks(entries, now);
    expect([log.join(), got]).toEqual([log.join(), placed(entries, now)]);
    const days = got.filter((b) => b.automation === entries[0].automation).map((b) => b.day);
    seen.saw("a run overdue", got.some((b) => b.day === 0 && b.from === clock(now) && entries.find((e) => e.automation === b.automation)!.next! < now));
    seen.saw("days with no run between", days.some((d, i) => i > 0 && d > days[i - 1] + 1));
    seen.saw("every day", days.length === 7);
    seen.saw("none this week", got.length === 0);
  });
  seen.all();
});

test("I84: a rule every 5 minutes costs the week view little more than one every 12 hours", async () => {
  const every = (minutes: number) => [{ automation: { id: "a", rule: { kind: "every", minutes }, enabled: true }, next: 0 }] as unknown as AutomationEntry[];
  const now = new Date(2026, 5, 10, 9).getTime();
  const [often, seldom] = [await cost(() => weekBlocks(every(5), now)), await cost(() => weekBlocks(every(720), now))];
  expect([often < seldom * 4, often, seldom]).toEqual([true, often, seldom]);
});

test("I80: a long text that starts with / is searched for in 200 names in little more time than in one", async () => {
  const names = Array.from({ length: 200 }, (_, i) => ({ name: `skill-${i}` }));
  const text = "word and more ".repeat(8000);
  const [many, one] = [await cost(() => matchCommands(names, text)), await cost(() => matchCommands(names.slice(0, 1), text))];
  expect([many < one * 8, many, one]).toEqual([true, many, one]);
});

test("A103: naming each of 400 models costs about the same a model as naming each of 40", async () => {
  const catalog = (n: number) => ({ models: Array.from({ length: n }, (_, i) => ({ id: `m${i}`, name: `Model ${i}` })), current: null, levels: [] });
  const all = (n: number) => () => ((c) => c.models.map((m) => modelSpoken(c, m.id)))(catalog(n));
  const [many, few] = [(await cost(all(400))) / 400, (await cost(all(40))) / 40];
  expect([many < few * 4, many, few]).toEqual([true, many, few]);
});

test("I42 property: a message is past one frame exactly when its text measured beside its attachments is, however its characters are written in JSON", async () => {
  const seen = tally("past", "within, measured", "within, too short to be past");
  await forAll(12, (rng, log) => {
    const unit = rng.pick(["a", "\u0001", "é", "字", "😀", '"']);
    const bytes = textSize(unit) - textSize("");
    const attached = rng.pick([0, 2, 5_000_000]);
    const count = Math.floor((FRAME - attached - textSize("")) / bytes) + rng.pick([-1000, -1, 0, 1, 1000, -Math.floor((FRAME - attached) / bytes / 1.02)]);
    const text = unit.repeat(Math.max(0, count));
    log.push(JSON.stringify(unit), String(count), String(attached));
    const got = pastFrame(text, attached);
    expect([log.join(), got]).toEqual([log.join(), attached + textSize(text) > FRAME]);
    seen.saw("past", got);
    // Whether as many characters that each take the most bytes would be past, so that this text had to be measured.
    const might = text.length * (textSize("\u0001") - textSize("")) + attached > FRAME;
    seen.saw("within, measured", !got && might);
    seen.saw("within, too short to be past", !got && !might);
  });
  seen.all();
});
