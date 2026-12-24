import { open, test } from "nsh/test";

/** Run with `--release` on an idle machine. */
for (const perf of ["sidebar:100", "sidebar:1000", "sidebar:5000", "composer:140", "composer:10000"]) {
  test(`T212: what opening, a change and a key cost: ${perf}`, async () => {
    const app = await open("./ui_perf.fixture.tsx", { width: 1000, height: 800, platform: "linux", host: {}, storage: { perf } });
    await app.waitUntil(() => app.texts().some((x) => x.startsWith("DONE")), { timeout: 110_000 });
    console.info(app.texts().find((x) => x.startsWith("DONE")));
    if (!perf.startsWith("sidebar")) return;
    await app.press("id:search");
    await app.waitFor("id:search-input");
    await app.host.send("keys");
    for (let i = 0; i < 6; i++) {
      for (const c of "log") await app.type("id:search-input", c);
      await app.clear("id:search-input");
    }
    await app.host.send("report");
    await app.waitUntil(() => app.texts().some((x) => x.startsWith("KEYS")));
    console.info(perf, app.texts().find((x) => x.startsWith("KEYS")));
  }, 120_000);
}
