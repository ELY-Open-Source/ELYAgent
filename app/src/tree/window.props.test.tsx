import { expect, open, test } from "nsh/test";
import { forAll } from "../prop";
import { tally } from "../tally";
import type { Session } from "../protocol/Session";
import { ROW, SECTION_KEY, sidebarRows, type ThreadSelection } from "./model";

const MACHINE = { id: "m", name: "Box", online: true };

test("I64 property: over scrolling, pushes, folding, searching and selecting in a long sidebar, every row in view is there at its own place, and rows far out of view are not made", async () => {
  const seen = tally("scrolled far down", "a list cut short while scrolled down", "a folder folded", "a folder opened", "a search", "a search over", "a push while scrolled down", "a session pressed", "unreadable ones listed above, scrolled past", "rows far out of view");
  await forAll(12, async (rng, log) => {
    let opened = false;
    /** What comes next by plan: runs of steps chance seldom strings together. */
    let plan: string[] = [];
    const app = await open("./Window.props.fixture.tsx", { width: 400, height: 520, platform: "windows", host: {} });
    let made = 0;
    const session = (): Session => ({ id: `s${made++}`, dir: `/w/p${rng.int(0, 9)}`, agent: "claude", title: rng.pick(["fix login", "retry", "tidy up"]), status: "waiting", goal: false, created: made, active: rng.int(1, 100_000), rev: 1 }) as Session;
    let sessions = Array.from({ length: rng.int(150, 300) }, session);
    let selected: ThreadSelection | null = null;
    let query = "";
    let shut = new Set<string>([SECTION_KEY.archived]);
    const rows = () => sidebarRows([{ machine: MACHINE, sessions }], selected, query ? new Set() : shut, query).rows;
    const push = async () => {
      await app.host.send("sessions", sessions);
      await app.waitFor(`text:${sessions.length}`);
    };
    const check = async () => {
      const all = rows();
      const wrong = () => {
        const view = app.layout("id:session-list")!;
        const list = app.layout("id:session-rows")!;
        const out: string[] = [];
        if (Math.abs(list.height - (all.length ? all[all.length - 1].y + ROW : 0)) > 0.5) out.push(`list ${list.height}`);
        for (const r of all) {
          const y = list.y + r.y;
          const seen = y + ROW > view.y && y < view.y + view.height;
          const far = y + ROW < view.y - 2 * view.height || y > view.y + view.height * 3;
          const n = seen || far ? app.count(`id:${r.key}`) : 0;
          if (seen && (n !== 1 || Math.abs(app.layout(`id:${r.key}`)!.y - y) > 0.5)) out.push(`${r.key} missing or misplaced`);
          if (far && n !== 0) out.push(`${r.key} made far off`);
        }
        return out.slice(0, 5);
      };
      await app.waitUntil(() => wrong().length === 0, { timeout: 1500 }).catch(() => expect([log.join(), wrong()]).toEqual([log.join(), []]));
    };
    const inView = (kind: string) => {
      const view = app.layout("id:session-list")!;
      const top = app.layout("id:session-rows")!.y;
      return rows().filter((r) => r.kind === kind && top + r.y >= view.y && top + r.y + ROW <= view.y + view.height);
    };

    const expanded = (key: string) => app.accessibility(`id:${key}:toggle`)?.expanded;
    const chosen = (key: string) => app.accessibility(`id:${key}`)?.selected;
    const held = () => Number(app.accessibility("id:held")!.name);
    const down = () => app.layout("id:session-list")!.y - app.layout("id:session-rows")!.y;
    await push();
    await check();
    for (let step = 0; step < 14; step++) {
      if (!plan.length && !query && rng.int(0, 5) === 0) plan = rng.pick([["fold", "fold"], ["wheel:3000", "drop"], ["bad:12", ...(opened ? [] : ["bad"]), "wheel:700", "push"]]).slice();
      const [op, aim] = (plan.shift() ?? rng.pick(["wheel", "wheel", "wheel", "push", "add", "drop", "fold", "search", "press", "bad"])).split(":");
      const low = down();
      /** Counts what the step reached, once its rows are found right. */
      let reached = () => {};
      if (op === "wheel") {
        const y = aim ? Number(aim) : rng.pick([-3000, -200, 90, 700, 3000]);
        log.push(`wheel ${y}`);
        await app.wheel("id:session-list", { y }).catch(() => undefined);
        reached = () => {
          seen.saw("scrolled far down", down() > 1000);
          seen.saw("unreadable ones listed above, scrolled past", app.count("id:skipped-list") === 1 && down() > 0);
          seen.saw("rows far out of view", rows().some((r) => app.count(`id:${r.key}`) === 0));
        };
      } else if (op === "bad") {
        if (!aim && app.layout("id:skipped") && !app.layout("id:skipped")!.clipped && !opened) {
          log.push("open the unreadable ones");
          await app.press("id:skipped");
          opened = true;
        } else {
          const bad = aim ? Number(aim) : rng.pick([0, 2, 12]);
          log.push(`${bad} unreadable`);
          await app.host.send("bad", bad);
        }
      } else if (op === "push" || op === "add" || op === "drop") {
        log.push(op);
        const many = held();
        const mark = inView("session")[0]?.key;
        const place = mark && app.layout(`id:${mark}`)!.y;
        reached = () => {
          seen.saw("a list cut short while scrolled down", low > 1000 && held() < many);
          seen.saw("a push while scrolled down", low > 1000 && held() === many && mark && app.layout(`id:${mark}`)?.y !== place);
        };
        const k = rng.int(0, sessions.length - 1);
        if (op === "push") sessions = sessions.map((s, i) => (i === k ? { ...s, rev: s.rev + 1, active: 100_000 + step } : s));
        else if (op === "add") sessions = [...sessions, session()];
        else sessions = sessions.slice(0, Math.max(3, Math.floor(sessions.length / 2)));
        await push();
      } else if (op === "fold") {
        const folder = inView("folder")[0];
        if (query || !folder) continue;
        log.push(`fold ${folder.key}`);
        const was = expanded(folder.key);
        await app.press(`id:${folder.key}:toggle`);
        reached = () => {
          seen.saw("a folder folded", was === true && expanded(folder.key) === false);
          seen.saw("a folder opened", was === false && expanded(folder.key) === true);
        };
        shut = new Set(shut);
        if (!shut.delete(folder.key)) shut.add(folder.key);
      } else if (op === "search") {
        const was = app.count("id:search-input");
        reached = () => {
          seen.saw("a search", was === 0 && app.count("id:search-input") === 1 && app.value("id:search-input") === "fix");
          seen.saw("a search over", was === 1 && app.count("id:search-input") === 0);
        };
        if (query) {
          log.push("search ends");
          await app.keyboard.press("escape");
          query = "";
        } else {
          log.push("search");
          await app.press("id:search");
          await app.waitFor("id:search-input");
          await app.type("id:search-input", "fix");
          query = "fix";
        }
      } else {
        if (!inView("session").length) continue;
        const row = rng.pick(inView("session"));
        const was = chosen(row.key);
        reached = () => seen.saw("a session pressed", !was && chosen(row.key));
        log.push(`press ${row.key}`);
        await app.press(`id:${row.key}`);
        if (row.kind === "session") selected = { machine: "m", session: row.session.id, thread: "main" };
      }
      await check();
      reached();
    }
  });
  seen.all();
}, 60_000);

test("T212: the row with the keyboard focus stays while it is scrolled away, and Enter still opens it", async () => {
  const app = await open("./Window.props.fixture.tsx", { width: 400, height: 520, platform: "windows", host: {} });
  const sessions = Array.from({ length: 200 }, (_, i) => ({ id: `s${i}`, dir: "/w", agent: "claude", title: `t${i}`, status: "waiting", goal: false, created: i, active: 1000 - i, rev: 1 }) as Session);
  await app.host.send("sessions", sessions);
  await app.waitFor("id:session:m:s2");
  const focused = () => app.viewStyle("id:session-delete:m:s2")!.opacity === 1;
  for (let i = 0; i < 12 && !focused(); i++) await app.keyboard.press("tab");
  expect(focused()).toBe(true);
  await app.wheel("id:session-list", { y: 100 * ROW });
  await app.waitFor("id:session:m:s100");
  expect([app.count("id:session:m:s1"), app.count("id:session:m:s2"), app.count("id:session:m:s3")]).toEqual([0, 1, 0]);
  await app.keyboard.press("enter");
  await app.waitUntil(() => app.accessibility("id:session:m:s2")!.selected === true);
});

test("T212: a row far out of view can be renamed, as the command palette does", async () => {
  const app = await open("./Window.props.fixture.tsx", { width: 400, height: 520, platform: "windows", host: {} });
  const sessions = Array.from({ length: 200 }, (_, i) => ({ id: `s${i}`, dir: "/w", agent: "claude", title: `t${i}`, status: "waiting", goal: false, created: i, active: 1000 - i, rev: 1 }) as Session);
  await app.host.send("sessions", sessions);
  await app.waitFor("id:session:m:s2");
  expect(app.count("id:session:m:s150")).toBe(0);
  await app.host.send("rename", "s150");
  await app.waitUntil(() => app.count("id:rename:m:s150") === 1);
  expect(app.value("id:rename:m:s150")).toBe("t150");
});
