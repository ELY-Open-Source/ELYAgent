import { expect, open, test } from "nsh/test";

type App = Awaited<ReturnType<typeof open>>;
type Node = NonNullable<ReturnType<App["accessibility"]>>;

const PHONE = { width: 390, height: 844, platform: "ios" } as const;
const PRESSABLE = new Set(["button", "switch", "checkbox", "tab", "link", "menuitem", "radio"]);
const SKIPPED = new Set(["ERR_NSH_TEST_NOT_FOUND", "ERR_NSH_TEST_DISABLED", "ERR_NSH_TEST_COVERED"]);

const pressable = (node: Node, out: Node[] = []): Node[] => {
  if (node.role && PRESSABLE.has(node.role) && !node.disabled && node.name) out.push(node);
  for (const child of node.children) pressable(child, out);
  return out;
};

// Presses every enabled control a phone shows, again for each control a press reveals, so any path to a restricted call is taken.
const pressEverything = async (app: App, root?: string) => {
  const pressed = new Set<string>();
  for (let round = 0; round < 8; round++) {
    const fresh = pressable(app.accessibility(root)!).filter((n) => !pressed.has(`${n.role}[${n.name}]`));
    if (fresh.length === 0) return pressed.size;
    for (const n of fresh) {
      const key = `${n.role}[${n.name}]`;
      pressed.add(key);
      await app.press(`role:${key}`).catch((e: { code?: string }) => {
        if (!SKIPPED.has(e.code ?? "")) throw e;
      });
    }
  }
  throw new Error("controls kept appearing after 8 rounds of presses");
};

const switches = (node: Node): number => (node.role === "switch" ? 1 : 0) + node.children.reduce((n, c) => n + switches(c), 0);
const label = (app: App, id: string) => app.accessibility(`id:${id}`)!.label ?? "";
const logged = (app: App) => app.texts().find((s) => s.startsWith("log:"))!.slice(4).split("|").filter(Boolean);

test("A89: no control a phone shows on the agents page calls agents.update or agents.login", async () => {
  const app = await open("./AgentsPage.fixture.tsx", PHONE);
  await app.waitFor("id:agent-row-claude");
  expect(await pressEverything(app)).toBeGreaterThan(0);
  expect(label(app, "restricted")).toBe("");
  expect(switches(app.accessibility()!)).toBe(0);
});

test("A89: no control a phone shows on the workflows page calls workflows.save or workflows.delete", async () => {
  const app = await open("./WorkflowsPage.fixture.tsx", PHONE);
  await app.waitFor("id:workflow-editor");
  expect(await pressEverything(app)).toBeGreaterThan(0);
  expect(label(app, "restricted")).toBe("");
});

test("A89: no control a phone shows on the MCP page calls mcp.save or mcp.check", async () => {
  const app = await open("./McpPage.fixture.tsx", PHONE);
  await app.waitFor("id:mcp-row:github");
  await pressEverything(app);
  expect(logged(app).filter((s) => s.startsWith("save:") || s.startsWith("check:"))).toEqual([]);
  expect(switches(app.accessibility()!)).toBe(0);
});

test("A89: no control a phone shows on the automations page calls automations.save or automations.delete", async () => {
  const app = await open("../automations/Automations.fixture.tsx", PHONE);
  await app.press("id:automations");
  await app.waitFor("id:automations-page");
  expect(await pressEverything(app, "id:automations-page")).toBeGreaterThan(0);
  expect(logged(app).filter((s) => s.startsWith("save:") || s.startsWith("delete:"))).toEqual([]);
  expect(switches(app.accessibility()!)).toBe(0);
});
