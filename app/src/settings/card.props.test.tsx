import { expect, open, test } from "nsh/test";
import { forAll } from "../prop";
import { tally } from "../tally";

test("I57 property: offline the version card offers nothing; online it keeps its offer after a refused or failed page open, and shows that failure until a newer check, download or going offline", async () => {
  const seen = tally("offline over an offer", "open refused", "open throws", "a newer check clears the failure", "a newer download clears the failure", "offline clears the failure");
  await forAll(80, async (rng, log) => {
    const app = await open("./UpdateCard.fixture.tsx", { width: 600, height: 300, platform: "linux" });
    await app.host.send("source", "core");
    let online = false;
    let seq = 0;
    let state = "none";
    let openFailed = false;
    let check = { seq: 0, done: true };
    let opening = { seq: 0, done: true };
    const look = () => {
      const [, calls, opens, opened] = /calls:(\d+) opens:(\d+) .*opened:(.*)$/.exec(app.accessibility("id:probe")!.label!)!;
      return { offer: app.shows("id:settings-update-download"), failed: app.shows("id:settings-update-open-failed"), offline: app.texts().includes("Core offline; cannot check for updates"), calls: Number(calls), opens: Number(opens), opened };
    };
    let was = look();
    /** What the card showed when it last went offline. */
    let left = was;
    const begin = () => {
      check = { seq: ++seq, done: false };
      [state, openFailed] = ["checking", false];
    };
    for (let step = 0; step < 24; step++) {
      const op = rng.pick(["online", "check", "answer", "answer", "download", "download", "opened", "opened"]);
      log.push(op);
      if (op === "online") {
        online = !online;
        if (online && state === "none") begin();
        if (!online) {
          seq++;
          openFailed = false;
          if (state === "checking") state = "none";
        }
        await app.host.send("online", online);
      } else if (op === "check" && online && state !== "checking") {
        begin();
        await app.press("id:settings-update-check");
      } else if (op === "answer") {
        const how = rng.pick(["0.2.0", "0.2.0", "0.2.0", "0.1.0", "fail"]);
        log.push(how);
        if (!check.done && check.seq === seq) state = how === "fail" ? "failed" : how === "0.2.0" ? "available" : "latest";
        check.done = true;
        await app.host.send(how === "fail" ? "fail" : "latest", how);
      } else if (op === "download" && online && state === "available") {
        opening = { seq: ++seq, done: false };
        openFailed = false;
        await app.press("id:settings-update-download");
      } else if (op === "opened") {
        const how = rng.pick(["ok", "refuse", "throw"]);
        log.push(how);
        const fails = !opening.done && opening.seq === seq;
        if (fails && how !== "ok") openFailed = true;
        opening.done = true;
        await app.host.send("opened", how);
      }
      expect({ offer: app.shows("id:settings-update-download"), failed: app.shows("id:settings-update-open-failed") }).toEqual({ offer: online && state === "available", failed: online && openFailed });
      const now = look();
      seen.saw("offline over an offer", was.offer && now.offline && !now.offer);
      seen.saw("open refused", !was.failed && now.failed && now.offer && now.opened === "refuse");
      seen.saw("open throws", !was.failed && now.failed && now.offer && now.opened === "throw");
      seen.saw("a newer check clears the failure", was.failed && !now.failed && now.calls > was.calls);
      seen.saw("a newer download clears the failure", was.failed && !now.failed && now.opens > was.opens);
      if (!was.offline && now.offline) left = was;
      seen.saw("offline clears the failure", was.offline && left.failed && now.offer && !now.failed);
      was = now;
    }
  });
  seen.all();
}, 120_000);
