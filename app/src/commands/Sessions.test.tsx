import { expect, open, test, type App } from "nsh/test";

const VIEW = { width: 920, height: 640, platform: "windows" } as const;
const session = (n: number, title: string, more: object = {}) => ({ id: `s${n}`, title, dir: `/w/folder${n}`, active: 100 - n, ...more });
const label = (app: App, id: string) => app.accessibility(`id:${id}`)!.label;

test("T225: the palette lists the five last used sessions, then the commands, each under its title; typing lists the sessions whose title matches with their folders, archived ones last; Return and a press open one", async () => {
  const app = await open("./Sessions.fixture.tsx", VIEW);
  await app.host.send("sessions", [...Array.from({ length: 7 }, (_, i) => session(i, `Fix ${i}`)), session(7, "Fix run archived", { archived: true, active: 500 })]);
  await app.keyboard.press("mod+k");
  await app.waitFor("id:palette-field");
  const y = (id: string) => app.layout(`id:${id}`)!.y;
  expect([0, 1, 2, 3, 4, 5].map((n) => app.count(`id:palette:session:m:s${n}`))).toEqual([1, 1, 1, 1, 1, 0]);
  expect([app.shows("text:Recent"), app.shows("text:Commands")]).toEqual([true, true]);
  expect(y("palette-group:recent") < y("palette:session:m:s0") && y("palette:session:m:s4") < y("palette-group:commands") && y("palette-group:commands") < y("palette:new")).toBe(true);
  expect([app.accessibility("id:palette:session:m:s0")!.selected, label(app, "palette:session:m:s0")]).toEqual([true, "Fix 0, folder0"]);
  // Down to the first command and back over the titles, the first title in view again at the top.
  for (let i = 0; i < 5; i++) await app.keyboard.press("down");
  expect(app.accessibility("id:palette:new")!.selected).toBe(true);
  for (let i = 0; i < 9; i++) await app.keyboard.press("down");
  for (let i = 0; i < 14; i++) await app.keyboard.press("up");
  expect([app.accessibility("id:palette:session:m:s0")!.selected, y("palette-group:recent") === y("palette-rows")]).toEqual([true, true]);
  await app.type("id:palette-field", "RUN");
  await app.waitUntil(() => app.count("id:palette:session:m:s0") === 0);
  expect([app.count("text:Recent"), app.count("text:Sessions"), app.count("id:palette:session:m:s7"), app.count("id:palette:pin")]).toEqual([0, 1, 1, 1]);
  await app.clear("id:palette-field");
  await app.type("id:palette-field", "fix");
  await app.waitFor("id:palette:session:m:s6");
  expect([y("palette:session:m:s7") > y("palette:session:m:s6"), app.count("text:Commands")]).toEqual([true, 0]);
  await app.keyboard.press("down");
  await app.keyboard.press("enter");
  await app.waitUntil(() => app.count("id:palette-field") === 0);
  expect([label(app, "open"), label(app, "ran")]).toEqual(["s1", undefined]);
  // The open one is not offered again.
  await app.keyboard.press("mod+k");
  await app.waitFor("id:palette-field");
  expect(app.count("id:palette:session:m:s1")).toBe(0);
  await app.press("id:palette:session:m:s3");
  await app.waitUntil(() => label(app, "open") === "s3");
});

test("T225: Ctrl/Cmd and a digit jump to that session; a digit the user gave a command stays the command's, and none jumps under the palette", async () => {
  const app = await open("./Sessions.fixture.tsx", { ...VIEW, storage: { "settings.shortcuts": JSON.stringify({ pin: "mod+3" }) } });
  await app.waitFor("id:ran");
  for (let n = 1; n <= 9; n++) await app.keyboard.press(`mod+${n}`);
  await app.keyboard.press("mod+alt+1");
  expect(label(app, "ran")).toBe("jump 1,jump 2,pin,jump 4,jump 5,jump 6,jump 7,jump 8,jump 9,changes");
  await app.keyboard.press("mod+k");
  await app.waitFor("id:palette-field");
  await app.keyboard.press("mod+1");
  expect(label(app, "ran")!.split(",").length).toBe(10);
});
