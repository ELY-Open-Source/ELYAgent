import { expect, open, test, type App } from "nsh/test";
import { forAll } from "../prop";
import { tally } from "../tally";
import { isCompactHeight } from "../ui/tokens";

type Box = { x: number; y: number; width: number; height: number };
const show = (b: Box | null) => (b ? `${Math.round(b.x)},${Math.round(b.y)} ${Math.round(b.width)}x${Math.round(b.height)}` : "gone");
const TOP = 24;

/** The view `id` names lies whole between `top` and `bottom` and inside `width`, uncut. */
function whole(app: App, at: string, id: string, top: number, bottom: number, width: number) {
  const box = app.layout(`id:${id}`);
  const fits = box !== null && !box.hidden && !box.clipped && box.y >= top - 0.5 && box.y + box.height <= bottom + 0.5 && box.x >= -0.5 && box.x + box.width <= width + 0.5;
  expect([at, `${id} at ${show(box)} in ${top}..${bottom}, ${width} wide`, fits]).toEqual([at, `${id} at ${show(box)} in ${top}..${bottom}, ${width} wide`, true]);
}

/** The keyboard and screen of one case: upright or sideways, the room above the keyboard never under a landscape phone's 170. */
const SCREENS = [
  { width: 320, height: 568, keyboard: 288 },
  { width: 844, height: 390, keyboard: 220 },
  { width: 812, height: 375, keyboard: 0 },
  { width: 320, height: 640, keyboard: 312 },
];

test("I69 property: at any phone size, keyboard, draft, queue and error, the input, Send and Stop stay whole under the header and above the keyboard, an error shows a line there, the pickers stay in reach, the Workers' strip hides only with the keyboard up on a tight screen, and the panel toggle covers neither header nor card", async () => {
  const app = await open("../mobile/MobileShell.fixture.tsx", { width: 390, height: 844, platform: "ios", safeArea: { top: TOP, bottom: 0, left: 0, right: 0 }, host: {}, clock: {} });
  await app.press("id:session:m1:s3");
  await app.waitFor("id:composer-input");
  let turn = 0;
  const seen = tally("upright", "sideways", "the keyboard up", "the keyboard down", "a tight screen", "a draft of many lines", "an error", "an error on a tight screen", "the queue listed", "the queue folded", "an approval", "the toggle shown");
  await forAll(40, async (rng, log) => {
    const wide = rng.bool();
    const screen = SCREENS[turn++] ?? (wide ? { width: rng.int(568, 932), height: rng.int(320, 430), keyboard: rng.bool() ? rng.int(120, 220) : 0 } : { width: rng.int(320, 430), height: rng.int(568, 932), keyboard: rng.bool() ? rng.int(250, 360) : 0 });
    const { width, height } = screen;
    const keyboard = Math.min(screen.keyboard, height - TOP - 170);
    const lines = rng.pick([0, 1, 3, 12]);
    const queue = rng.pick([0, 1, 10]);
    const error = rng.pick([0, 0, 1, 2, 8, 30]);
    const ask = rng.int(0, 4) === 0;
    log.push(`${width}x${height} keyboard ${keyboard}, ${lines} lines, ${queue} queued, error of ${error}${ask ? ", an approval" : ""}`);
    const at = log.join();
    await app.host.send("ask", false);
    await app.setViewport(width, height);
    await app.host.send("queue", queue);
    await app.host.send("error", error ? Array.from({ length: error }, (_, i) => `reason ${i}`).join("\n") : null);
    await app.host.send("keyboard", keyboard);
    if (app.value("id:composer-input")) await app.clear("id:composer-input");
    if (lines) await app.type("id:composer-input", Array.from({ length: lines }, (_, i) => `line ${i}`).join("\n"));
    await app.host.send("ask", ask);
    if (ask) await app.waitFor("id:approval");
    await app.clock!.runFor(400);
    const header = app.layout("id:thread-header")!;
    const strip = app.layout("id:worker-strip");
    const tight = keyboard > 0 && isCompactHeight(height - TOP - keyboard);
    expect([at, "strip", strip !== null && !strip.hidden]).toEqual([at, "strip", !tight]);
    const top = strip && !strip.hidden ? strip.y + strip.height : header.y + header.height;
    const bottom = height - keyboard;
    const need = ask ? ["approval-stop", "approval"] : ["composer-input", "composer-send", "composer-stop"];
    for (const id of need) whole(app, at, id, top, bottom, width);
    if (ask) {
      // The input stays under the request where both fit whole; a request never shrinks to a strip for it.
      if (app.count("id:composer-input")) for (const id of ["composer-input", "composer-send"]) whole(app, at, id, top, bottom, width);
      if (!tight) expect([at, "the request's height", app.layout("id:approval")!.height >= 120]).toEqual([at, "the request's height", true]);
    }
    if (!ask) {
      expect([at, "input height", app.layout("id:composer-input")!.height >= 16]).toEqual([at, "input height", true]);
      if (error) {
        const notes = app.layout("id:composer-notes")!;
        whole(app, at, "composer-notes", top, bottom, width);
        expect([at, `notes ${show(notes)}`, notes.height >= 16]).toEqual([at, `notes ${show(notes)}`, true]);
      }
      if (!error || !tight) {
        for (const id of ["composer-setup", "composer-goal", "composer-swarm"]) {
          const box = app.layout(`id:${id}`)!;
          const row = app.layout("id:composer-pickers")!;
          if (box.clipped) await app.scroll("id:composer-pickers", box.x < row.x ? box.x - row.x : box.x + box.width - (row.x + row.width));
          whole(app, at, id, top, bottom, width);
        }
      }
      if (queue) {
        const listed = app.shows("id:queue");
        expect([at, "the queue or its count", listed !== app.shows("id:composer-queue-count")]).toEqual([at, "the queue or its count", true]);
        // Under 375 high, the lowest phone on its side the app is checked on, a queue may have no whole row to list in.
        if (keyboard === 0 && !error && height >= 375) expect([at, "the queue's list with the keyboard down", listed]).toEqual([at, "the queue's list with the keyboard down", true]);
      }
    }
    const toggle = app.layout("id:panel-toggle");
    const card = app.layout(ask ? "id:approval" : "id:composer")!;
    if (toggle && !toggle.hidden) {
      const where = `toggle ${show(toggle)} between ${top} and ${show(card)}`;
      expect([at, where, toggle.y >= top - 0.5 && toggle.y + toggle.height <= card.y + 0.5]).toEqual([at, where, true]);
    }
    const root = app.layout("id:mobile-root")!;
    const [folded, asked, failed] = [strip === null || strip.hidden, app.shows("id:approval"), app.shows("id:composer-error")];
    const under = root.y + root.height - card.y - card.height;
    seen.saw("sideways", root.width > root.height);
    seen.saw("upright", root.width < root.height);
    seen.saw("the keyboard up", under >= 120);
    seen.saw("the keyboard down", under < 120);
    seen.saw("a tight screen", folded);
    seen.saw("an approval", asked);
    seen.saw("a draft of many lines", !asked && (app.value("id:composer-input") ?? "").split("\n").length === 12);
    seen.saw("an error", failed);
    seen.saw("an error on a tight screen", failed && folded);
    seen.saw("the queue listed", !asked && app.shows("id:queue"));
    seen.saw("the queue folded", !asked && app.shows("id:composer-queue-count"));
    seen.saw("the toggle shown", toggle && !toggle.hidden);
  });
  seen.all();
}, 300_000);

test("I69 property: on a phone, however long a refused answer's reason, the request keeps a scrolling body and its keys row stays whole under the header and above the keyboard", async () => {
  const app = await open("./Tight.props.fixture.tsx", { width: 844, height: 390, platform: "android", host: {}, clock: {} });
  let turn = 0;
  const seen = tally("upright", "sideways", "a long reason", "no reason", "messages queued behind it", "four options");
  await forAll(40, async (rng, log) => {
    const [width, height] = turn === 0 ? [844, 390] : rng.bool() ? [rng.int(568, 932), rng.int(340, 430)] : [rng.int(320, 430), rng.int(568, 932)];
    const keyboard = turn === 0 ? 220 : rng.int(120, height - 170);
    const reason = turn++ === 0 ? 30 : rng.pick([0, 1, 4, 30]);
    const options = rng.int(1, 4);
    const queue = rng.pick([0, 3]);
    log.push(`${width}x${height} keyboard ${keyboard}, ${options} options, a reason of ${reason}, ${queue} queued`);
    const at = log.join();
    await app.setViewport(width, height);
    await app.host.send("show", {
      keyboard,
      queue,
      failure: reason ? Array.from({ length: reason }, (_, i) => `reason ${i}`).join("\n") : null,
      asks: [{ id: "a", request: { tool: { id: "t", title: "Run a build", kind: "execute", input: { command: "cargo build" } }, options: Array.from({ length: options }, (_, i) => ({ id: `o${i}`, name: `Option ${i}`, kind: "allow_once" })) } }],
    });
    await app.waitFor("id:approval-body");
    await app.clock!.runFor(400);
    if (!isCompactHeight(height - keyboard)) return;
    whole(app, at, "approval", 56, height - keyboard, width);
    whole(app, at, "approval-keys", 56, height - keyboard, width);
    const body = app.layout("id:approval-body")!;
    expect([at, `body ${show(body)}`, body.height >= 20]).toEqual([at, `body ${show(body)}`, true]);
    if (reason) expect([at, "the reason scrolls with the request", app.count("id:approval-body >> id:approval-error")]).toEqual([at, "the reason scrolls with the request", 1]);
    const screen = app.layout("id:screen")!;
    const why = app.accessibility("id:approval-error")?.name ?? null;
    seen.saw("sideways", screen.width > screen.height);
    seen.saw("upright", screen.width < screen.height);
    seen.saw("a long reason", why?.includes("reason 29"));
    seen.saw("no reason", why === null);
    seen.saw("messages queued behind it", app.shows("id:composer-queue-count"));
    seen.saw("four options", app.count("id:approval-option:o3") > 0);
  });
  seen.all();
}, 120_000);

test("I69 property: at any width the conversation and the input card share one left edge and width, on a phone and a desktop", async () => {
  const seen = tally("narrower than the column", "wider than the column");
  for (const platform of ["ios", "windows"] as const) {
    const app = await open("./Composer.fixture.tsx", { width: 1000, height: 800, platform, storage: { scenario: "existing" }, clock: {} });
    await app.waitFor("id:composer-card");
    await app.waitFor("id:block:user:1");
    let turn = 0;
    await forAll(12, async (rng, log) => {
      const width = [320, 359, 360, 361][turn++] ?? rng.int(320, platform === "ios" ? 932 : 1600);
      log.push(`${platform} ${width}`);
      await app.setViewport(width, 800);
      await app.clock!.runFor(50);
      const [card, block] = [app.layout("id:composer-card")!, app.layout("id:block:user:1")!];
      expect([log.join(), block.x, block.width]).toEqual([log.join(), card.x, card.width]);
      seen.saw("wider than the column", card.width >= 700);
      seen.saw("narrower than the column", card.width < 700);
    });
  }
  seen.all();
}, 120_000);

test("T227: a request in a window too short for it and the input card takes the card's place, whole and with its options in reach; in a taller one both stand whole", async () => {
  const app = await open("./Tight.props.fixture.tsx", { width: 900, height: 700, platform: "windows", host: {}, clock: {} });
  for (const [height, both] of [[700, true], [500, true], [400, true], [340, false], [320, false]] as const) {
    await app.setViewport(900, height);
    await app.host.send("show", { keyboard: 0, queue: 0, failure: null, asks: [{ id: "a", request: { tool: { id: "t", title: "Run a build", kind: "execute", input: { command: "cargo build" } }, options: ["o0", "o1"].map((id) => ({ id, name: id, kind: "allow_once" })) } }] });
    await app.waitFor("id:approval-option:o0");
    await app.clock!.runFor(400);
    expect([height, app.count("id:composer-input") > 0]).toEqual([height, both]);
    for (const id of ["approval", "approval-option:o0", ...(both ? ["composer-input", "composer-send"] : ["approval-stop"])]) whole(app, String(height), id, 56, height, 900);
    expect([height, app.layout("id:approval-body")!.height >= 28]).toEqual([height, true]);
  }
});

test("T227: beside a failed send's note a long request, whole itself, takes less than half a line from the input card until it takes its place", async () => {
  const app = await open("./Tight.props.fixture.tsx", { width: 320, height: 700, platform: "ios", host: {}, clock: {} });
  const cards: number[] = [];
  let gone = 0;
  for (let height = 340; height <= 560; height += 10) {
    await app.setViewport(320, height);
    await app.host.send("show", { keyboard: 0, queue: 0, failure: null, note: "Failed to send", asks: [{ id: "a", request: { tool: { id: "t", title: "Run a build", kind: "execute", input: { command: "cargo build && ".repeat(60) } }, options: Array.from({ length: 6 }, (_, i) => ({ id: `o${i}`, name: `Option ${i}`, kind: "allow_once" })) } }] });
    await app.waitFor("id:approval-option:o0");
    await app.clock!.runFor(400);
    for (const id of ["composer-error", "approval"]) whole(app, String(height), id, 56, height, 320);
    if (app.count("id:composer-card")) cards.push(Math.round(app.layout("id:composer-card")!.height));
    else gone++;
  }
  expect([gone > 3, cards.length > 8, Math.max(...cards) - Math.min(...cards) < 11]).toEqual([true, true, true]);
});
