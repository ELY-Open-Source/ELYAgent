import { expect, open, test } from "nsh/test";
import { forAll } from "./prop";
import { tally } from "./tally";

type Asked = { link: number; id: number; method: string };
const AGENT = { decl: { id: "a", name: "Agent A", detect: "a", command: ["a"] }, builtin: true, found: { id: "a", path: "/a", version: { Ok: "1.0.0" } }, enabled: { on: true, models: ["m"], manual: [] }, checks: null, fit: "worker", checking: false, login: false };

/** The whole app over a Core with `sessions` sessions. */
async function whole(width: number, height: number, sessions = 1, storage: Record<string, string> = {}) {
  let due: Asked[] = [];
  const list = Array.from({ length: sessions }, (_, i) => ({ id: `s${i}`, dir: "/w/pay", agent: "a", title: `Title ${i}`, status: "waiting", goal: false, created: 1, active: 9 - i, rev: 1 }));
  const skills = Array.from({ length: 30 }, (_, i) => ({ name: `skill-${i}`, description: `Skill ${i}`, path: `/s/skill-${i}`, enabled: true }));
  const results: Record<string, unknown> = { "sessions.list": { sessions: list, more: false }, "agents.list": { agents: [AGENT], catalog: null }, "workflows.list": [], "automations.list": [], "link.get": { via: null, online: false, revoked: false, expired: false }, "session.git": null, "thread.read": [], "skills.list": { skills, more: false }, "dirs.list": { path: "/w", parent: null, dirs: Array.from({ length: 40 }, (_, i) => `d${i}`), more: false } };
  const app = await open("./App.props.fixture.tsx", {
    width, height, platform: "windows", reducedMotion: true, storage,
    network: { "GET http://127.0.0.1:1/api/machines": () => ({ body: [{ id: "local", name: "here", online: true }] }) },
    modules: {
      os: { homedir: "/none" }, "fs/promises": { readFile: JSON.stringify({ port: 1, token: "t" }) },
      websocket: { connect: (url: string) => (url.startsWith("ask:") && due.push(JSON.parse(url.slice(4)) as Asked), { url }) },
      "ely/app": { "DesktopCore.ensureStarted": () => "none", "DesktopCore.realign": () => "current" },
    } as never,
  });
  const answer = async () => {
    for (let round = 0; round < 12 && due.length; round++) {
      const now = due;
      due = [];
      for (const a of now) await app.host.send("frames", { link: a.link, frames: [a.method === "dial" ? { type: "hello", version: 4 } : a.method in results ? { type: "reply", id: a.id, reply: { method: a.method, result: results[a.method] } } : { type: "fail", id: a.id, error: { kind: "bad_request", message: a.method } }] });
    }
  };
  await app.waitUntil(() => due.length > 0);
  await answer();
  await app.waitFor("id:composer-card");
  await answer();
  const box = (id: string) => app.layout(`id:${id}`)!;
  return { app, answer, box };
}
type Whole = Awaited<ReturnType<typeof whole>>;
type Box = { y: number; height: number };
const middle = (b: Box) => b.y + b.height / 2;
/** Where a new session's composer starts: half of what an empty one, 150 high, leaves of the main column. */
const start = (column: Box) => column.y + Math.round((column.height - 150) / 2);
/** The composer starts where the column's height alone says, or ends at the column's bottom once it is too high for that; which of the two. */
function placed({ box }: Whole, at: string) {
  const [column, composer] = [box("thread"), box("composer")];
  const bottom = column.y + column.height;
  const free = column.height >= 520 && start(column) + composer.height <= bottom;
  expect([at, composer.y]).toEqual([at, free ? start(column) : bottom - composer.height]);
  const header = box("thread-header");
  expect([at, composer.y >= header.y + header.height]).toEqual([at, true]);
  return free;
}
const eight = Array.from({ length: 8 }, (_, i) => `line ${i}`).join("\n");
const visit = async ({ app, answer }: Whole, id: string) => {
  await app.press(`id:session:local:${id}`);
  await answer();
  await app.waitFor("id:panel-toggle");
};
const back = async ({ app, answer }: Whole) => {
  await app.keyboard.press("mod+n");
  await answer();
  await app.waitUntil(() => !app.shows("id:panel-toggle"));
};
/** Drops a file that cannot be read: only an error comes of it. */
const refuse = async ({ app }: Whole) => {
  await app.dropFiles("id:composer-card", ["file:///C:/none/huge.png"]);
  await app.waitFor("id:attach-error");
};

test("T231: a new session's composer stands in the middle of the main column at any width, with the sidebar or without, in every conversation width, 16 pt above it where the status line folds into the card, and at the bottom of one under 520 high; the first-run card keeps it at the bottom", async () => {
  const seen = tally("in the middle", "at the bottom", "with the sidebar away", "with its status line folded into the card");
  for (const kind of ["narrow", "default", "wide", "full"]) {
    const { app, box } = await whole(1440, 900, 1, { "settings.width": kind });
    for (const [width, height] of kind === "default" ? [[1440, 900], [900, 900], [720, 700], [1100, 556], [1100, 555], [1100, 480], [1600, 1200]] : [[1440, 900], [1600, 1200]]) {
      await app.setViewport(width, height);
      for (const away of [false, true]) {
        if (away) await app.keyboard.press("mod+b");
        await app.wait(50);
        const [column, composer] = [box("thread"), box("composer")];
        const at = `${kind} ${width}x${height}${away ? " no sidebar" : ""}`;
        const centered = column.height >= 520;
        const above = app.shows("id:composer-status") ? 0 : 16;
        if (centered) expect([at, Math.abs(middle(column) - middle(composer) - above) <= 1]).toEqual([at, true]);
        else expect([at, composer.y + composer.height]).toEqual([at, column.y + column.height]);
        const card = box("composer-card");
        expect([at, Math.abs(card.x + card.width / 2 - (column.x + column.width / 2)) <= 1]).toEqual([at, true]);
        seen.saw("in the middle", composer.y + composer.height < column.y + column.height - 100);
        seen.saw("at the bottom", !centered);
        seen.saw("with the sidebar away", !app.shows("id:sidebar"));
        seen.saw("with its status line folded into the card", centered && !app.shows("id:composer-status"));
        if (away) await app.keyboard.press("mod+b");
      }
    }
  }
  const first = await whole(1200, 800, 0);
  await first.app.waitFor("text:Get started");
  const [column, composer] = [first.box("thread"), first.box("composer")];
  expect(composer.y + composer.height).toBe(column.y + column.height);
  seen.all();
}, 120_000);

test("T231: what is typed in the middle, a menu and a refusal grow the composer down from where it stands and up only from the column's bottom, all of it in view; emptied, it is back where it stood", async () => {
  for (const height of [900, 560]) {
    const { app, answer, box } = await whole(1200, height);
    const rest = box("composer").y;
    const inside = (id: string) => {
      const [b, column] = [app.layout(`id:${id}`)!, box("thread")];
      expect([height, id, !b.clipped && b.y >= column.y && b.y + b.height <= column.y + column.height]).toEqual([height, id, true]);
    };
    await app.type("id:composer-input", "1\n2\n3\n4");
    expect([height, box("composer").y]).toEqual([height, rest]);
    await app.clear("id:composer-input");
    await app.type("id:composer-input", "/");
    await app.waitUntil(() => app.count("id:composer-suggest:command") === 1);
    await answer();
    await app.waitFor("id:suggest-skill:skill-0");
    await app.wait(300);
    for (const id of ["composer-suggest:command", "suggest-skill:skill-0"]) inside(id);
    const parts = ["composer", "composer-card", "composer-input", "composer-send"];
    for (const id of parts) inside(id);
    expect(box("composer").y).toBeLessThanOrEqual(rest);
    await app.clear("id:composer-input");
    await app.waitUntil(() => box("composer").y === rest);
    for (const [key, menu] of [["new-dir", "new-dir:panel"], ["composer-setup", "composer-setup:panel"]]) {
      await app.press(`id:${key}`);
      await app.waitFor(`id:${menu}`);
      await app.wait(200);
      const m = app.layout(`id:${menu}`)!;
      expect([height, menu, m.y >= 0 && m.y + m.height <= height]).toEqual([height, menu, true]);
      await app.keyboard.press("escape");
      await app.waitUntil(() => app.count(`id:${menu}`) === 0);
    }
    await app.type("id:composer-input", "1\n2\n3\n4\n5\n6\n7\n8\n9\n10");
    await app.press("id:composer-send");
    await answer();
    await app.waitFor("id:composer-error");
    for (const id of [...parts, "composer-error"]) inside(id);
  }
});

test("T231: a draft left for a session and come back to is in the middle again with its text and the caret at its end, ready to type on; the session's composer is at the bottom at once", async () => {
  const { app, answer, box } = await whole(1200, 800);
  const rest = box("composer").y;
  await app.type("id:composer-input", "half a thought");
  await app.press("id:session:local:s0");
  await answer();
  await app.waitFor("id:panel-toggle");
  const [column, composer] = [box("thread"), box("composer")];
  expect(composer.y + composer.height).toBe(column.y + column.height);
  await app.keyboard.press("mod+n");
  await answer();
  await app.waitUntil(() => box("composer").y === rest);
  expect(app.value("id:composer-input")).toBe("half a thought");
  await app.keyboard.press("x");
  expect(app.value("id:composer-input")).toBe("half a thoughtx");
});

test("T231: with a letter typed in a window made higher, whose status line leaves the card, and with that letter gone, a new session's composer starts where the main column's height says", async () => {
  const w = await whole(1200, 600);
  expect(w.app.shows("id:composer-status")).toBe(false);
  await w.app.type("id:composer-input", "a");
  await w.app.setViewport(1200, 900);
  await w.app.waitFor("id:composer-status");
  expect(placed(w, "made higher")).toBe(true);
  await w.app.clear("id:composer-input");
  expect(placed(w, "letter gone")).toBe(true);
});

test("T231: a new session's long draft starts at the same height after a session with a long draft and after one with none", async () => {
  const w = await whole(1200, 900, 2);
  await w.app.type("id:composer-input", eight);
  expect(placed(w, "typed")).toBe(true);
  await visit(w, "s1");
  await back(w);
  expect(placed(w, "after an empty one")).toBe(true);
  await visit(w, "s0");
  await w.app.type("id:composer-input", eight);
  await back(w);
  expect(placed(w, "after a long draft")).toBe(true);
});

test("T231: the error of a file dropped on an empty new session does not move its composer's start", async () => {
  const w = await whole(1200, 900);
  await refuse(w);
  expect(placed(w, "a failed file")).toBe(true);
});

test("T231 property: through any order of typing, clearing, the / list, window heights, the sidebar, conversation widths, visits to a session with a long draft and failed files, a new session's composer starts where the main column's height alone says, until it is too high for that and ends at the column's bottom, under the header", async () => {
  const seen = tally("where the height says", "pushed up from the bottom", "in a column too short for the middle", "with its status line folded into the card", "with the sidebar away", "with an error", "back from a session", "in another conversation width");
  await forAll(6, async (rng, log) => {
    const w = await whole(1200, 900, 1);
    const { app, box } = w;
    await visit(w, "s0");
    await app.type("id:composer-input", eight);
    await back(w);
    const first = box("composer-card").width;
    for (let i = 0; i < 12; i++) {
      const step = rng.pick(["type", "type", "clear", "height", "height", "sidebar", "width", "visit", "error", "list"] as const);
      let away = false;
      if (step === "type") await app.type("id:composer-input", "\nmore".repeat(rng.int(1, 6)));
      if (step === "clear") await app.clear("id:composer-input");
      if (step === "height") await app.setViewport(1200, rng.pick([500, 556, 600, 640, 727, 728, 900, 1100]));
      if (step === "sidebar") await app.keyboard.press("mod+b");
      if (step === "error") await refuse(w);
      if (step === "list") {
        await app.clear("id:composer-input");
        await app.type("id:composer-input", "/");
        await w.answer();
        await app.waitFor("id:suggest-skill:skill-0");
      }
      if (step === "visit") {
        if (!app.shows("id:sidebar")) await app.keyboard.press("mod+b");
        await visit(w, "s0");
        away = app.shows("id:panel-toggle");
        await back(w);
      }
      if (step === "width") {
        await app.keyboard.press("mod+,");
        await app.waitFor("id:settings-page-appearance");
        await app.press(`id:settings-width-${rng.pick(["narrow", "default", "wide", "full"])}`);
        await app.press("id:settings-close");
        await app.waitUntil(() => !app.shows("id:settings-page-appearance"));
      }
      await app.wait(50);
      log.push(`${step} ${box("thread").height}/${box("composer").height}`);
      const short = box("thread").height < 520;
      const free = placed(w, step);
      seen.saw("where the height says", free);
      seen.saw("pushed up from the bottom", !free && !short);
      seen.saw("in a column too short for the middle", short);
      seen.saw("with its status line folded into the card", free && !app.shows("id:composer-status"));
      seen.saw("with the sidebar away", !app.shows("id:sidebar"));
      seen.saw("with an error", app.shows("id:attach-error"));
      seen.saw("back from a session", away);
      seen.saw("in another conversation width", app.shows("id:sidebar") && box("composer-card").width !== first);
    }
  });
  seen.all();
}, 120_000);
