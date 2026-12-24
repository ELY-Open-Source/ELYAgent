import { expect, open, test } from "nsh/test";
import { forAll } from "../prop";
import { tally } from "../tally";

const diff = (names: readonly string[], value: number) => names.map((n) => `diff --git a/${n} b/${n}\n--- a/${n}\n+++ b/${n}\n@@ -1 +1 @@\n-old\n+${n} is ${value}\n`).join("");

test("I61 property: whether a turn's changes are read again the same, changed, empty or not at all, the tab lists what the last read gave", async () => {
  const seen = tally("the same again", "changed", "empty", "failed", "the same after a failure", "the same in another session");
  await forAll(20, async (rng, log) => {
    const app = await open("./Reread.props.fixture.tsx", { width: 420, height: 600, platform: "windows", reducedMotion: true });
    let shown = "";
    let last = "";
    let failed = false;
    /** The session and turn of every read Core was asked for. */
    const asked = () => app.accessibility("id:asked")!.label!.split(",");
    for (let step = 0; step < 8; step++) {
      const names = ["x.ts", "y.ts", "z.ts"].slice(0, rng.int(0, 3));
      const text = rng.pick([shown, shown, null, diff(names, rng.int(1, 9))]);
      await app.host.send("diff", { text });
      const reads = asked();
      const before = reads.at(-1)!;
      const how = rng.pick(["refresh", "refresh", "turn", "session"]);
      if (how === "refresh") await app.press("id:changes-refresh");
      else await app.host.send(how, how === "turn" ? 2 + step : `s${step}`);
      await app.wait(20);
      log.push(`${how} ${text === null ? "fails" : text === shown ? "same" : text.length}`);
      const rows = app.texts().filter((x) => / is \d$/.test(x));
      const want = text === null ? [] : [...text.matchAll(/^\+(.* is \d)$/gm)].map((m) => m[1]);
      const error = app.count("id:changes-error") > 0;
      expect([log.join(), rows, error, app.count("id:changes-empty")]).toEqual([log.join(), want, text === null, text === "" ? 1 : 0]);
      const now = rows.join();
      const of = asked().at(-1)!;
      const again = asked().length > reads.length && now !== "" && now === last;
      const elsewhere = of.split("/")[0] !== before.split("/")[0];
      seen.saw("the same again", again && !failed && of === before);
      seen.saw("changed", now !== "" && now !== last);
      seen.saw("empty", app.count("id:changes-empty") > 0);
      seen.saw("failed", error);
      seen.saw("the same after a failure", again && failed);
      seen.saw("the same in another session", again && elsewhere);
      failed = error;
      if (!error) [last, shown] = [now, text!];
    }
  });
  seen.all();
});
