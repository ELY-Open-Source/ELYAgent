import { expect, open, test, type App } from "nsh/test";
import { forAll } from "../prop";
import type { ThreadEvent } from "../protocol/ThreadEvent";
import { tally } from "../tally";

const VIEW = { width: 700, height: 560, platform: "windows" } as const;
const label = (app: App, id: string) => app.accessibility(`id:${id}`)!.label ?? "";
/** Whether the text stands whole in the list's viewport. */
const inView = (app: App, text: string) => {
  const [box, at] = [app.layout("id:flow")!, app.count(text) ? app.layout(text) : null];
  return at !== null && !at.hidden && at.y >= box.y && at.y + at.height <= box.y + box.height;
};
/** Where the text stands, null when it is not there. */
const top = (app: App, text: string) => (app.count(text) ? Math.round(app.layout(text)!.y) : null);
/** Each of the messages stands in a row of its own, all as high as one another. */
const level = (app: App, seqs: readonly number[]) => {
  const heights = seqs.map((s) => app.layout(`id:block:user:${s}`)?.height);
  return heights.length > 2 && heights.every((h) => h !== undefined && Math.abs(h - heights[0]!) < 0.5);
};

type Met = "opened while Core is there" | "opened while Core is away" | "rows of one height" | "scrolled down before Core is back" | "out of reach once Core is back" | "scrolled while the page is on its way" | "the page joins the text shown" | "the page joins a row above the text shown" | "the page brings rows of its own";

/** Of 16 seeded threads, reads those opened while Core is `gone`, or the others, to their first older page; tells how many those were. */
async function coming(gone: boolean, seen: ReturnType<typeof tally<Met>>): Promise<number> {
  let cases = 0;
  await forAll(16, async (rng, log) => {
    const page = rng.int(40, 70);
    const events: ThreadEvent[] = [];
    const names = new Map<number, string>();
    const same = rng.int(0, 3) === 0;
    while (events.length < page * 3) {
      const run = rng.pick(["user", "text", "text"]);
      for (let n = same ? 1 : run === "user" ? rng.int(1, 30) : rng.int(1, 60); n > 0; n--) {
        const seq = events.length + 1;
        names.set(seq, `line ${seq}`);
        events.push({ seq, at: 0, ...(run === "user" || same ? { type: "user", text: `line ${seq}` } : { type: "text", text: `line ${seq}\n\n` }) } as ThreadEvent);
      }
    }
    const away = rng.bool();
    if (away !== gone) return;
    cases++;
    log.push(`${events.length} events by ${page}${same ? " of one height" : ""}${away ? " away" : ""}`);
    const app = await open("./Paging.props.fixture.tsx", VIEW);
    await app.host.send("open", { events, page, online: !away, status: "waiting" });
    await app.waitUntil(() => inView(app, `text:line ${events.length}`));
    await app.wait(100);
    expect([label(app, "older"), inView(app, `text:line ${events.length}`)]).toEqual(["0", true]);
    seen.saw("opened while Core is away", label(app, "online") === "false");
    seen.saw("opened while Core is there", label(app, "online") === "true");
    const first = events.length - page + 1;
    const visible = () => [...names.keys()].filter((s) => s >= first && inView(app, `text:line ${s}`));
    const levelAtEnd = level(app, visible());
    for (let i = 0; i < 80 && label(app, "older") === "0" && !inView(app, `text:line ${first}`); i++) await app.wheel("id:flow", { y: -rng.int(200, 600) }).catch(() => {});
    let [downAway, moved] = [false, false];
    if (away) {
      expect([label(app, "older"), inView(app, `text:line ${first}`)]).toEqual(["0", true]);
      const down = rng.pick([0, 200, 900]);
      log.push(`down ${down}`);
      const y = top(app, `text:line ${first}`);
      if (down) await app.scroll("id:flow", down);
      downAway = top(app, `text:line ${first}`) !== y && label(app, "online") === "false";
      await app.host.send("online", true);
      await app.wait(200);
      const waits = label(app, "older") === "0";
      seen.saw("out of reach once Core is back", waits);
      if (waits) expect(downAway).toBe(true);
      for (let i = 0; i < 20 && label(app, "older") === "0"; i++) await app.wheel("id:flow", { y: -100 });
    }
    await app.waitUntil(() => label(app, "older") === "1");
    seen.saw("scrolled down before Core is back", downAway);
    const by = rng.pick([0, 120, 300, 500, 900]);
    log.push(`${by} meanwhile`);
    const from = visible()[0];
    const y0 = top(app, `text:line ${from}`);
    if (by) await app.scroll("id:flow", by);
    moved = top(app, `text:line ${from}`) !== y0 && label(app, "first") === String(first);
    const box = app.layout("id:flow")!;
    const shown = visible();
    const mark = `text:line ${shown.find((s) => app.layout(`text:line ${s}`)!.y >= box.y + 60) ?? shown.at(-1)}`;
    const y = app.layout(mark)!.y;
    const head = app.layout(`id:block:text:${first}`);
    const markInHead = head !== null && y >= head.y && y < head.y + head.height;
    await app.host.send("land");
    await app.waitUntil(() => Number(label(app, "first")) < first);
    await app.wait(100);
    const drift = app.count(mark) ? Math.abs(app.layout(mark)!.y - y) : Infinity;
    expect([mark, drift < 24 ? "in place" : `moved ${drift}`, label(app, "older")]).toEqual([mark, "in place", "1"]);
    seen.saw("rows of one height", levelAtEnd && level(app, shown));
    seen.saw("scrolled while the page is on its way", moved);
    const kept = app.count(`id:block:text:${first}`) + app.count(`id:block:user:${first}`) > 0;
    seen.saw("the page joins the text shown", markInHead && !kept);
    seen.saw("the page joins a row above the text shown", !away && !markInHead && !kept);
    seen.saw("the page brings rows of its own", kept);
  });
  return cases;
}

test("I52 I59 property: a thread of any rows opens at its end reading nothing; coming to its start reads one page, and the text shown as the page lands, wherever it was scrolled to meanwhile, stays where it is", async () => {
  const seen = tally<Met>("opened while Core is there", "rows of one height", "scrolled while the page is on its way", "the page joins the text shown", "the page joins a row above the text shown", "the page brings rows of its own");
  expect(await coming(false, seen)).toBe(7);
  seen.all();
}, 120_000);

test("I52 I59 property: a thread opened while Core is away, any rows, reads nothing at its start until Core is back and then one page, or scrolled down out of its reach once it comes near again; and the text shown as the page lands, wherever it was scrolled to meanwhile, stays where it is", async () => {
  const seen = tally<Met>("opened while Core is away", "rows of one height", "scrolled down before Core is back", "out of reach once Core is back", "scrolled while the page is on its way", "the page joins the text shown", "the page brings rows of its own");
  expect(await coming(true, seen)).toBe(9);
  seen.all();
}, 120_000);

test("I59: an older page that joins the first row or brings rows of its own, with the text shown in that row or a row's height below it, leaves that text where it is and reads no more", async () => {
  for (const joins of [false, true])
    for (const down of [0, 600]) {
      const app = await open("./Paging.props.fixture.tsx", VIEW);
      const user = (seq: number) => seq > 100 || (!joins && seq === 90);
      const events = Array.from({ length: 150 }, (_, i) => ({ seq: i + 1, at: 0, ...(user(i + 1) ? { type: "user", text: `line ${i + 1}` } : { type: "text", text: `line ${i + 1}\n\n` }) }) as ThreadEvent);
      await app.host.send("open", { events, page: 60, online: true, status: "waiting" });
      await app.waitUntil(() => inView(app, "text:line 150"));
      await app.wait(100);
      for (let i = 0; i < 100 && !inView(app, "text:line 91"); i++) await app.wheel("id:flow", { y: -200 }).catch(() => {});
      if (down) await app.scroll("id:flow", down);
      const box = app.layout("id:flow")!;
      const mark = Array.from({ length: 60 }, (_, i) => `text:line ${i + 91}`).find((s) => app.count(s) && app.layout(s)!.y >= box.y + 60)!;
      const y = top(app, mark)!;
      expect([joins, down, y < app.layout("id:block:text:91")!.y + app.layout("id:block:text:91")!.height]).toEqual([joins, down, down === 0]);
      await app.host.send("land");
      await app.waitUntil(() => label(app, "first") === "31");
      await app.wait(300);
      expect([joins, down, Math.abs((top(app, mark) ?? Infinity) - y) < 24, label(app, "older"), app.count("id:block:text:91")]).toEqual([joins, down, true, "1", joins ? 0 : 1]);
    }
}, 60_000);

test("I59: when an older page takes in the call the viewport starts at, begun on that page, the row after it stays in view, whether the first row was text the page joins, another call or that call", async () => {
  for (const first of ["text", "another", "call"]) {
    const app = await open("./Paging.props.fixture.tsx", VIEW);
    const call = first === "call" ? 201 : 202;
    const events = Array.from({ length: 300 }, (_, i): ThreadEvent => {
      const seq = i + 1;
      if (seq === 199 || seq === call) return { seq, at: 0, type: "tool", id: "x", title: "Read", kind: "read", status: seq === 199 ? "in_progress" : "completed" } as ThreadEvent;
      if (first === "another" && (seq === 200 || seq === 201)) return { seq, at: 0, type: "tool", id: `y${seq}`, title: "Find", kind: "search", status: "completed" } as ThreadEvent;
      return { seq, at: 0, ...(first === "text" && (seq === 200 || seq === 201) ? { type: "text", text: `line ${seq}\n\n` } : { type: seq === 200 ? "text" : "user", text: `line ${seq}` }) } as ThreadEvent;
    });
    const row = `id:block:tool:${call}`;
    await app.host.send("open", { events, page: 100, online: true, status: "waiting" });
    await app.waitUntil(() => inView(app, "text:line 300"));
    await app.wait(100);
    // Two calls fold into a line, which is opened so the viewport can start at a call in it.
    for (let i = 0; first === "another" && i < 100 && !inView(app, "id:calls:tool:201"); i++) await app.wheel("id:flow", { y: -200 }).catch(() => {});
    if (first === "another") await app.press("id:calls:tool:201");
    for (let i = 0; i < 100 && !(app.count(row) && app.layout(row)!.y >= app.layout("id:flow")!.y); i++) await app.wheel("id:flow", { y: -200 }).catch(() => {});
    const [top, at] = [app.layout("id:flow")!.y, app.layout(row)!];
    await app.scroll("id:flow", at.y - top + 4);
    const now = app.layout(row)!;
    expect([first, label(app, "older"), now.y < top, now.y + now.height > top]).toEqual([first, "1", true, true]);
    await app.host.send("land");
    await app.waitUntil(() => label(app, "first") === "101");
    await app.wait(300);
    expect([first, app.count(row), inView(app, `text:line ${call + 1}`), label(app, "older")]).toEqual([first, 0, true, "1"]);
  }
}, 60_000);

test("I59 property: whenever turns start and end and however late Core answers, a turn whose checkpoint was not there while the thread ran is read again, once, when it is idle, and every turn ends up read", async () => {
  const seen = tally("no checkpoint while the thread runs", "no checkpoint told once the thread was idle", "read again");
  await forAll(20, async (rng, log) => {
    const app = await open("./Paging.props.fixture.tsx", { ...VIEW, height: 1600, clock: {} });
    let [seq, turn, status] = [0, 0, "running"];
    const next = (): ThreadEvent[] =>
      [{ type: "user", text: `ask ${++turn}`, turn }, { type: "tool", id: `t${turn}`, title: "Edit", kind: "edit", status: "completed" }, { type: "text", text: "ok" }].map((e) => ({ ...e, seq: ++seq, at: 0 }) as ThreadEvent);
    await app.host.send("open", { events: next(), page: 1000, online: true, status });
    let answered = 0;
    const read = new Map<number, string>();
    const reads = () => label(app, "diffs").split(",").filter(Boolean).map((d) => d.split(":") as [string, string]);
    const answer = async () => {
      const [of, during] = reads()[answered];
      const missing = during === "running" && rng.int(0, 2) > 0;
      log.push(`turn ${of} ${missing ? "missing" : "read"}`);
      expect([of, read.get(Number(of)) ?? "unread"]).not.toEqual([of, "read"]);
      read.set(Number(of), missing ? "missing" : "read");
      await app.host.send("changes", { i: answered++, missing });
    };
    for (let step = 0; step < 16; step++) {
      const op = rng.pick(["answer", "answer", "turn", "end"]);
      if (op === "answer" && reads().length > answered) await answer();
      else if (op === "turn" && turn < 6) {
        log.push("next turn");
        await app.host.send("status", (status = "running"));
        await app.host.send("append", next());
      } else if (op === "end") {
        log.push("end");
        await app.host.send("status", (status = "waiting"));
      }
    }
    await app.host.send("status", "waiting");
    for (let i = 0; i < 20 && reads().length > answered; i++) await answer();
    expect(Array.from({ length: turn }, (_, i) => read.get(i + 1))).toEqual(Array.from({ length: turn }, () => "read"));
    const told = label(app, "told").split(",").map((d) => d.split(":"));
    for (const [i, [of, how, then]] of told.entries()) {
      seen.saw("no checkpoint while the thread runs", how === "missing" && then === "running");
      seen.saw("no checkpoint told once the thread was idle", how === "missing" && then === "waiting");
      seen.saw("read again", told.slice(0, i).some(([t, h]) => t === of && h === "missing"));
    }
  });
  seen.all();
}, 60_000);

test("I59 (B759): a page with nothing to show, updates of a call begun above it or a stuck session's one error, has the pages above read until a row shows, then on while the rows are too short to scroll, or until the thread starts, once Core is back when it was away", async () => {
  for (const [name, rest, status] of [
    ["updates", (seq: number) => ({ seq, at: 0, type: "tool", id: "a", terminal: "x\n" }), "waiting"],
    ["a stuck session's error", (seq: number) => (seq === 250 ? { seq, at: 0, type: "error", message: "agent exited" } : { seq, at: 0, type: "usage", tokens: seq }), "stuck"],
    ["nothing in the whole thread", (seq: number) => ({ seq, at: 0, type: "usage", tokens: seq }), "waiting"],
  ] as const) for (const online of [true, false]) {
    const what = `${name}, ${online ? "online" : "away"}`;
    const shows = name !== "nothing in the whole thread";
    const app = await open("./Paging.props.fixture.tsx", VIEW);
    const events = Array.from({ length: 250 }, (_, i) => {
      if (shows && i === 109) return { seq: 110, at: 0, type: "user", text: "go", turn: 1 };
      return shows && i === 110 ? { seq: 111, at: 0, type: "tool", id: "a", title: "Build", kind: "execute", status: "in_progress" } : rest(i + 1);
    });
    await app.host.send("open", { events, page: 50, online, status });
    if (!online) {
      await app.wait(200);
      expect([what, label(app, "older")]).toEqual([what, "0"]);
      await app.host.send("online", true);
    }
    const pages = shows ? 2 : 4;
    for (let page = 1; page <= pages; page++) {
      await app.waitUntil(() => label(app, "older") === String(page));
      expect([what, app.count("id:tool:a")]).toEqual([what, 0]);
      await app.host.send("land");
      await app.waitUntil(() => label(app, "first") === String(201 - 50 * page));
    }
    if (shows) {
      await app.waitUntil(() => inView(app, "id:tool:a"));
      // The rows leave room in the window, so the page above them is asked for as in any thread that short.
      await app.waitUntil(() => label(app, "older") === "3");
    }
    else {
      await app.wait(200);
      expect([what, label(app, "older"), label(app, "first")]).toEqual([what, "4", "1"]);
    }
  }
}, 120_000);

test("I59 (B759): when the first row to show is pushed while the page above is on its way, the pages above are read on after it lands, as the rows are too short to scroll", async () => {
  const app = await open("./Paging.props.fixture.tsx", VIEW);
  const events = Array.from({ length: 250 }, (_, i) => ({ seq: i + 1, at: 0, type: "tool", id: "a", terminal: "x\n" }));
  await app.host.send("open", { events, page: 50, online: true, status: "waiting" });
  await app.waitUntil(() => label(app, "older") === "1");
  await app.host.send("append", [{ seq: 251, at: 0, type: "user", text: "pushed" }]);
  await app.waitUntil(() => inView(app, "text:pushed"));
  await app.wait(100);
  expect(label(app, "older")).toBe("1");
  await app.host.send("land");
  await app.waitUntil(() => label(app, "first") === "151");
  await app.waitUntil(() => label(app, "older") === "2");
});

test("I59 (B759): a flow with no row to show, taken off the screen while a page above is on its way, asks for no other once it lands", async () => {
  const app = await open("./Paging.props.fixture.tsx", VIEW);
  const events = Array.from({ length: 250 }, (_, i) => ({ seq: i + 1, at: 0, type: "tool", id: "a", terminal: "x\n" }));
  await app.host.send("open", { events, page: 50, online: true, status: "waiting" });
  await app.waitUntil(() => label(app, "older") === "1");
  await app.host.send("leave");
  await app.waitUntil(() => app.count("id:flow") === 0);
  await app.host.send("land");
  await app.waitUntil(() => label(app, "first") === "151");
  await app.wait(200);
  expect(label(app, "older")).toBe("1");
});
