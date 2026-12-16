import { expect, open, test } from "nsh/test";

test("a wide row keeps the dock beside the thread; a narrow one lays it over the thread below the header, the toggle still pressable", async () => {
  const wide = await open("./DesktopLayout.fixture.tsx", { width: 1200, height: 600, platform: "windows" });
  await wide.press("id:panel-toggle");
  await wide.waitFor("id:dock-panel");
  const row = wide.layout("id:thread-row")!;
  expect(wide.layout("id:dock-panel")!.width).toBe(360);
  expect(wide.layout("id:flow")!.width).toBe(row.width - 360);

  const narrow = await open("./DesktopLayout.fixture.tsx", { width: 720, height: 600, platform: "windows" });
  await narrow.press("id:panel-toggle");
  await narrow.waitFor("id:dock-panel");
  const thread = narrow.layout("id:thread-row")!;
  const header = narrow.layout("id:header")!;
  const dock = narrow.layout("id:dock-panel")!;
  expect(thread.width).toBeLessThan(640);
  expect(narrow.layout("id:flow")!.width).toBe(thread.width);
  expect([dock.width, dock.y, dock.x + dock.width]).toEqual([240, header.y + header.height, thread.x + thread.width]);
  await narrow.press("id:panel-toggle");
  await narrow.waitUntil(() => !narrow.shows("id:dock-panel"));
});
