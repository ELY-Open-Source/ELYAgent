import { expect, open, test } from "nsh/test";

const VIEW = { width: 920, height: 640, platform: "windows" } as const;

test("in a short, narrow dock Files shows its bar and one whole row inside the body's padding", async () => {
  const app = await open("./FilesPanel.fixture.tsx", { width: 480, height: 240, platform: "windows" });
  await app.press("id:panel-toggle");
  await app.waitFor("id:files-row-c:src/auth.rs");
  const dock = app.layout("id:dock-panel")!;
  const body = app.layout("id:panel-body")!;
  const refresh = app.layout("id:files-refresh")!;
  const row = app.layout("id:files-row-c:src/auth.rs")!;
  expect(dock.width).toBe(240);
  expect(refresh.x + refresh.width).toBe(body.x + body.width - 12);
  expect(row.y + row.height).toBeLessThanOrEqual(body.y + body.height - 12);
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

  // The root lists one level: `src/main.rs` arrives only when `src` is expanded, which lists that folder once.
  expect(app.shows("id:files-row-t:src/main.rs")).toBe(false);
  expect(app.accessibility("id:folder-calls")!.label).toBe("-");
  await app.press("id:files-row-t:src");
  await app.waitFor("id:files-row-t:src/main.rs");
  expect(app.accessibility("id:folder-calls")!.label).toBe("src");
  await app.press("id:files-row-t:src");
  await app.press("id:files-row-t:src");
  await app.waitFor("id:files-row-t:src/main.rs");
  expect(app.accessibility("id:folder-calls")!.label).toBe("src");

  // A folder that cannot be listed shows why above the tree, which stays usable.
  await app.press("id:files-row-t:locked");
  await app.waitFor("id:files-folder-error");
  expect(app.shows("text:list locked: Access is denied. (os error 5)")).toBe(true);
  expect(app.shows("id:files-row-t:src/main.rs")).toBe(true);
  await app.press("id:files-row-t:locked");

  // Refreshing lists the root again and every expanded folder.
  await app.press("id:files-refresh");
  await app.waitUntil(() => app.accessibility("id:folder-calls")!.label === "src,locked,src");
  await app.waitFor("id:files-row-t:src/main.rs");
  expect(app.accessibility("id:tree-calls")!.label).toBe("2");

  // Pressing a file loads numbered text lines.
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

test("T191: dot folders and dot files sit after plain ones in gray, and still open", async () => {
  const app = await open("./FilesPanel.fixture.tsx", VIEW);
  await app.press("id:pick-s2");
  await app.press("id:panel-toggle");
  await app.waitFor("id:files-row-t:docs");
  const y = (path: string) => app.layout(`id:files-row-t:${path}`)!.y;
  const order = ["docs", ".agents", "blob.bin", "huge.log", "notes.txt", ".env"];
  expect([...order].sort((a, b) => y(a) - y(b))).toEqual(order);
  const ink = (path: string) => app.spanStyle(`id:files-row-t:${path} >> text:${path}`).color;
  expect(ink(".agents")).toBe(ink(".env"));
  expect(ink("docs")).toBe(ink("notes.txt"));
  expect(ink(".agents")).not.toBe(ink("docs"));
  await app.press("id:files-row-t:.agents");
  await app.waitFor("id:files-row-t:.agents/skill.md");
});

test("files panel drops folder listings begun before a refresh, lists folders expanded offline on reconnect, and forgets folders that are gone", async () => {
  const app = await open("./FilesPanel.fixture.tsx", VIEW);
  await app.waitFor("id:panel-toggle");
  await app.press("id:panel-toggle");
  await app.waitFor("id:panel-tab-files");
  await app.press("id:panel-tab-files");
  await app.waitFor("id:files-row-t:src");
  const calls = () => app.accessibility("id:folder-calls")!.label;

  // A folder listed while a refresh is pending is listed again after the new root arrives.
  await app.press("id:toggle-hold-tree");
  await app.press("id:files-refresh");
  await app.press("id:files-row-t:src");
  await app.waitFor("id:files-row-t:src/main.rs");
  await app.press("id:files-row-t:src");
  await app.press("id:release-tree");
  await app.press("id:toggle-hold-tree");
  await app.waitUntil(() => app.accessibility("id:tree-calls")!.label === "2");
  await app.press("id:files-row-t:src");
  await app.waitUntil(() => calls() === "src,src");
  await app.waitFor("id:files-row-t:src/main.rs");
  await app.press("id:files-row-t:src");

  // After a refresh forgets `src`, expanding it offline lists nothing until the connection is back.
  await app.press("id:files-refresh");
  await app.waitUntil(() => app.accessibility("id:tree-calls")!.label === "3");
  await app.press("id:toggle-online");
  await app.press("id:files-row-t:src");
  expect(calls()).toBe("src,src");
  await app.press("id:toggle-online");
  await app.waitUntil(() => calls() === "src,src,src");
  await app.waitFor("id:files-row-t:src/main.rs");

  // A refresh after the expanded folder is deleted forgets it instead of failing on every refresh.
  await app.press("id:toggle-src-gone");
  await app.press("id:files-refresh");
  await app.waitUntil(() => !app.shows("id:files-row-t:src"));
  await app.press("id:toggle-src-gone");
  await app.press("id:files-refresh");
  await app.waitFor("id:files-row-t:src");
  expect(calls()).toBe("src,src,src");
  expect(app.shows("id:files-folder-error")).toBe(false);
  expect(app.shows("id:files-row-t:src/main.rs")).toBe(false);
});

test("a folder that failed to list is not listed again when another folder loads, and its error goes once a refresh drops it", async () => {
  const app = await open("./FilesPanel.fixture.tsx", VIEW);
  await app.waitFor("id:panel-toggle");
  await app.press("id:panel-toggle");
  await app.waitFor("id:panel-tab-files");
  await app.press("id:panel-tab-files");
  await app.waitFor("id:files-row-t:src");
  const calls = () => app.accessibility("id:folder-calls")!.label;

  await app.press("id:files-row-t:locked");
  await app.waitFor("id:files-folder-error");
  await app.press("id:files-row-t:src");
  await app.waitFor("id:files-row-t:src/main.rs");
  expect(calls()).toBe("locked,src");
  expect(app.shows("id:files-folder-error")).toBe(true);
  await app.press("id:files-row-t:locked");
  expect(app.shows("id:files-folder-error")).toBe(false);

  // A folder collapsed before its failure arrives leaves no error behind.
  await app.press("id:toggle-hold-locked");
  await app.press("id:files-row-t:locked");
  await app.waitUntil(() => calls() === "locked,src,locked");
  await app.press("id:files-row-t:locked");
  await app.press("id:release-tree");
  await app.press("id:toggle-hold-locked");
  await app.wait(50);
  expect(app.shows("id:files-folder-error")).toBe(false);

  // A folder that fails while a refresh is pending, and is gone from the new root, leaves no error behind.
  await app.press("id:files-row-t:src");
  await app.press("id:files-refresh");
  await app.waitUntil(() => app.accessibility("id:tree-calls")!.label === "2");
  await app.press("id:toggle-src-gone");
  await app.press("id:toggle-hold-tree");
  await app.press("id:files-refresh");
  await app.press("id:files-row-t:src");
  await app.waitFor("id:files-folder-error");
  await app.press("id:release-tree");
  await app.waitUntil(() => !app.shows("id:files-row-t:src"));
  expect(app.shows("id:files-folder-error")).toBe(false);
  expect(calls()).toBe("locked,src,locked,src");
});

test("T135 T97: a subfolder's failure counts only while every folder above it is expanded; collapsing a folder clears a failure shown below it and folds its failed subfolders, which list again when expanded", async () => {
  const app = await open("./FilesPanel.fixture.tsx", VIEW);
  await app.waitFor("id:panel-toggle");
  await app.press("id:panel-toggle");
  await app.waitFor("id:panel-tab-files");
  await app.press("id:panel-tab-files");
  await app.waitFor("id:files-row-t:src");
  const calls = () => app.accessibility("id:folder-calls")!.label;
  await app.press("id:files-row-t:src");
  await app.waitFor("id:files-row-t:src/deep");
  await app.press("id:files-row-t:src/deep");
  await app.waitFor("id:files-folder-error");
  await app.press("id:files-row-t:src");
  expect(app.shows("id:files-folder-error")).toBe(false);

  await app.press("id:files-row-t:src");
  await app.waitFor("id:files-row-t:src/deep");
  expect(calls()).toBe("src,src/deep");
  await app.press("id:toggle-hold-locked");
  await app.press("id:files-row-t:src/deep");
  await app.waitUntil(() => calls() === "src,src/deep,src/deep");
  await app.press("id:toggle-hold-locked");
  await app.press("id:files-row-t:src");
  await app.press("id:files-row-t:locked");
  await app.waitFor("id:files-folder-error");
  await app.press("id:release-tree");
  await app.wait(50);
  expect(app.shows("text:list locked: Access is denied. (os error 5)")).toBe(true);
  expect(app.shows("text:list src/deep: Access is denied. (os error 5)")).toBe(false);
  await app.press("id:files-row-t:src");
  await app.waitFor("id:files-row-t:src/deep");
  await app.press("id:files-row-t:src/deep");
  await app.waitUntil(() => calls() === "src,src/deep,src/deep,locked,src/deep");
});
