import { expect, open, test } from "nsh/test";

const SIZE = { width: 960, height: 640, platform: "windows" } as const;
const ID = "0f8fad5b-d9cb-469f-a165-70867728950e";

test("Unreadable sessions: one gray line counts the sessions no machine could open, under the connection's notice; pressing it lists each with its reason, pressing again folds them", async () => {
  const app = await open("./SessionTree.fixture.tsx", { ...SIZE, storage: { scenario: "multi" } });
  await app.waitFor("id:session:mac:a");
  expect(app.shows("id:skipped")).toBe(false);

  await app.host.send("down", true);
  await app.host.send("skipped", { mac: [{ id: ID, reason: "expected value at line 1" }], linux: [{ id: "second", reason: "not found" }] });
  await app.waitFor("id:skipped");
  expect(app.accessibility("id:skipped")!.label).toBe("Unreadable sessions: 2");
  expect(app.accessibility("id:skipped")!.expanded).toBe(false);
  expect(app.count(`id:skipped:mac:${ID}`)).toBe(0);
  const [conn, line, rows] = ["conn", "skipped", "session-rows"].map((id) => app.layout(`id:${id}`)!);
  expect(conn.y + conn.height <= line.y && line.y + line.height <= rows.y).toBe(true);

  await app.press("id:skipped");
  await app.waitFor(`id:skipped:mac:${ID}`);
  expect(app.accessibility("id:skipped")!.expanded).toBe(true);
  expect(app.shows("text:Mac-M4 0f8fad5b expected value at line 1")).toBe(true);
  expect(app.shows("text:Omarchy second not found")).toBe(true);

  await app.host.send("skipped", { linux: [{ id: "second", reason: "not found" }] });
  await app.waitUntil(() => app.accessibility("id:skipped")!.label === "Unreadable sessions: 1");
  expect(app.count(`id:skipped:mac:${ID}`)).toBe(0);
  await app.host.send("skipped-more", { mac: 40, linux: 2 });
  await app.waitUntil(() => app.accessibility("id:skipped")!.label === "Unreadable sessions: 43");
  await app.host.send("skipped-more", {});
  await app.press("id:skipped");
  await app.waitUntil(() => app.count("id:skipped:linux:second") === 0);
  await app.host.send("skipped", {});
  await app.waitUntil(() => !app.shows("id:skipped"));
});

test("Unreadable sessions: one machine's unreadable sessions go without its name", async () => {
  const app = await open("./SessionTree.fixture.tsx", { ...SIZE, storage: { scenario: "single" } });
  await app.waitFor("id:session:local:older");
  await app.host.send("skipped", { local: [{ id: ID, reason: "bad" }] });
  await app.waitFor("id:skipped");
  await app.press("id:skipped");
  await app.waitFor("text:0f8fad5b bad");
});

test("Unreadable sessions: on a 320-wide phone long reasons stay inside, and the line shows with no session listed", async () => {
  const app = await open("./SessionTree.fixture.tsx", { width: 320, height: 568, platform: "android", storage: { scenario: "single" } });
  await app.host.send("side", 320);
  await app.host.send("grid", []);
  await app.waitFor("id:mobile-empty-state");
  const long = `/data/user/0/${"very-long-folder-name".repeat(8)}/session.json: expected \`,\` or \`}\` at line 1 column 4096`;
  await app.host.send("skipped", { local: Array.from({ length: 12 }, (_, i) => ({ id: `${i}${ID}`, reason: long })) });
  await app.waitFor("id:skipped");
  await app.press("id:skipped");
  await app.waitFor(`id:skipped:local:0${ID}`);
  const side = app.layout("id:sidebar")!;
  const [line, row, list] = ["skipped", `skipped:local:0${ID}`, "skipped-list"].map((id) => app.layout(`id:${id}`)!);
  for (const box of [line, row, list]) expect([box.x >= side.x, box.x + box.width <= side.x + side.width]).toEqual([true, true]);
  expect(row.height).toBeGreaterThan(line.height);
});

test("Unreadable sessions: opened in a low window, a dozen long reasons scroll with the list, whose sessions can still be reached and pressed", async () => {
  for (const size of [{ width: 812, height: 375, platform: "ios" }, { width: 720, height: 480, platform: "windows" }] as const) {
    const app = await open("./SessionTree.fixture.tsx", { ...size, storage: { scenario: "single" } });
    await app.host.send("chrome");
    await app.waitFor("id:session:local:swarm");
    await app.host.send("skipped", { local: Array.from({ length: 12 }, (_, i) => ({ id: `${i}${ID}`, reason: "expected value at line 1 column 4096 ".repeat(4) })) });
    await app.press("id:skipped");
    await app.waitFor(`id:skipped:local:0${ID}`);
    const at = `${size.width}x${size.height}`;
    const list = app.layout("id:session-list")!;
    expect([at, `list ${list.height} high`, list.height >= 44]).toEqual([at, `list ${list.height} high`, true]);
    for (const id of ["swarm", "dup"]) {
      for (let i = 0; i < 40; i++) {
        const row = app.layout(`id:session:local:${id}`);
        if (row && row.y >= list.y && row.y + row.height <= list.y + list.height) break;
        await app.wheel("id:session-list", { y: 40 });
      }
      await app.press(`id:session:local:${id}`);
      await app.waitFor(`text:local:${id}:main`);
    }
  }
});
