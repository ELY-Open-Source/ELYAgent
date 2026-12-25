import { expect, open, test } from "nsh/test";

test("T221: a directory read answered after the machines' manager was unmounted connects to no machine; one answered before does", async () => {
  for (const left of [false, true]) {
    const app = await open("./machines.fixture.tsx", { width: 300, height: 200, platform: "windows", clock: {} });
    const count = (id: string) => Number(app.accessibility(`id:${id}`)!.label);
    await app.waitUntil(() => count("asked") === 1);
    if (left) {
      await app.host.send("leave");
      expect(app.shows("text:managed")).toBe(false);
    }
    await app.host.send("answer");
    await app.clock!.runFor(5_000);
    expect([left, count("dials")]).toEqual([left, left ? 0 : 1]);
  }
});
