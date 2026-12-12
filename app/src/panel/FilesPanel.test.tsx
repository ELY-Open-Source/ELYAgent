import { expect, open, test } from "nsh/test";

const VIEW = { width: 920, height: 640, platform: "windows" } as const;

test("in the lowest panel the flow allows, Files shows its bar and one whole row inside the panel's padding, compact and expanded, on the desktop and the phone", async () => {
  for (const [view, heights] of [
    [{ width: 920, height: 186, platform: "windows" }, [146, 154]],
    [{ width: 390, height: 240, platform: "ios" }, [158, 200]],
  ] as const) {
    const app = await open("./FilesPanel.fixture.tsx", view);
    await app.waitFor("id:panel-toggle");
    await app.press("id:panel-toggle");
    await app.waitFor("id:panel-tab-files");
    await app.press("id:panel-tab-files");
    await app.waitFor("id:files-row-c:src/auth.rs");
    for (const [i, press] of [[0, false], [1, true]] as const) {
      if (press) await app.press("id:panel-size");
      await app.waitUntil(() => app.layout("id:float-panel")!.height === heights[i]);
      const panel = app.layout("id:float-panel")!;
      const inset = app.layout("id:panel-tabs")!.x - panel.x;
      const right = panel.x + panel.width - inset;
      const close = app.layout("id:panel-close")!;
      const refresh = app.layout("id:files-refresh")!;
      const row = app.layout("id:files-row-c:src/auth.rs")!;
      expect([close.x + close.width, refresh.x + refresh.width]).toEqual([right, right]);
      expect(row.y + row.height).toBeLessThanOrEqual(panel.y + panel.height - inset);
    }
  }
});

test("files panel lists changed files first, expands folders, opens file text, and renders flat unified diff lines", async () => {
  const app = await open("./FilesPanel.fixture.tsx", VIEW);
  await app.waitFor("id:panel-toggle");

  await app.press("id:panel-toggle");
  await app.waitFor("id:panel-tab-files");
  await app.press("id:panel-tab-files");
  await app.waitFor("id:files-row-c:src/auth.rs");

  // Acceptance 16: changed file is laid out above unchanged folder and file entries.
  const changedBox = app.layout("id:files-row-c:src/auth.rs")!;
  const folderBox = app.layout("id:files-row-t:src")!;
  const cargoBox = app.layout("id:files-row-t:Cargo.toml")!;
  expect(changedBox.y).toBeLessThan(folderBox.y);
  expect(folderBox.y).toBeLessThan(cargoBox.y);
  expect(app.shows("id:files-changed-c:src/auth.rs")).toBe(true);

  // Expanding `src` reveals `main.rs`, and pressing a file loads numbered text lines.
  await app.press("id:files-row-t:src");
  await app.waitFor("id:files-row-t:src/main.rs");
  await app.press("id:files-row-c:src/auth.rs");
  await app.waitFor("id:files-line-1");
  expect(app.shows("text:pub fn verify() -> bool {")).toBe(true);
  expect(app.shows("text:    true")).toBe(true);

  // Returning to tree preserves the expanded `src` folder.
  await app.press("id:files-back");
  await app.waitFor("id:files-row-t:src/main.rs");

  // Switching to Diff renders flat unified diff rows and mode notes without nested cards.
  await app.press("id:files-sub-diff");
  await app.waitFor("id:files-diff-file-src/auth.rs");
  expect(app.shows("text:    false")).toBe(true);
  expect(app.shows("text:    true")).toBe(true);
  expect(app.shows("id:files-diff-file-run.sh")).toBe(true);
  expect(app.shows("text:old mode 100644")).toBe(true);
  expect(app.shows("text:new mode 100755")).toBe(true);
});

test("files panel surfaces outside_dir, too_large, diff_too_large without reconnect loops, not_text, no_git, empty states and ignores stale replies", async () => {
  const app = await open("./FilesPanel.fixture.tsx", VIEW);
  await app.waitFor("id:panel-toggle");
  await app.press("id:panel-toggle");
  await app.press("id:panel-tab-files");
  await app.waitFor("id:files-row-t:escape.link");

  // Acceptance 16: outside_dir rejection is surfaced clearly.
  await app.press("id:files-row-t:escape.link");
  await app.waitFor("text:Path is outside the session directory");
  await app.press("id:files-back");

  // Hold s1 refresh, switch to s2, then release s1: s1's stale tree must not overwrite s2.
  await app.press("id:toggle-hold-tree");
  await app.press("id:files-refresh");
  await app.press("id:toggle-hold-tree");
  await app.press("id:pick-s2");
  await app.waitFor("id:files-row-t:notes.txt");
  await app.press("id:release-tree");
  expect(app.shows("id:files-row-t:notes.txt")).toBe(true);
  expect(app.shows("id:files-row-c:src/auth.rs")).toBe(false);

  // Too large & non-text errors on s2.
  await app.press("id:files-row-t:huge.log");
  await app.waitFor("text:File exceeds 1 MB limit");
  await app.press("id:files-back");
  await app.press("id:files-row-t:blob.bin");
  await app.waitFor("text:File is not UTF-8 text");
  await app.press("id:files-back");

  // no_git error on s2 diff.
  await app.press("id:files-sub-diff");
  await app.waitFor("text:Not a git repository");

  // Oversized diff surfaces diff_too_large and does not loop on reconnect.
  await app.press("id:pick-s4");
  await app.waitFor("text:Diff exceeds 4 MB limit");
  const diffCallsAfterError = Number(app.accessibility("id:diff-calls")!.label);
  await app.press("id:toggle-online");
  await app.press("id:toggle-online");
  expect(Number(app.accessibility("id:diff-calls")!.label)).toBe(diffCallsAfterError);

  // Empty diff & empty tree on s3, and oversized tree error on s5.
  await app.press("id:pick-s3");
  await app.waitFor("text:No changes");
  await app.press("id:files-sub-tree");
  await app.waitFor("text:No files");
  await app.press("id:pick-s5");
  await app.waitFor("text:File list exceeds 4 MB limit");

  // Going offline disables refresh and avoids firing extra tree calls.
  const callsBefore = Number(app.accessibility("id:tree-calls")!.label);
  await app.press("id:toggle-online");
  expect(app.accessibility("id:files-refresh")!.disabled).toBe(true);
  await app.press("id:pick-s1");
  expect(Number(app.accessibility("id:tree-calls")!.label)).toBe(callsBefore);
  expect(app.shows("id:files-row-c:src/auth.rs")).toBe(false);

  // Coming back online loads unattempted s1 automatically.
  await app.press("id:toggle-online");
  await app.waitFor("id:files-row-c:src/auth.rs");
});
