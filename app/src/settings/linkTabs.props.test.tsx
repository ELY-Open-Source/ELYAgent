import { expect, open, test } from "nsh/test";
import { forAll } from "../prop";
import { tally } from "../tally";

const TABS = ["cloudflare", "tailscale"] as const;

test("I65 property: while a link request runs its tab stays and the other is locked; its failure shows on that tab, and leaving the tab drops it", async () => {
  const seen = tally("a switch tried while a request runs", "Cloudflare fails", "Tailscale fails", "leaving drops the failure");
  await forAll(8, async (rng, log) => {
    const app = await open("./ConnectionPage.fixture.tsx", { width: 900, height: 900, platform: "windows" });
    await app.waitFor("id:connection-url");
    await app.type("id:connection-url", "https://down.example.com");
    await app.type("id:connection-code", "ABCD-2345");
    await app.press("id:fixture-ts-start-fail");
    await app.press("id:fixture-hold-set");
    let tab: (typeof TABS)[number] = "cloudflare";
    let running = false;
    let failed = false;
    const look = () => ({
      tab: app.shows("id:connection-url") ? "cloudflare" : "tailscale",
      locked: Boolean(app.accessibility(`id:connection-method-${TABS.find((x) => x !== tab)}`)!.disabled),
      failed: app.shows("id:connection-error"),
    });
    let was = look();
    for (let step = 0; step < 16; step++) {
      const op = rng.pick(["switch", "switch", "submit", "release"]);
      const other = TABS.find((x) => x !== tab)!;
      log.push(op);
      let barred: string | undefined;
      if (op === "switch" && running) {
        barred = await app.press(`id:connection-method-${other}`).then(() => "", (e: { code: string }) => e.code);
        expect(barred).toBe("ERR_NSH_TEST_DISABLED");
      } else if (op === "switch") {
        await app.press(`id:connection-method-${other}`);
        [tab, failed] = [other, false];
      } else if (op === "submit" && !running) {
        await app.press(tab === "cloudflare" ? "id:connection-submit" : "id:connection-tailscale-signin");
        [running, failed] = [true, false];
      } else if (op === "release" && running) {
        await app.press("id:fixture-release-set");
        [running, failed] = [false, true];
      }
      const shown = look();
      expect(shown).toEqual({ tab, locked: running, failed });
      seen.saw("a switch tried while a request runs", barred && was.locked && shown.locked && shown.tab === was.tab);
      seen.saw("Cloudflare fails", was.locked && !was.failed && shown.failed && shown.tab === "cloudflare");
      seen.saw("Tailscale fails", was.locked && !was.failed && shown.failed && shown.tab === "tailscale");
      seen.saw("leaving drops the failure", was.failed && !shown.failed && shown.tab !== was.tab);
      was = shown;
    }
  });
  seen.all();
}, 120_000);
