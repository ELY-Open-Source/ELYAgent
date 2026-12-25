import { expect, open, test } from "nsh/test";
import { openSetup } from "../composer/openSetup";
import { forAll } from "../prop";
import { tally } from "../tally";

type Box = { x: number; y: number; width: number; height: number };
const show = (b: Box | null) => (b ? `${Math.round(b.x)},${Math.round(b.y)} ${Math.round(b.width)}x${Math.round(b.height)}` : "gone");

/** Windows and what they hold that came up short before, ahead of the drawn ones. */
const FIRST = [
  { width: 720, height: 480, lines: 0, queue: 10, error: 2, chips: 0, edit: true, menu: true },
  { width: 900, height: 420, lines: 10, queue: 10, error: 1, chips: 2, edit: false, menu: false },
  { width: 1200, height: 480, lines: 8, queue: 0, error: 0, chips: 0, edit: false, menu: false },
  { width: 900, height: 340, lines: 10, queue: 10, error: 1, chips: 2, edit: false, menu: false },
];

test("I69 property: in any desktop window, sidebar and dock width, header, conversation and input card stack in one column at least 400 wide beside the dock or under one laid below the header, the toggle stays in reach, the conversation keeps 120 pt, and queue, attachments and menu each show a whole row or fold to a count", async () => {
  const app = await open("./Column.props.fixture.tsx", { width: 1000, height: 700, platform: "windows", host: {}, clock: {} });
  await app.waitFor("id:composer-input");
  let turn = 0;
  const seen = tally("the dock beside", "the dock under the header", "the dock held to its widest", "the queue listed", "the queue folded", "files listed", "files folded", "the menu", "an edited message", "an error", "a sidebar that gives way", "the sidebar folded away for the dock");
  await forAll(40, async (rng, log) => {
    const c = FIRST[turn++] ?? { width: rng.int(720, 1600), height: rng.bool() ? rng.int(480, 640) : rng.int(480, 1000), lines: rng.pick([0, 1, 3, 12]), queue: rng.pick([0, 1, 10]), error: rng.pick([0, 0, 1, 2, 12]), chips: rng.pick([0, 0, 2, 12]), edit: rng.bool(), menu: rng.int(0, 2) === 0 };
    const sidebar = rng.int(220, 420);
    const dock = rng.bool() ? rng.int(240, 800) : null;
    const long = rng.bool();
    const edit = c.edit && c.queue > 0;
    log.push(`${c.width}x${c.height}, sidebar ${sidebar}, dock ${dock}, ${c.lines} lines, ${c.queue} queued${edit ? " one being edited" : ""}, error of ${c.error}, ${c.chips} files${c.menu ? ", the @ menu" : ""}${long ? ", long names" : ""}`);
    const same = (what: string, got: unknown, want: unknown) => expect([log.join(), what, got]).toEqual([log.join(), what, want]);
    await app.setViewport(c.width, c.height);
    await app.host.send("show", { sidebar, dock: dock ?? 360, queue: c.queue, error: c.error, chips: c.chips, long });
    if (app.value("id:composer-input")) await app.clear("id:composer-input");
    await app.clock!.runFor(400);
    if (edit && app.shows("id:queue-edit:q0")) {
      await app.press("id:queue-edit:q0");
      await app.waitFor("id:queue-input:q0");
    }
    const editing = app.shows("id:queue-input:q0");
    const text = c.menu ? "@m" : Array.from({ length: c.lines }, (_, i) => `line ${i}`).join("\n");
    if (text) await app.type("id:composer-input", text);
    if (c.menu) await app.waitFor("id:suggest:src/m0.rs");
    if (dock !== null) await app.press("id:panel-toggle");
    await app.clock!.runFor(600);
    const folded = !app.shows("id:sidebar");
    if (folded && rng.bool()) await app.press("id:sidebar-toggle");
    await app.clock!.runFor(600);
    seen.saw("the sidebar folded away for the dock", folded && dock !== null && !app.shows("id:sidebar"));
    const box = (id: string) => app.layout(`id:${id}`);
    const [header, flow, composer, row] = [box("header")!, box("flow")!, box("composer")!, box("thread-row")!];
    same(`stacked ${show(header)} ${show(flow)} ${show(composer)}`, [flow.y - (header.y + header.height), composer.y - (flow.y + flow.height), flow.x - header.x, composer.x - header.x, flow.width - header.width, composer.width - header.width], [0, 0, 0, 0, 0, 0]);
    same(`conversation ${show(flow)}`, flow.height >= 120, true);
    same(`column ${show(flow)}`, flow.width >= 400, true);
    const toggle = box("panel-toggle")!;
    if (dock !== null) {
      const panel = box("dock-panel")!;
      const beside = panel.x >= flow.x + flow.width - 0.5 && panel.y <= header.y + 0.5;
      const below = panel.y >= header.y + header.height - 0.5 && Math.abs(panel.x + panel.width - (row.x + row.width)) <= 0.5;
      same("dock's width", panel.width, Math.min(Math.max(240, Math.min(Math.floor(row.width / 2), row.width - 400)), dock));
      same(`dock ${show(panel)} by ${show(flow)} in ${show(row)}`, row.width >= 640 ? beside : below, true);
      seen.saw("the dock beside", beside);
      seen.saw("the dock under the header", below);
      seen.saw("the dock held to its widest", panel.width < dock);
    }
    same(`toggle ${show(toggle)}`, app.enabled("id:panel-toggle") && !toggle.clipped && toggle.x + toggle.width <= c.width, true);
    if (dock !== null) {
      await app.press("id:panel-toggle");
      await app.clock!.runFor(400);
      same("the toggle closes the dock", app.shows("id:dock-panel"), false);
    }
    const top = box("composer")!.y;
    const whole = (id: string, least = 1) => {
      const b = box(id);
      same(`${id} ${show(b)} in ${Math.round(top)}..${c.height}`, b !== null && !b.clipped && b.height >= least && b.y >= top - 0.5 && b.y + b.height <= c.height + 0.5, true);
    };
    for (const id of ["composer-send", "composer-stop"]) whole(id);
    whole("composer-input", 20);
    if (c.error) whole("composer-notes", 16);
    if (c.menu) whole("suggest:src/m0.rs", 28);
    if (editing) {
      // Its field may scroll within the queue's row, a line of it in view.
      const [field, list] = [box("queue-input:q0")!, box("queue-list")!];
      const line = Math.min(field.y + field.height, list.y + list.height, c.height) - Math.max(field.y, list.y, top);
      same(`edited message ${show(field)} in ${show(list)}`, line >= 16, true);
    }
    if (c.queue) same("the queue or its count", app.shows("id:queue") !== app.shows("id:composer-queue-count"), true);
    if (c.chips) {
      if (app.shows("id:composer-attachments")) whole("composer-attachments", 32);
      else whole("composer-attachments-count");
    }
    seen.saw("the menu", app.shows("id:suggest:src/m0.rs"));
    seen.saw("an edited message", app.shows("id:queue-input:q0"));
    seen.saw("an error", app.shows("id:composer-error"));
    seen.saw("a sidebar that gives way", app.shows("id:sidebar") && box("sidebar")!.width < Number(app.accessibility("id:tree")!.label));
    seen.saw("the queue listed", app.shows("id:queue-list"));
    seen.saw("the queue folded", app.shows("id:composer-queue-count"));
    seen.saw("files listed", app.shows("id:composer-attachments"));
    seen.saw("files folded", app.shows("id:composer-attachments-count"));
  });
  seen.all();
}, 300_000);

test("I69 property: at any window width and for any names, the row's buttons are at most 240 wide and whole left of Send, and an open menu hangs from its button's left edge, or its right edge where only that side has room, inside the window, also after the row wraps again under it", async () => {
  const app = await open("../session/SessionView.fixture.tsx", { width: 1000, height: 720, platform: "windows", host: {}, clock: {} });
  await app.waitFor("id:new-dir");
  let turn = 0;
  const name = (rng: { pick: <T>(l: readonly T[]) => T }) => rng.pick(["WS", "Workstation", "Workstation of the platform team in the east building"]);
  const dir = (rng: { pick: <T>(l: readonly T[]) => T }) => rng.pick(["/work/pay", "/work/customer-portal-redesign-2026-migration-staging", "/w/a"]);
  const seen = tally("a button at its widest", "a menu from the left edge", "a menu from the right edge", "a menu still open as the row wraps again", "new-machine", "new-dir", "composer-setup");
  await forAll(16, async (rng, log) => {
    const shape = async () => {
      const [width, machine, folder] = [turn++ === 0 ? 720 : rng.int(720, 1500), name(rng), dir(rng)];
      log.push(`${width} wide, machine ${machine.length}, folder ${folder.length}`);
      await app.setViewport(width, 500);
      await app.host.send("rename", machine);
      await app.host.send("dir", folder);
      await app.clock!.runFor(400);
      return width;
    };
    const same = (what: string, got: unknown, want: unknown) => expect([log.join("; "), what, got]).toEqual([log.join("; "), what, want]);
    await shape();
    const send = app.layout("id:composer-send")!;
    const ids = ["new-machine", "new-dir", "composer-setup", "composer-goal", "composer-swarm"];
    /** How far above Send each button lies: it changes as the row wraps in another way. */
    const lines = () => ids.map((id) => Math.round(app.layout("id:composer-send")!.y - app.layout(`id:${id}`)!.y)).join();
    for (const id of ids) {
      const b = app.layout(`id:${id}`)!;
      same(`${id} ${show(b)} by Send ${show(send)}`, !b.clipped && b.width <= 240.5 && b.x + b.width <= send.x + 0.5, true);
      seen.saw("a button at its widest", b.width > 239);
    }
    const which = rng.pick(["new-machine", "new-dir", "composer-setup"] as const);
    const panel = which === "new-machine" ? "new-machine:menu" : `${which}:panel`;
    log.push(`open ${which}`);
    if (which === "composer-setup") await openSetup(app);
    else await app.press(`id:${which}`);
    await app.waitFor(`id:${panel}`);
    for (const again of [false, true]) {
      const before = lines();
      const width = again ? await shape() : null;
      await app.clock!.runFor(400);
      if (!app.shows(`id:${panel}`)) break;
      const [b, m] = [app.layout(`id:${which}`)!, app.layout(`id:${panel}`)!];
      const whole = width ?? app.layout("id:composer")!.x + app.layout("id:composer")!.width;
      const [right, left] = [whole - 12 - b.x, b.x + b.width - 12];
      const end = right < 360 && left > right;
      same(`${panel} ${show(m)} on ${show(b)} in ${whole}`, [Math.abs(end ? m.x + m.width - (b.x + b.width) : m.x - b.x) <= 1.5, m.width <= Math.min(360, end ? left : right) + 1.5, m.x >= 0 && m.x + m.width <= whole], [true, true, true]);
      const [atLeft, atRight] = [Math.abs(m.x - b.x) <= 1.5, Math.abs(m.x + m.width - (b.x + b.width)) <= 1.5];
      seen.saw(which, app.shows(`id:${panel}`));
      seen.saw("a menu from the left edge", atLeft && !atRight);
      seen.saw("a menu from the right edge", atRight && !atLeft);
      seen.saw("a menu still open as the row wraps again", lines() !== before);
    }
    await app.keyboard.press("escape");
    await app.clock!.runFor(400);
    if (app.shows(`id:${panel}`)) await app.keyboard.press("escape");
    await app.clock!.runFor(400);
  });
  seen.all();
}, 300_000);
