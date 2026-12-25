import type { PressEvent } from "nsh";
import { expect, open, test, type App } from "nsh/test";
import { forAll } from "../prop";
import { tally } from "../tally";
import type { Question } from "../protocol/Question";
import type { Ask } from "./Approval";
import { answerGate } from "./gate";

const VIEW = { width: 960, height: 760, platform: "windows", host: {}, clock: {}, storage: { scenario: "bare" } } as const;
/** A request whose options have the same ids as every other's. */
const ask = (id: string): Ask => ({ id, request: { tool: { id, title: `do ${id}`, kind: "execute" }, options: [{ id: "yes", name: "Allow", kind: "allow_once" }, { id: "no", name: "Reject", kind: "reject_once" }] } });
const form = (id: string): Ask => ({ id, request: { tool: { id, title: `form ${id}`, kind: "other" }, options: [{ id: "decline", name: "Decline", kind: "reject_once" }], questions: [{ id: "q", kind: "text", text: "Which name?", required: true } as Question] } });
const did = (app: App) => app.texts().find((x) => /^(-|chose:|gave:|stopped|sent:)/.test(x)) ?? "?";

/** The fixture with its clock standing still but for `runFor`, and `asks` up for a second. */
async function up(asks: Ask[], ms = 1000) {
  const app = await open("./Approval.fixture.tsx", VIEW);
  app.clock!.pause();
  await app.host.send("asks", asks);
  await app.clock!.runFor(ms);
  return app;
}

test("T227: while a queued message is open for editing no key answers a request: a digit, Return, Escape, Space on an option just reached with Tab", async () => {
  for (const [name, asked, keys] of [
    ["a digit", ask("a"), ["1"]], ["Return", ask("a"), ["enter"]], ["Escape", ask("a"), ["escape"]], ["Escape on a form", form("f"), ["escape"]],
    ["Space after Tab", ask("a"), ["tab", "space"]], ["Return after Tab", ask("a"), ["tab", "enter"]],
  ] as const) {
    const app = await open("./Approval.fixture.tsx", VIEW);
    app.clock!.pause();
    await app.host.send("queue");
    await app.press("id:queue-edit:q1");
    await app.host.send("asks", [asked]);
    await app.clock!.runFor(3000);
    for (let i = 0; i < 12; i++) {
      for (const key of keys) await app.keyboard.press(key);
      // A key that turned to the request, or Tab on to the card, starts the half second: none is waited for.
      expect([name, i, app.count("id:approval")]).toEqual([name, i, 1]);
    }
  }
});

test("T227: Tab out of an input just emptied leaves a digit without effect until a second after the last edit; Tab from a queued message's field to the key beside it leaves it so for as long as the message is open", async () => {
  const app = await up([ask("a")]);
  await app.type("id:composer-input", "x");
  await app.clock!.runFor(3000);
  await app.clear("id:composer-input");
  await app.clock!.runFor(100);
  await app.keyboard.press("tab");
  for (let ms = 100; ms < 950; ms += 50) {
    await app.keyboard.press("1");
    expect([ms, did(app)]).toEqual([ms, "-"]);
    await app.clock!.runFor(50);
  }
  await app.clock!.runFor(100);
  await app.keyboard.press("1");
  expect(did(app)).toBe("chose:a:yes");
  const queue = await up([ask("a")]);
  await queue.host.send("queue");
  await queue.press("id:queue-edit:q1");
  await queue.type("id:queue-input:q1", " now");
  await queue.keyboard.press("tab");
  await queue.clock!.runFor(5000);
  await queue.keyboard.press("1");
  expect([did(queue), queue.count("id:queue-input:q1")]).toEqual(["-", 1]);
});

test("T227: writing on after turning to the request is writing again: in the same queued message, the same answer and the same draft, neither a digit nor Space answers until the user turns once more", async () => {
  const queue = await up([ask("a")]);
  await queue.host.send("queue");
  await queue.press("id:queue-edit:q1");
  await queue.type("id:queue-input:q1", " now");
  await queue.keyboard.press("escape");
  await queue.clock!.runFor(50);
  await queue.keyboard.press("down");
  await queue.clock!.runFor(2000);
  expect(queue.accessibility("id:approval-option:yes")!.selected).toBe(true);
  await queue.type("id:queue-input:q1", " then");
  await queue.keyboard.press("tab");
  await queue.clock!.runFor(1100);
  await queue.keyboard.press("1");
  expect(["queue", did(queue), queue.count("id:queue-input:q1")]).toEqual(["queue", "-", 1]);
  const draft = await up([ask("a")]);
  await draft.type("id:composer-input", "one");
  await draft.keyboard.press("escape");
  await draft.clock!.runFor(50);
  await draft.keyboard.press("down");
  await draft.clock!.runFor(2000);
  expect(draft.accessibility("id:approval-option:yes")!.selected).toBe(true);
  await draft.type("id:composer-input", " two");
  await draft.keyboard.press("escape");
  await draft.clock!.runFor(1100);
  await draft.keyboard.press("1");
  expect(["draft", did(draft)]).toEqual(["draft", "-"]);
  await draft.keyboard.press("down");
  await draft.clock!.runFor(600);
  await draft.keyboard.press("1");
  expect(["draft, turned", did(draft)]).toEqual(["draft, turned", "chose:a:yes"]);
  const own = await up([form("f")]);
  await own.type("id:question-text:q", "Ann");
  await own.keyboard.press("escape");
  await own.keyboard.press("down");
  await own.clock!.runFor(2000);
  await own.type("id:question-text:q", "a");
  await own.clock!.runFor(1100);
  await own.keyboard.press("escape");
  await own.keyboard.press("escape");
  expect(["answer", did(own)]).toEqual(["answer", "-"]);
});

test("T227: a press is a mouse's only with a click told of it and a press-down on the same key since: one let go elsewhere is forgotten in a moment, as at an edit or the focus moving on", async () => {
  const at = (clickCount: number) => ({ clickCount }) as PressEvent;
  const gate = () => answerGate({ shown: () => "a", closed: () => false, own: () => false });
  const cases: [string, (g: ReturnType<typeof gate>) => unknown, PressEvent | undefined, string][] = [
    ["a click", () => {}, at(1), "pointer"],
    ["a double click", () => {}, at(2), "pointer"],
    ["let go on the key", (g) => g.up(), at(1), "pointer"],
    ["Space", () => {}, at(0), "keys"],
    ["no word of what pressed it", () => {}, undefined, "keys"],
    ["let go elsewhere, a while ago", (g) => (g.up(), new Promise((r) => setTimeout(r, 200))), at(1), "keys"],
    ["an answer edited since", (g) => g.forget(), at(1), "keys"],
    ["the focus moved since", async (g) => (await new Promise((r) => setTimeout(r, 200)), g.focused()), at(1), "keys"],
    ["the focus came with the press", (g) => g.focused(), at(1), "pointer"],
  ];
  for (const [name, between, e, by] of cases) {
    const g = gate();
    g.down("submit")(at(1));
    await between(g);
    expect([name, g.hand("submit", e)]).toEqual([name, by]);
  }
  const g = gate();
  g.down("submit")(at(1));
  expect(["another key", g.hand("skip", at(1))]).toEqual(["another key", "keys"]);
});

test("T227: a mouse press on Submit dragged off it answers nothing, and Space on it just after another edit does not either", async () => {
  const app = await up([form("f")]);
  await app.type("id:question-text:q", "Ann");
  await app.clock!.runFor(3000);
  await app.drag("id:question-submit", { y: -300 });
  await app.type("id:question-text:q", "a");
  await app.keyboard.press("tab");
  await app.clock!.runFor(70);
  await app.keyboard.press("space");
  expect(did(app)).toBe("-");
  await app.clock!.runFor(600);
  await app.press("id:question-submit");
  expect(did(app)).toBe('gave:f:accept:[{"id":"q","text":"Anna"}]');
});

test("T227: with words of the user's own in an answer Submit and Skip reached with Tab take no Space for half a second, then do", async () => {
  for (const [name, tabs, then] of [["submit", 1, 'gave:f:accept:[{"id":"q","text":"Ann"}]'], ["skip", 2, "chose:f:decline"]] as const) {
    const app = await up([form("f")]);
    await app.type("id:question-text:q", "Ann");
    await app.clock!.runFor(3000);
    for (let i = 0; i < tabs; i++) await app.keyboard.press("tab");
    await app.keyboard.press("space");
    await app.clock!.runFor(400);
    await app.keyboard.press("space");
    expect([name, did(app)]).toEqual([name, "-"]);
    await app.clock!.runFor(150);
    await app.keyboard.press("space");
    expect([name, did(app)]).toEqual([name, then]);
  }
});

test("T227: a request standing in for an input with words in it takes neither a digit nor Return, nor Space on its Stop just reached with Tab; a mouse answers it at once", async () => {
  const app = await open("./Approval.fixture.tsx", VIEW);
  app.clock!.pause();
  await app.host.send("room", 200);
  await app.type("id:composer-input", "words");
  await app.host.send("asks", [ask("a")]);
  await app.clock!.runFor(3000);
  expect(app.count("id:composer-input")).toBe(0);
  for (const key of ["1", "enter", "tab", "space"]) await app.keyboard.press(key);
  await app.clock!.runFor(400);
  await app.keyboard.press("space");
  expect(did(app)).toBe("-");
  await app.press("id:approval-option:no");
  expect(did(app)).toBe("chose:a:no");
});

test("T227: two requests in a row whose options have the same ids: Space pressed again and again, or a double click, answers the first one only, until the second has stood for half a second", async () => {
  const keyed = await up([ask("a"), ask("b")]);
  for (let i = 0; i < 9; i++) {
    await keyed.keyboard.press("space");
    await keyed.clock!.runFor(50);
  }
  expect([did(keyed), keyed.shows("text:do b")]).toEqual(["chose:a:yes", true]);
  await keyed.clock!.runFor(200);
  await keyed.keyboard.press("space");
  expect(did(keyed)).toBe("chose:b:yes");
  const clicked = await up([ask("a"), ask("b")]);
  await clicked.press("id:approval-option:yes");
  await clicked.press("id:approval-option:yes").catch((e) => expect(String(e).includes("disabled")).toBe(true));
  expect([did(clicked), clicked.shows("text:do b"), clicked.enabled("id:approval-option:yes")]).toEqual(["chose:a:yes", true, false]);
  await clicked.clock!.runFor(550);
  await clicked.press("id:approval-option:yes");
  expect(did(clicked)).toBe("chose:b:yes");
});

test("T227 property: over typing, leaving the input, editing a queued message, turning and writing on, Tab, arrows, Escape, new requests, stepping between them, settings over the session and time, no request is answered before it has stood for half a second, nor by a key while the user writes or within half a second of turning to it", async () => {
  const seen = tally("answered by a key", "answered by a mouse", "answered by a mouse while writing", "a key refused while writing", "a key refused just after turning", "a key refused on a request just shown", "a mouse finds it not to be pressed yet", "refused under settings", "written on after turning, then a digit");
  await forAll(80, async (rng, log) => {
    const app = await open("./Approval.fixture.tsx", VIEW);
    app.clock!.pause();
    await app.host.send("queue");
    let now = 0;
    let made = 0;
    let asks: string[] = [];
    let covered = false;
    let inInput = false;
    let [words, editing] = [false, false];
    /** When the request on the screen came there, the user last wrote or opened something, and last changed a text. */
    let [shown, begun, edited] = [-1e9, -1e9, -1e9];
    /** When the user may last have turned to the request: a key turns to it only from where the focus is, which the test cannot see, so each may be so. */
    let turns = [-1e9];
    let on: string | null = null;
    const run = async (ms: number) => (await app.clock!.runFor(ms), (now += ms));
    const title = () => app.texts().find((x) => x.startsWith("do ")) ?? null;
    const writesSince = (t: number) => ((words || editing) && begun >= t) || (now - edited < 1000 && edited >= t);
    const writes = () => turns.every(writesSince);
    /** A press, unless a menu a key opened lies over it. */
    const touch = (what: string) => app.press(what).then(() => true, (e) => (expect(String(e).includes("covered")).toBe(true), false));
    const turn = () => void turns.push(now);
    for (let step = 0; step < 45; step++) {
      let op = rng.pick(["type", "on", "again", "again", "again", "clear", "leave", "queue", "cancel", "tab", "arrow", "escape", "digit", "digit", "enter", "enter", "space", "space", "mouse", "mouse", "ask", "ask", "next", "cover", "wait", "wait", "wait"]);
      if (op === "again" && (!editing || covered || !turns.some((t) => t >= begun))) continue;
      if (op === "again") {
        // Back to what was being written after a turn, on with it, and out of the field.
        await app.type("id:queue-input:q1", "y");
        [begun, edited] = [now, now];
        await app.keyboard.press("escape");
        await run(50);
        await run(1100);
        [op, inInput] = ["digit", false];
        seen.saw("written on after turning, then a digit", app.value("id:queue-input:q1")!.endsWith("y"));
      }
      const was = did(app);
      const [wrote, stood] = [writes(), now - shown];
      const keys = turns.some((t) => !writesSince(t) && now - t >= 500);
      let by: "keys" | "mouse" | null = null;
      if (op === "type" && !covered && app.count("id:composer-input")) {
        await app.type("id:composer-input", "x");
        [words, inInput, begun, edited] = [true, true, now, now];
      } else if (op === "on" && editing && !covered) {
        await app.type("id:queue-input:q1", "y");
        [inInput, begun, edited] = [true, now, now];
      } else if (op === "clear" && words && !covered && app.count("id:composer-input")) {
        await app.clear("id:composer-input");
        [words, inInput, edited] = [false, true, now];
      } else if (op === "leave" && inInput) {
        await app.keyboard.press("escape");
        await run(50);
        inInput = false;
      } else if (op === "queue" && !editing && !covered) {
        await touch("id:queue-edit:q1");
      } else if (op === "cancel" && editing && !covered) {
        await touch("id:queue-discard:q1");
      } else if (op === "tab") {
        await app.keyboard.press("tab");
        inInput = false;
        turn();
      } else if (op === "arrow" && !inInput) {
        await app.keyboard.press(rng.pick(["up", "down"]));
        if (!covered) turn();
      } else if (["escape", "digit", "enter", "space"].includes(op) && !inInput) {
        await app.keyboard.press(op === "digit" ? rng.pick(["1", "2"]) : op);
        by = "keys";
      } else if (op === "mouse" && asks.length && !covered) {
        const can = app.enabled("id:approval-option:no");
        expect([[...log], can]).toEqual([[...log], stood >= 500]);
        seen.saw("a mouse finds it not to be pressed yet", !can);
        by = can && (await touch("id:approval-option:no")) ? "mouse" : null;
      } else if (op === "ask" && asks.length < 3) {
        asks.push(`r${++made}`);
        await app.host.send("asks", asks.map(ask));
      } else if (op === "next" && asks.length > 1 && !covered) {
        await touch("id:approval-next");
      } else if (op === "cover") {
        covered = !covered;
        await app.host.send("cover", covered);
        if (!covered) shown = now;
      } else if (op === "wait") await run(rng.pick([100, 300, 450, 550, 1100]));
      else continue;
      log.push(`${op}@${now}`);
      const answered = did(app) !== was && did(app).startsWith("chose:");
      if (answered) {
        expect([[...log], by !== null, covered, stood >= 500, by === "mouse" || keys]).toEqual([[...log], true, false, true, true]);
        asks = asks.filter((id) => !did(app).startsWith(`chose:${id}:`));
      }
      // The input card's own Stop, which stands beside the request, ends them all.
      if (did(app) !== was && did(app) === "stopped") asks = [];
      // Tab reaches the other keys too, so what the user has open is read off the screen.
      if (app.count("id:composer-input")) words = app.value("id:composer-input") !== "";
      const opened = app.count("id:queue-discard:q1") > 0;
      if (opened && !editing) begun = now;
      editing = opened;
      if (by === "keys" && (op === "escape" || op === "space") && !covered) turn();
      if (by === "mouse") turns = [now];
      seen.saw("answered by a key", answered && by === "keys");
      seen.saw("answered by a mouse", answered && by === "mouse");
      seen.saw("answered by a mouse while writing", answered && by === "mouse" && wrote);
      const refused = by === "keys" && op !== "space" && !answered && on !== null;
      seen.saw("a key refused while writing", refused && !covered && wrote && stood >= 500);
      seen.saw("a key refused just after turning", refused && !covered && !wrote && !keys && stood >= 500);
      seen.saw("a key refused on a request just shown", refused && !covered && keys && stood < 500);
      seen.saw("refused under settings", refused && covered);
      if (title() !== on) [on, shown] = [title(), now];
    }
  });
  seen.all();
}, 120_000);
