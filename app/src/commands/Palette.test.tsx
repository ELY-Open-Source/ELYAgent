import { expect, open, test } from "nsh/test";

const VIEW = { width: 920, height: 640, platform: "windows" } as const;

test("mod+k opens the palette, typing filters, arrows and Return run a command, and Escape closes it", async () => {
  const app = await open("./Palette.fixture.tsx", VIEW);
  await app.waitFor("text:ran:");
  await app.keyboard.press("mod+k");
  await app.waitFor("id:palette-field");
  expect(app.count("id:palette:stop")).toBe(0);
  expect(app.count("id:palette:palette")).toBe(0);
  expect(app.count("id:palette:new")).toBe(1);
  // Only the field and the list, the first command in view, over a plain see-through scrim.
  expect(app.layout("id:palette:new")!.y).toBe(app.layout("id:palette-rows")!.y);
  expect(app.count("text:/command palette/i")).toBe(0);
  expect(app.viewStyle("id:palette-backdrop")!.backgroundColor).toMatch(/^#[0-9a-f]{6}bf$/);
  await app.keyboard.press("mod+n");
  expect(app.texts()).toContain("ran:");
  await app.type("id:palette-field", "Run pa");
  await app.waitUntil(() => app.count("id:palette:new") === 0);
  expect(app.count("id:palette:pin")).toBe(0);
  expect(app.accessibility("id:palette:page:connection")!.label).toBe("Run page:connection");
  expect(app.accessibility("id:palette:panel")!.selected).toBe(true);
  await app.keyboard.press("down");
  await app.keyboard.press("enter");
  await app.waitFor("text:ran:page:connection");
  expect(app.count("id:palette-field")).toBe(0);
  await app.keyboard.press("mod+k");
  await app.waitFor("id:palette-field");
  await app.type("id:palette-field", "zzz");
  await app.waitFor("id:palette-empty");
  await app.keyboard.press("escape");
  await app.waitUntil(() => app.count("id:palette-field") === 0);
  await app.keyboard.press("mod+k");
  await app.waitFor("id:palette-field");
  await app.keyboard.press("mod+k");
  await app.waitUntil(() => app.count("id:palette-field") === 0);
  await app.keyboard.press("mod+k");
  await app.waitFor("id:palette-field");
  await app.press("id:palette-backdrop", { position: { x: 5, y: 5 } });
  await app.waitUntil(() => app.count("id:palette-field") === 0);
});

test("the chosen command stays chosen when a push changes the rows, Return then runs nothing, and the chosen row stays in view", async () => {
  const app = await open("./Palette.fixture.tsx", VIEW);
  await app.waitFor("text:ran:");
  await app.press("id:toggle-running");
  await app.keyboard.press("mod+k");
  await app.waitFor("id:palette-field");
  await app.keyboard.press("up");
  expect(app.accessibility("id:palette:page:shortcuts")!.selected).toBe(true);
  await app.type("id:palette-field", "e");
  expect(app.accessibility("id:palette:new")!.selected).toBe(true);
  expect(app.shows("id:palette:new")).toBe(true);
  await app.clear("id:palette-field");
  for (let i = 0; i < 14; i++) await app.keyboard.press("down");
  expect(app.accessibility("id:palette:stop")!.selected).toBe(true);
  await app.host.send("push-running");
  await app.waitUntil(() => app.count("id:palette:stop") === 0);
  expect(app.accessibility("id:palette:continue")!.selected).toBe(false);
  await app.keyboard.press("enter");
  expect(app.texts()).toContain("ran:");
  expect(app.count("id:palette-field")).toBe(1);
  await app.type("id:palette-field", "pin");
  expect(app.accessibility("id:palette:pin")!.selected).toBe(true);
  await app.host.send("push-running");
  await app.waitFor("text:Run unpin");
  await app.keyboard.press("enter");
  expect(app.texts()).toContain("ran:");
});

test("a stored keystroke the system reserves is reported on its command and the other shortcuts still bind", async () => {
  const app = await open("./Palette.fixture.tsx", VIEW);
  await app.waitFor("text:broken:rename");
  await app.keyboard.press("mod+n");
  await app.waitFor("text:ran:new");
});

test("a command's shortcut runs it only while it can run", async () => {
  const app = await open("./Palette.fixture.tsx", VIEW);
  await app.waitFor("text:ran:");
  await app.keyboard.press("mod+n");
  await app.waitFor("text:ran:new");
  await app.keyboard.press("mod+.");
  expect(app.texts()).toContain("ran:new");
  await app.press("id:toggle-running");
  await app.keyboard.press("mod+.");
  await app.waitFor("text:ran:new,stop");
});

test("T208: a push while the palette is closed asks no command whether it can run", async () => {
  const app = await open("./Palette.fixture.tsx", VIEW);
  await app.host.send("asked");
  const before = app.texts().find((x) => x.startsWith("asked:"));
  await app.host.send("push-running");
  await app.host.send("push-running");
  await app.host.send("asked");
  expect(app.texts().find((x) => x.startsWith("asked:"))).toBe(before);
});

test("T212: Return with nothing to run keeps the field's focus, so the next Return runs what the changed query finds", async () => {
  const app = await open("./Palette.fixture.tsx", VIEW);
  await app.keyboard.press("mod+k");
  await app.waitFor("id:palette-field");
  await app.type("id:palette-field", "zz");
  await app.waitFor("id:palette-empty");
  await app.keyboard.press("enter");
  for (let i = 0; i < 2; i++) await app.keyboard.press("backspace");
  await app.waitFor("id:palette:new");
  await app.keyboard.press("enter");
  await app.waitUntil(() => app.count("id:palette-field") === 0);
  expect(app.texts()).toContain("ran:new");
});
