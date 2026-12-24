import { expect, open, test, type App } from "nsh/test";
import { forAll } from "../prop";
import { tally } from "../tally";
import { NUDGE } from "../ui/motion";

type Offsets = { detail: number; worker: number; dir: number; page: number; detailCover: number; detailShown: number; pageShown: number; dirShown: number; dirCover: number };
/** Each layer's view, the top one first. */
const LAYERS = { page: "mobile-settings-page", dir: "mobile-settings-dir", worker: "mobile-worker", detail: "mobile-detail", list: "mobile-list" } as const;
type Motion = { detailX: number; detailShown: number; exitShown: number; exitCover: number };

let reads = 0;
/** Asks the fixture for its animated values as they are on screen now; it answers in a text `<name>:<n>:<json>`. */
async function read<T>(app: App, name: "offsets" | "motion"): Promise<T> {
  const last = app.texts().find((s) => s.startsWith(`${name}:`));
  await app.host.send(`read-${name}`, ++reads);
  await app.waitUntil(() => app.texts().some((s) => s.startsWith(`${name}:`) && s !== last));
  const line = app.texts().find((s) => s.startsWith(`${name}:`))!;
  return JSON.parse(line.slice(line.indexOf("{"))) as T;
}

/** Presses `id` and says what came of it. */
const pressed = (app: App, id: string): Promise<"taken" | "covered" | "gone"> =>
  app.press(`id:${id}`).then(
    () => "taken",
    (e) => (String(e).includes("is covered") ? "covered" : "gone"),
  );
/** Presses `id` if it takes a press now; false when it is gone, covered or takes none. */
const tried = async (app: App, id: string) => (await pressed(app, id)) === "taken";

const PHONE = { width: 390, height: 844, platform: "android" as const, safeArea: { top: 36, bottom: 24, left: 0, right: 0 }, host: {}, clock: {} };

for (const reducedMotion of [false, true]) {
  test(`I68, I70 property: whatever opens, goes back, drags or cancels at whatever moment${reducedMotion ? " under reduced motion" : ""}, a phone layer shows its content only over its whole background, a leaving one takes no press, a closing drawer covers what is under it, the drawer is only over the main thread, and at rest the top layer is whole, in place and goes back on one press`, async () => {
    const seen = tally(...(["detail", "worker", "dir", "page"] as const).flatMap((k) => [`${k} back`, `${k} dragged`, `${k} cancelled`, `${k} predicted back`, `${k} at rest`] as const), "a gesture on a layer on its way out", "a press on a leaving page", "a press under the closing drawer", "the drawer opened", "the list at rest", "one back from rest");
    await forAll(reducedMotion ? 9 : 8, async (rng, log) => {
      const app = await open("./MobileShell.fixture.tsx", { ...PHONE, reducedMotion });
      await app.waitFor("id:session:m1:s1");
      app.clock!.pause();
      let paged = false;
      let leaving = false;
      let opened = false;
      /** One frame's rules. */
      const look = async (at: string) => {
        const o = await read<Offsets>(app, "offsets");
        const say = `${at} ${JSON.stringify(o)}`;
        expect([say, o.detailCover === 1 || o.detailShown === 0, o.dirCover === 1 || o.dirShown === 0]).toEqual([say, true, true]);
        const page = app.shows("id:mobile-settings-page");
        if (page && !paged) expect([say, "the page fades in", o.pageShown < 1]).toEqual([say, "the page fades in", true]);
        paged = page;
        const open = app.shows("id:mobile-detail");
        if (reducedMotion && open && !opened) expect([say, "the background fades in first", o.detailCover < 1]).toEqual([say, "the background fades in first", true]);
        opened = open;
        const main = app.shows("id:mobile-detail") && !app.shows("id:mobile-worker") && app.accessibility("id:mobile-detail >> id:thread-title")?.label !== "New session";
        if (!main) expect([say, "no drawer", app.shows("id:panel-toggle"), app.shows("id:bottom-drawer")]).toEqual([say, "no drawer", false, false]);
        return o;
      };
      const run = async (ms: number) => {
        for (let t = 0; t < ms; t += 32) {
          await app.clock!.runFor(32);
          await look(log.join());
        }
      };
      const there = (layer: keyof typeof LAYERS) => app.shows(`id:${LAYERS[layer]}`);
      const top = () => (["page", "dir", "worker", "detail"] as const).find(there) ?? "list";
      /** The layer a back key was pressed on, until it is gone or a gesture takes it over. */
      let backed: Exclude<ReturnType<typeof top>, "list"> | null = null;
      const settled = () => {
        if (!backed) return;
        const gone = !there(backed);
        seen.saw(`${backed} back`, gone);
        if (gone) backed = null;
      };
      const leaves = () => Number(/leaves:(\d+)/.exec(app.texts().find((s) => s.startsWith("leaves:")) ?? "")?.[1] ?? 0);
      const connects = () => Number(/connects:(\d+)/.exec(app.texts().find((s) => s.startsWith("connects:")) ?? "")?.[1] ?? 0);
      const progress = (phase: string, p: number) => app.host.send("back", { kind: "progress", event: { phase, progress: p } });
      for (let burst = 0; burst < 7; burst++) {
        for (let i = rng.int(2, 5); i > 0; i--) {
          const now = top();
          // A gesture often takes over a layer on its way out.
          const op: string = leaving && now !== "list" && rng.int(0, 3) !== 0 ? rng.pick(["cancel", "cancel", "predict"]) : rng.pick(now === "list" ? ["open", "open", "draft", "settings", "prompt"] : now === "dir" ? ["tab", "tab", "back", "predict", "cancel", "drag"] : ["back", "back", "predict", "cancel", "cancel", "drag", ...(now === "detail" ? ["worker", "worker", "worker", "drawer"] : [])]);
          const o = await read<Offsets>(app, "offsets");
          const going = backed === now && (o[now] > 0 || (now === "page" ? o.pageShown < 1 : now === "detail" && Math.min(o.detailShown, o.detailCover) < 1));
          /** A gesture has the layer: it follows the finger, farther than a leaving one is nudged. */
          let moved = false;
          leaving = op === "back";
          log.push(`${now}:${op}`);
          if (op === "open") await tried(app, "session:m1:s1");
          else if (op === "draft") await tried(app, "new-session");
          else if (op === "settings") await tried(app, "open-settings");
          else if (op === "prompt") await app.host.send("open-connection", true);
          else if (op === "tab") await tried(app, "settings-tab-connection");
          else if (op === "worker") await tried(app, "worker-jump:reviewer");
          else if (op === "drawer") {
            if (await tried(app, "panel-toggle")) {
              await run(rng.pick([24, 480]));
              seen.saw("the drawer opened", app.shows("id:bottom-drawer"));
              if (await tried(app, "panel-close")) {
                await run(24);
                if (app.shows("id:drawer-layer")) {
                  const under = await pressed(app, "mobile-detail >> id:thread-back");
                  expect([log.join(), "a press under the closing drawer", under]).not.toEqual([log.join(), "a press under the closing drawer", "taken"]);
                  seen.saw("a press under the closing drawer", under === "covered");
                }
              }
            }
          } else if (op === "back") {
            const took = await tried(app, now === "page" ? "settings-page-back" : now === "dir" ? "settings-close" : now === "worker" ? "mobile-worker >> id:thread-back" : "mobile-detail >> id:thread-back");
            if (took && now !== "list") backed = now;
            if (took && now === "page") {
              await run(24);
              const before = connects();
              const under = top() === "page" ? await pressed(app, "mock-connect") : "gone";
              expect([log.join(), "a press on a leaving page", connects()]).toEqual([log.join(), "a press on a leaving page", before]);
              seen.saw("a press on a leaving page", under === "covered");
            }
          } else if (op === "drag") {
            const probe = now === "worker" ? "worker-edge-probe" : now === "dir" ? "dir-edge-probe" : now === "page" ? "page-edge-probe" : "detail-edge-probe";
            const held = await app.dragAndHold(`id:${probe}`, { x: rng.pick([30, 120, 300]) }).then(() => true, () => false);
            await run(24);
            moved = held && now !== "list" && (await read<Offsets>(app, "offsets"))[now] > Math.max(NUDGE, o[now]);
            if (held) await app.drop();
          } else {
            await progress("start", 0.05);
            await run(rng.pick([0, 24]));
            const far = rng.pick([0.2, 0.7]);
            await progress("move", far);
            moved = now !== "list" && Math.abs((await read<Offsets>(app, "offsets"))[now] - far * PHONE.width) < 1;
            if (op === "cancel") await progress("cancel", 0.2);
            else {
              await progress("end", 0.7);
              await app.host.send("back", { kind: "press" });
            }
          }
          // Up to the middle of a leaving layer's second half, when its content is gone and its background is going.
          await run(rng.pick(reducedMotion ? (leaving ? [32, 128, 160, 192] : [0, 32, 160, 256]) : leaving ? [32, 256, 320, 384] : [0, 32, 160, 320]));
          if (moved && now !== "list") {
            backed = null;
            seen.saw("a gesture on a layer on its way out", going);
            seen.saw(`${now} dragged`, op === "drag");
            seen.saw(`${now} cancelled`, op === "cancel" && there(now));
            seen.saw(`${now} predicted back`, op === "predict" && !there(now));
          }
          settled();
        }
        await app.clock!.runFor(1500);
        paged = app.shows("id:mobile-settings-page");
        opened = app.shows("id:mobile-detail");
        const o = await look(`${log.join()} at rest`);
        const at = top();
        const say = `${log.join()} at rest on ${at} ${JSON.stringify(o)}`;
        const whole = { page: [o.pageShown, o.page], dir: [o.dirShown, o.dir], worker: [app.viewStyle("id:mobile-worker")?.effectiveOpacity ?? 1, o.worker], detail: [o.detailShown, o.detail], list: [1, 0] }[at];
        expect([say, whole]).toEqual([say, [1, 0]]);
        settled();
        backed = null;
        seen.saw(at === "list" ? "the list at rest" : `${at} at rest`, there(at));
        if (at === "list" || !rng.bool()) continue;
        if (app.shows("id:bottom-drawer")) continue;
        const left = leaves();
        log.push("one back");
        const behind = app.shows("id:mobile-detail") ? "detail" : "list";
        await app.host.send("back", { kind: "press" });
        await run(1200);
        const under = { page: "dir", dir: behind, worker: "detail", detail: "list" }[at];
        expect([say, top(), leaves() - left]).toEqual([say, under, at === "detail" ? 1 : 0]);
        seen.saw("one back from rest", !there(at));
      }
      app.dispose();
    });
    seen.all();
  }, 300_000);
}

test("I68 property: in onboarding a drag or a way back takes no Connect, a drag let go of early can be taken again, and at the end the content is gone before the background fades", async () => {
  const seen = tally("Connect pressed in a drag", "let go early", "taken again after it", "dragged back", "gone back by the key", "Connect pressed as it leaves", "the content gone as the background fades");
  let turn = 0;
  await forAll(12, async (rng, log) => {
    const reducedMotion = turn++ % 2 === 1;
    const app = await open("./MobileOnboarding.fixture.tsx", { ...PHONE, reducedMotion });
    await app.waitFor("id:onboarding-choose-cloudflare");
    await app.press("id:ctl-mode-slow");
    app.clock!.pause();
    await app.press("id:onboarding-choose-cloudflare");
    await app.clock!.runFor(600);
    await app.type("id:connection-url", "https://hub.example.com");
    await app.type("id:connection-code", "AB23-CD45");
    log.push(reducedMotion ? "reduced" : "moving");
    // Set once a release or a back may have sent the screen away: no drag takes it back then.
    let going = false;
    let popped = false;
    let [letGo, far, byKey, leftPressed] = [false, false, false, false];
    for (let i = 0; i < 6 && app.shows("id:onboarding-detail"); i++) {
      const x = rng.pick([20, 80, 80, 260]);
      const held = await app.dragAndHold("id:onboarding-edge", { x }).then(() => true, () => false);
      log.push(`drag ${x} ${held}`);
      let [tapped, early, again] = [false, false, false];
      if (held) {
        const { detailX } = await read<Motion>(app, "motion");
        if (!going) expect([log.join(), detailX > 0]).toEqual([log.join(), true]);
        tapped = detailX > 0 && (await tried(app, "connection-submit"));
        again = letGo && !going && detailX > 0;
        early = !going && detailX > 0 && detailX <= 195;
        far ||= !going && detailX > 195;
        await app.drop();
        // A release this far at rest decides the way back: nothing done during the exit undoes it.
        popped ||= x > 195 && !going;
        going ||= x > 195;
      }
      if (rng.int(0, 3) === 0) {
        log.push("back");
        await app.press("id:ctl-back-press");
        byKey ||= !going && app.shows("text:back=true");
        going = true;
      }
      const wait = rng.pick([16, 48, 200]);
      await app.clock!.runFor(wait);
      const settled = app.shows("id:onboarding-detail") && (await read<Motion>(app, "motion")).detailX === 0;
      if (!settled && (await tried(app, "connection-submit"))) leftPressed ||= going;
      expect([log.join(), app.shows("text:choice=none")]).toEqual([log.join(), true]);
      letGo = early && !going && app.shows("id:onboarding-detail");
      seen.saw("Connect pressed in a drag", tapped);
      seen.saw("taken again after it", again);
      seen.saw("let go early", letGo);
      if (rng.bool()) await app.clock!.runFor(900);
    }
    await app.clock!.runFor(1500);
    if (popped) expect([log.join(), "gone", app.shows("id:onboarding-detail")]).toEqual([log.join(), "gone", false]);
    const left = !app.shows("id:onboarding-detail");
    seen.saw("dragged back", left && far);
    seen.saw("gone back by the key", left && byKey);
    seen.saw("Connect pressed as it leaves", left && leftPressed);
    app.dispose();

    const last = await open("./MobileOnboarding.fixture.tsx", { ...PHONE, reducedMotion });
    await last.waitFor("id:onboarding-choose-tailscale");
    await last.press("id:ctl-mode-instant");
    last.clock!.pause();
    await last.press("id:onboarding-choose-tailscale");
    await last.clock!.runFor(rng.pick([200, 600]));
    await last.press("id:connection-tailscale-signin");
    let frames = 0;
    for (let i = 0; i < 80 && last.shows("id:mobile-onboarding"); i++) {
      await last.clock!.runFor(rng.pick([8, 16, 24]));
      if (!last.shows("id:mobile-onboarding")) break;
      const m = await read<Motion>(last, "motion");
      if (m.exitCover < 1) frames++;
      expect([log.join(), JSON.stringify(m), m.exitCover === 1 || m.exitShown === 0]).toEqual([log.join(), JSON.stringify(m), true]);
      seen.saw("the content gone as the background fades", m.exitCover < 1 && m.exitShown === 0);
    }
    expect([log.join(), last.shows("id:mobile-onboarding"), reducedMotion || frames > 0]).toEqual([log.join(), false, true]);
    last.dispose();
  });
  seen.all();
}, 300_000);
