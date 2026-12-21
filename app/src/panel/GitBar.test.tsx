import { expect, open, test, type App } from "nsh/test";

const name = (app: App, id: string) => app.accessibility(`id:${id}`)?.name;

const VIEW = { width: 420, height: 640, platform: "windows" } as const;

test("the git bar reads the branch, commits with a message, pushes an unpublished branch, opens a PR form with the session title and links to the PR", async () => {
  const app = await open("./GitBar.fixture.tsx", VIEW);
  await app.waitFor("id:git-branch");
  expect(name(app, "git-branch")).toBe("feature/login");
  expect(name(app, "git-counts")).toBe("2 changed · Unpublished");
  expect(app.count("id:git-pr-create")).toBe(0);
  expect(app.accessibility("id:git-commit")!.disabled).toBe(true);

  await app.type("id:git-message", "Add login form");
  await app.press("id:git-commit");
  await app.waitUntil(() => name(app, "git-counts") === "Working tree clean · Unpublished");
  expect(app.count("id:git-message")).toBe(0);

  expect(name(app, "git-push-target")).toBe("origin/feature/login");
  await app.press("id:git-push");
  await app.waitUntil(() => name(app, "git-counts") === "Working tree clean");
  expect(app.count("id:git-push-target")).toBe(0);
  expect(app.count("id:git-push")).toBe(0);

  await app.press("id:git-pr-create");
  await app.waitFor("id:git-pr-form");
  expect(app.value("id:git-pr-title")).toBe("Add login");
  await app.type("id:git-pr-body", "Adds the form.");
  await app.press("id:git-pr-submit");
  await app.waitFor("id:git-pr");
  expect(name(app, "git-pr-state")).toBe("Open");
  expect(app.count("id:git-pr-form")).toBe(0);
  expect(app.count("id:git-pr-create")).toBe(0);
  await app.press("id:git-pr");
  await app.waitFor("text:opened:https://github.com/ely/app/pull/12");
  expect(name(app, "calls")).toBe(
    'calls:{"kind":"status"}|{"kind":"commit","message":"Add login form","branch":"feature/login"}|{"kind":"push","branch":"feature/login"}|{"kind":"pr","title":"Add login","body":"Adds the form.","branch":"feature/login"}',
  );
});

test("a failed action shows Core's reason until the next action, gh missing shows why the PR is unknown, and a folder outside git says commit is unavailable", async () => {
  const app = await open("./GitBar.fixture.tsx", VIEW);
  await app.waitFor("id:git-branch");
  await app.press("id:fail-next");
  await app.press("id:git-push");
  await app.waitFor("id:git-error");
  expect(name(app, "git-error")).toBe("Push failed: gh: not logged in to any GitHub hosts");

  await app.press("id:gh-missing");
  await app.waitFor("id:git-pr-error");
  expect(name(app, "git-pr-error")).toBe("PR status unavailable: gh is not installed");
  expect(name(app, "git-error")).toBe("Push failed: gh: not logged in to any GitHub hosts");
  expect(app.count("id:git-pr-create")).toBe(0);

  await app.press("id:no-git");
  await app.waitFor("id:git-none");
  expect(name(app, "git-none")).toBe("Not a git repository; commit unavailable");
  expect(app.count("id:git-branch")).toBe(0);
});

test("a status read while a push is in flight neither frees the buttons nor hides the push's failure", async () => {
  const app = await open("./GitBar.fixture.tsx", VIEW);
  await app.waitFor("id:git-push");
  await app.press("id:hold-push");
  await app.press("id:git-push");
  await app.waitUntil(() => app.accessibility("id:git-push")!.disabled);
  await app.press("id:bump");
  expect(app.accessibility("id:git-push")!.disabled).toBe(true);
  expect(name(app, "calls")).toBe('calls:{"kind":"status"}|{"kind":"push","branch":"feature/login"}');
  await app.press("id:release");
  await app.waitFor("id:git-error");
  expect(name(app, "git-error")).toBe("Push failed: rejected: fetch first");
  expect(app.accessibility("id:git-push")!.disabled).toBe(false);
  await app.waitUntil(() => name(app, "calls")!.endsWith('{"kind":"push","branch":"feature/login"}|{"kind":"status"}'));
  expect(name(app, "calls")).toBe('calls:{"kind":"status"}|{"kind":"push","branch":"feature/login"}|{"kind":"status"}');
});

test("an open PR form cannot create the PR once a new commit waits to be pushed", async () => {
  const app = await open("./GitBar.fixture.tsx", VIEW);
  await app.waitFor("id:git-push");
  await app.type("id:git-message", "first");
  await app.press("id:git-commit");
  await app.waitFor("id:git-push");
  await app.press("id:git-push");
  await app.waitFor("id:git-pr-create");
  await app.press("id:git-pr-create");
  await app.press("id:dirty");
  await app.waitFor("id:git-message");
  await app.type("id:git-message", "second");
  await app.press("id:git-commit");
  await app.waitUntil(() => name(app, "git-counts") === "Working tree clean · 1 ahead");
  expect(app.accessibility("id:git-pr-submit")!.disabled).toBe(true);
});

test("a write's failure stays through a failed read and the next good read, until the next write", async () => {
  const app = await open("./GitBar.fixture.tsx", VIEW);
  await app.waitFor("id:git-push");
  await app.press("id:fail-next");
  await app.press("id:git-push");
  await app.waitFor("id:git-error");
  await app.press("id:fail-read");
  await app.press("id:bump");
  await app.waitFor("id:git-read-error");
  expect(name(app, "git-read-error")).toBe("Failed to read git status: index.lock exists");
  expect(name(app, "git-error")).toBe("Push failed: gh: not logged in to any GitHub hosts");
  await app.press("id:bump");
  await app.waitUntil(() => app.count("id:git-read-error") === 0);
  expect(name(app, "git-error")).toBe("Push failed: gh: not logged in to any GitHub hosts");
  await app.press("id:git-push");
  await app.waitUntil(() => app.count("id:git-error") === 0);
});

test("a write Core could not read back after is followed by a read, and a running session cannot write", async () => {
  const app = await open("./GitBar.fixture.tsx", VIEW);
  await app.waitFor("id:git-push");
  await app.press("id:toggle-running");
  expect(app.accessibility("id:git-push")!.disabled).toBe(true);
  expect(app.accessibility("id:git-message")!.disabled).toBe(true);
  await app.press("id:toggle-running");
  await app.press("id:no-state");
  await app.press("id:git-push");
  await app.waitUntil(() => name(app, "git-counts") === "2 changed");
  expect(app.count("id:git-error")).toBe(0);
  expect(name(app, "calls")).toBe('calls:{"kind":"status"}|{"kind":"push","branch":"feature/login"}|{"kind":"status"}');
});

test("T87: a write names the branch on screen, and a refused one reads the state again", async () => {
  const app = await open("./GitBar.fixture.tsx", VIEW);
  await app.waitFor("id:git-push");
  await app.press("id:fail-next");
  await app.press("id:git-push");
  await app.waitFor("id:git-error");
  await app.waitUntil(() => name(app, "calls")!.endsWith('{"kind":"push","branch":"feature/login"}|{"kind":"status"}'));
  expect(name(app, "calls")).toBe('calls:{"kind":"status"}|{"kind":"push","branch":"feature/login"}|{"kind":"status"}');
  expect(name(app, "git-error")).toBe("Push failed: gh: not logged in to any GitHub hosts");
});
