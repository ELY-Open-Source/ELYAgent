import { expect, open, test } from "nsh/test";

/** The exporter over two machines' Cores, a disk with `old` where the first export goes, and a save dialog open for a moment that gives a place by the name it offers. */
async function made() {
  const disk = new Map([["/out/a.md", "old"]]);
  const dialogs: string[] = [];
  const begun: string[] = [];
  const app = await open("./Export.fixture.tsx", {
    platform: "windows",
    modules: {
      "nsh/desktop": {
        pickSavePath: async (o: { fileName: string }) => {
          dialogs.push(o.fileName);
          await new Promise((go) => setTimeout(go, 50));
          return `/out/${o.fileName}`;
        },
      },
      "ely/app": {
        "ExportFile.begin": (p: string) => (begun.push(p), disk.set(`${p}.part`, ""), `${p}.part`),
        "ExportFile.append": async (p: string, text: string) => {
          if (text.startsWith("# ")) await new Promise((go) => setTimeout(go, 100));
          disk.set(p, disk.get(p)! + text);
        },
        "ExportFile.finish": (p: string, to: string) => (disk.set(to, disk.get(p)!), void disk.delete(p)),
        "ExportFile.cancel": (p: string) => void disk.delete(p),
      },
    } as never,
  });
  return { app, disk, dialogs, begun };
}
const lines = (text: string) => text.match(/line \d+\./g)?.length ?? 0;

test("T226: one export runs at a time: another asked for meanwhile, also under the first one's save dialog, asks for no file and changes nothing, and the next one after it does", async () => {
  const { app, disk, dialogs } = await made();
  await app.host.send("hold", true);
  await app.host.send("export", { of: ["a", "b"] });
  await app.waitFor("id:busy");
  expect(app.shows("id:taken")).toBe(true);
  await app.host.send("export", { of: ["b"] });
  await app.wait(50);
  expect(dialogs).toEqual(["a.md"]);
  await app.host.send("hold", false);
  await app.waitFor("id:done");
  expect([app.shows("id:free"), [...disk.keys()], lines(disk.get("/out/a.md")!)]).toEqual([true, ["/out/a.md"], 450]);
  await app.host.send("export", { of: ["b"] });
  await app.waitUntil(() => disk.has("/out/b.md"));
  expect(dialogs).toEqual(["a.md", "b.md"]);
});

test("T226: a thread that grows with every read is exported up to where it ended as the export began, and the connection is closed", async () => {
  const { app, disk } = await made();
  await app.host.send("grow", true);
  await app.host.send("export", { of: ["a"] });
  await app.waitFor("id:done");
  expect([lines(disk.get("/out/a.md")!), disk.get("/out/a.md")!.includes("line 452."), app.shows("id:closed:1")]).toEqual([451, false, true]);
});

test("T226: an export under way ends when its Core is closed or the app quits: its connection is closed, its part of a file is gone, the file there before stays, and what comes after writes nothing", async () => {
  for (const how of ["close", "stop"] as const) {
    const { app, disk } = await made();
    await app.host.send("hold", true);
    await app.host.send("export", { of: ["a"] });
    await app.waitUntil(() => disk.has("/out/a.md.part"));
    await app.host.send(how, "a");
    await app.waitFor(how === "close" ? "id:failed: connection closed" : "id:stopped");
    expect([how, [...disk], app.shows("id:closed:1")]).toEqual([how, [["/out/a.md", "old"]], true]);
    await app.host.send("hold", false);
    await app.wait(50);
    expect([...disk]).toEqual([["/out/a.md", "old"]]);
  }
});

test("T226: a machine that becomes another's, or an app that quits, under the save dialog or while the head is written is not read: no connection is made, nothing is left and the file there before stays", async () => {
  for (const then of ["swap", "stop"] as const) for (const at of ["dialog", "head"] as const) {
    const { app, disk, begun } = await made();
    await app.host.send("export", { of: ["a"], then, at });
    await app.waitUntil(() => app.shows("id:free") && !app.shows("id:none"));
    await app.wait(300);
    expect([then, at, begun.length, [...disk], app.shows("id:dials:0"), app.shows("id:done")]).toEqual([then, at, at === "head" ? 1 : 0, [["/out/a.md", "old"]], true, false]);
    if (then === "swap") expect(app.shows(at === "dialog" ? "id:failed: machine a is gone" : "id:failed: connection closed")).toBe(true);
  }
});

test("T226: an app that quits, or a Core that closes, while a text is looked into for what it leaves open waits for no answer: the unfinished file is gone before one, and a late answer or failure writes nothing and has no further text looked into", async () => {
  for (const how of ["stop", "close"] as const) for (const late of ["answered", "failed"] as const) {
    const { app, disk } = await made();
    await app.host.send("fences");
    await app.host.send("export", { of: ["a"] });
    await app.waitFor("id:looks:1");
    await app.host.send("look", "answered");
    await app.waitFor("id:looks:2");
    expect(disk.has("/out/a.md.part")).toBe(true);
    await app.host.send(how, "a");
    await app.waitFor("id:free");
    expect([how, late, [...disk]]).toEqual([how, late, [["/out/a.md", "old"]]]);
    await app.host.send("look", late);
    await app.wait(100);
    expect([how, late, app.shows("id:looks:2"), [...disk]]).toEqual([how, late, true, [["/out/a.md", "old"]]]);
  }
});
