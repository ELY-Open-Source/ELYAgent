import { expect, open, test } from "nsh/test";
import { forAll } from "../prop";
import { tally } from "../tally";

const ALL = ["m1:a", "m1:b", "m1:c", "m2:d", "m2:e"];

test("T223 property: the dialog for picked sessions deletes only those still listed and online as Delete is pressed: one that leaves the list or goes offline is dropped for good and the count follows, with none left it closes; each machine is asked again before its turn, and what fails stays; one session's own dialog keeps to it, listed or not, and waits for its machine", async () => {
  const seen = tally("one unlisted and dropped", "one offline and dropped", "one listed again stays out", "closed with none left", "one offline on the way, not sent", "a failure tried again", "a failed one dropped once unlisted", "one alone deleted though unlisted", "one alone waits offline");
  await forAll(40, async (rng, log) => {
    const app = await open("./DeleteDialog.props.fixture.tsx", { width: 640, height: 480, platform: "windows", reducedMotion: true });
    const picked = rng.int(0, 2) !== 0;
    const owns = picked ? ALL.filter(() => rng.int(0, 3) !== 0) : [rng.pick(["m1:a", "m2:d", "m2:e"])];
    if (owns.length === 0) return;
    let state = { listed: ALL, away: [] as string[], refused: ALL.filter(() => rng.int(0, 3) === 0) };
    const online = (own: string) => !state.away.includes(own.slice(0, 2));
    let left = owns;
    let failed = false;
    const lost = new Set<string>();
    const settle = () => {
      if (!picked) return;
      const kept = left.filter((o) => state.listed.includes(o) && (failed || online(o)));
      for (const o of left) if (!kept.includes(o)) lost.add(o);
      left = kept;
    };
    const check = async () => {
      await app.waitUntil(() => app.count("id:delete-session-dialog") === Number(left.length > 0));
      if (left.length === 0) return;
      if (owns.length > 1) expect([log.join(), app.shows(`text:DELETE ${left.length} SESSION${left.length === 1 ? "" : "S"}?`)]).toEqual([log.join(), true]);
      expect([log.join(), app.enabled("id:delete-session-confirm")]).toEqual([log.join(), left.some(online)]);
    };
    await app.host.send("state", state);
    await app.host.send("ask", { owns, picked });
    log.push(`${picked ? "picked" : "one"} ${owns} refused ${state.refused}`);
    await check();
    for (let i = 0; i < 6 && left.length > 0; i++) {
      const op = rng.pick(["list", "list", "link", "press", "press"]);
      const own = rng.pick(owns);
      if (op === "press") {
        if (!left.some(online)) continue;
        const cut = rng.int(0, 2);
        const refused = ALL.filter(() => rng.int(0, 3) === 0);
        state = { ...state, refused };
        log.push(`press refused ${refused} cut ${cut}`);
        await app.host.send("state", state);
        await app.host.send("cut", cut);
        const before = app.texts().find((t) => t.startsWith("calls:"))!.slice(6).split(",").filter(Boolean);
        const [sent, stay] = [[...before], [] as string[]];
        for (const o of left) {
          if (!online(o)) {
            stay.push(o);
            continue;
          }
          sent.push(o);
          if (sent.length === cut) state = { ...state, away: ["m2"] };
          if (refused.includes(o)) stay.push(o);
        }
        await app.press("id:delete-session-confirm");
        await app.waitFor(`text:calls:${sent.join()}`);
        seen.saw("a failure tried again", failed && sent.length > before.length);
        seen.saw("one offline on the way, not sent", stay.some((o) => !online(o) && !sent.includes(o)));
        seen.saw("one alone deleted though unlisted", !picked && !state.listed.includes(own) && sent.includes(own));
        failed = stay.length > 0;
        left = stay;
      } else {
        const was = left;
        state = op === "link" ? { ...state, away: state.away.length ? [] : ["m2"] } : { ...state, listed: state.listed.includes(own) ? state.listed.filter((o) => o !== own) : [...state.listed, own] };
        log.push(`${op} ${own}`);
        await app.host.send("state", state);
        settle();
        await check();
        const on = app.count("id:delete-session-dialog") === 1;
        const dropped = was.filter((o) => !left.includes(o));
        seen.saw("one unlisted and dropped", on && !failed && op === "list" && dropped.length === 1);
        seen.saw("one offline and dropped", on && op === "link" && dropped.length > 0);
        seen.saw("one listed again stays out", on && op === "list" && lost.has(own) && state.listed.includes(own));
        seen.saw("a failed one dropped once unlisted", failed && dropped.length > 0);
        seen.saw("closed with none left", !on && dropped.length > 0);
        seen.saw("one alone waits offline", on && !picked && !app.enabled("id:delete-session-confirm"));
      }
      settle();
      await check();
    }
  });
  seen.all();
});
