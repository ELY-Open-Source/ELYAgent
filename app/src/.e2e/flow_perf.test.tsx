import { open, test } from "nsh/test";

/** Run with `--release` on an idle machine; the numbers are in TASKS.md, A111. */
for (const events of ["200", "4000", "100000", "9000 calls", "4900 subagent"]) {
  test(`T205: what one new event costs in a thread of ${events}`, async () => {
    const app = await open("./flow_perf.fixture.tsx", { width: 1000, height: 800, storage: { events } });
    await app.waitUntil(() => app.texts().some((x) => x.startsWith("DONE")), { timeout: 110_000 });
    console.info(app.texts().find((x) => x.startsWith("DONE")));
  }, 120_000);
}
