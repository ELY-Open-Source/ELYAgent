import { expect, open, test } from "nsh/test";

const VIEW = { width: 1024, height: 820, platform: "windows" } as const;
type App = Awaited<ReturnType<typeof open>>;
const stored = (app: App) => JSON.parse(app.texts().find((s) => s.startsWith("stored:"))!.slice(7));
const log = (app: App) => app.texts().find((s) => s.startsWith("log:"))!;
/** Whether the view `id` shows the text `text`. */
const says = (app: App, id: string, text: string) => {
  if (app.count(`id:${id} >> text:${text}`) > 0) return true;
  const at = app.layout(`id:${id}`);
  return at !== null && JSON.stringify(at) === JSON.stringify(app.layout(`text:${text}`));
};
const ready = async () => {
  const app = await open("./McpPage.fixture.tsx", VIEW);
  await app.waitFor("id:mcp-row:github");
  await app.waitUntil(() => app.enabled("id:mcp-new"));
  return app;
};
const add = async (app: App, name: string, json: string) => {
  await app.press("id:mcp-new");
  await app.waitFor("id:mcp-editor");
  if (name) await app.type("id:mcp-name", name);
  await app.type("id:mcp-json", json);
  await app.press("id:mcp-save");
};

test("rows show the name, the command or address, missing variables and the switch (T131)", async () => {
  const app = await ready();
  expect(says(app, "mcp-target:github", "npx -y gh-mcp")).toBe(true);
  expect(says(app, "mcp-target:docs", "https://docs.example/mcp")).toBe(true);
  expect(says(app, "mcp-missing:github", "Missing variables: GH_HOST")).toBe(true);
  expect(app.shows("id:mcp-missing:docs")).toBe(false);
  expect(app.accessibility("id:mcp-toggle:github")!.checked).toBe("true");
  expect(app.accessibility("id:mcp-toggle:docs")!.checked).toBe("false");
  expect(app.accessibility("id:mcp-toggle:docs")!.label).toBe("Enable docs");
});

test("http and sse servers name the usable agents that cannot take them; ely is marked reserved (T131)", async () => {
  const app = await ready();
  await app.waitFor("id:mcp-unsupported:events");
  expect(says(app, "mcp-unsupported:docs", "Not passed to unsupported agents: Gemini CLI")).toBe(true);
  expect(says(app, "mcp-unsupported:events", "Not passed to unsupported agents: Codex, Gemini CLI")).toBe(true);
  expect(app.shows("id:mcp-unsupported:github")).toBe(false);
  expect(says(app, "mcp-reserved:ely", "\"ely\" is reserved for Ely's own server and is not passed to agents")).toBe(true);
  expect(app.shows("id:mcp-reserved:github")).toBe(false);
});

test("the switch saves the whole file with the masked secrets kept (T131)", async () => {
  const app = await ready();
  await app.press("id:mcp-toggle:docs");
  await app.waitUntil(() => app.accessibility("id:mcp-toggle:docs")!.checked === "true");
  expect(log(app)).toBe("log:save:local:github,docs,events,ely");
  const s = stored(app);
  expect(s.docs.disabled).toBeUndefined();
  expect(s.docs.headers.Authorization).toBe("Bearer key");
  expect(s.github.env).toEqual({ TOKEN: "secret", HOST: "${GH_HOST}" });
});

test("a new server is saved and checked, showing its tool count (T131)", async () => {
  const app = await ready();
  await add(app, "files", '{"command": "fs-mcp", "args": ["/work"]}');
  await app.waitFor("id:mcp-tools:files");
  expect(says(app, "mcp-tools:files", "2 tools")).toBe(true);
  expect(app.shows("id:mcp-editor")).toBe(false);
  expect(log(app)).toBe("log:save:local:github,docs,events,ely,files|check:files");
  expect(stored(app).files).toEqual({ command: "fs-mcp", args: ["/work"] });
});

test("a pasted mcpServers object only adds: a taken name, even the edited one, is refused before saving (T131)", async () => {
  const app = await ready();
  await app.press("id:mcp-row:github");
  await app.waitFor("id:mcp-editor");
  await app.clear("id:mcp-json");
  await app.type("id:mcp-json", '{"mcpServers": {"a": {"command": "a"}, "github": {"command": "b"}}}');
  await app.press("id:mcp-save");
  await app.waitFor("id:mcp-form-error");
  expect(says(app, "mcp-form-error", "A server named github already exists")).toBe(true);
  await app.clear("id:mcp-json");
  await app.type("id:mcp-json", '{"mcpServers": {"a": {"command": "a"}, "b": {"type": "sse", "url": "https://b.example/sse"}}}');
  await app.press("id:mcp-save");
  await app.waitFor("id:mcp-row:b");
  expect(app.shows("id:mcp-row:a")).toBe(true);
  expect(app.shows("id:mcp-row:github")).toBe(true);
  expect(stored(app).github.command).toBe("npx");
  expect(log(app)).toBe("log:save:local:github,docs,events,ely,a,b|check:a|check:b");
});

test("a pasted object with fields beside mcpServers, a prototype key, a lone surrogate, a switch in one server, bad JSON or a bad name: each refused without saving (T131)", async () => {
  const app = await ready();
  await app.press("id:mcp-new");
  await app.type("id:mcp-name", "x");
  const tries: [string, string][] = [
    ["{command", "Invalid JSON"],
    ['{"mcpServers": {"a": {"command": "a"}}, "disabled": true}', "JSON must be a server object or an mcpServers object"],
    ['{"command": "x", "__proto__": {}}', "JSON must be a server object or an mcpServers object"],
    ['{"command": "x", "args": ["\\uD800"]}', "Invalid JSON"],
    ['{"command": "x", "disabled": false}', "JSON must be a server object or an mcpServers object"],
  ];
  for (const [json, error] of tries) {
    await app.clear("id:mcp-json");
    await app.type("id:mcp-json", json);
    await app.press("id:mcp-save");
    expect(says(app, "mcp-form-error", error)).toBe(true);
  }
  await app.clear("id:mcp-json");
  await app.type("id:mcp-json", '{"command": "x"}');
  await app.clear("id:mcp-name");
  await app.type("id:mcp-name", " x");
  await app.press("id:mcp-save");
  expect(says(app, "mcp-form-error", "Enter a name without leading or trailing spaces")).toBe(true);
  expect(log(app)).toBe("log:");
});

test("editing shows the masks and keeps the saved secret; renaming with a mask is refused by Core with its reason (T131)", async () => {
  const app = await ready();
  await app.press("id:mcp-row:github");
  await app.waitFor("id:mcp-editor");
  expect(app.value("id:mcp-name")).toBe("github");
  expect(app.value("id:mcp-json")).toContain('"TOKEN": "••••••"');
  expect(app.value("id:mcp-json")).toContain('"HOST": "${GH_HOST}"');
  expect(app.enabled("id:mcp-toggle:github")).toBe(false);
  await app.clear("id:mcp-name");
  await app.type("id:mcp-name", "gh");
  await app.clear("id:mcp-json");
  await app.type("id:mcp-json", '{"command": "npx", "args": ["gh-mcp@2"], "env": {"TOKEN": "••••••"}}');
  await app.press("id:mcp-save");
  await app.waitFor("id:mcp-form-error");
  expect(says(app, "mcp-form-error", "Request failed") && says(app, "mcp-form-error", "gh: env.TOKEN is masked but has no saved value")).toBe(true);
  expect(stored(app).github.env.TOKEN).toBe("secret");
  await app.clear("id:mcp-name");
  await app.type("id:mcp-name", "github");
  await app.press("id:mcp-save");
  await app.waitFor("id:mcp-tools:github");
  expect(stored(app).github).toEqual({ command: "npx", args: ["gh-mcp@2"], env: { TOKEN: "secret" } });
  expect(app.shows("id:mcp-missing:github")).toBe(false);
});

test("renaming moves the server in place and drops the old name's check (T131)", async () => {
  const app = await ready();
  await app.press("id:mcp-check:events");
  await app.waitFor("id:mcp-tools:events");
  await app.press("id:mcp-row:events");
  await app.clear("id:mcp-name");
  await app.type("id:mcp-name", "manual");
  await app.press("id:mcp-save");
  await app.waitFor("id:mcp-tools:manual");
  expect(app.shows("id:mcp-row:events")).toBe(false);
  expect(app.shows("id:mcp-tools:events")).toBe(false);
  expect(stored(app).manual).toEqual({ type: "sse", url: "https://e.example/sse" });
  expect(log(app)).toBe("log:check:events|save:local:github,docs,manual,ely|check:manual");
});

test("a disabled server stays off when edited and is not checked (T131)", async () => {
  const app = await ready();
  await app.press("id:mcp-row:docs");
  await app.waitFor("id:mcp-editor");
  expect(app.value("id:mcp-json")).not.toContain("disabled");
  await app.press("id:mcp-save");
  await app.waitUntil(() => !app.shows("id:mcp-editor"));
  expect(stored(app).docs.disabled).toBe(true);
  expect(log(app)).toBe("log:save:local:github,docs,events,ely");
});

test("delete takes two presses (T131)", async () => {
  const app = await ready();
  await app.press("id:mcp-row:docs");
  await app.press("id:mcp-delete");
  expect(says(app, "mcp-delete", "Confirm delete")).toBe(true);
  expect(log(app)).toBe("log:");
  await app.press("id:mcp-delete");
  await app.waitUntil(() => !app.shows("id:mcp-row:docs"));
  expect(log(app)).toBe("log:save:local:github,events,ely");
  expect(stored(app).docs).toBeUndefined();
});

test("a check shows Checking, then Core's whole error text (T131)", async () => {
  const app = await ready();
  await add(app, "bad", '{"command": "nope"}');
  await app.waitFor("id:mcp-check-error:bad");
  await app.host.send("hold");
  await app.press("id:mcp-check:bad");
  expect(says(app, "mcp-check:bad", "Checking")).toBe(true);
  expect(app.enabled("id:mcp-check:bad")).toBe(false);
  expect(app.shows("id:mcp-check-error:bad")).toBe(false);
  await app.host.send("release");
  await app.waitFor("id:mcp-check-error:bad");
  expect(says(app, "mcp-check-error:bad", "spawn nope: program not found\nline two of stderr: exit 127")).toBe(true);
  expect(says(app, "mcp-check:bad", "Check")).toBe(true);
});

test("an earlier check's late reply does not replace a later check's result (T131)", async () => {
  const app = await ready();
  await app.host.send("hold");
  await app.press("id:mcp-check:github");
  await app.press("id:mcp-row:github");
  await app.clear("id:mcp-json");
  await app.type("id:mcp-json", '{"command": "nope", "env": {"TOKEN": "••••••"}}');
  await app.press("id:mcp-save");
  await app.host.send("release-one");
  await app.waitUntil(() => !app.shows("id:mcp-editor"));
  await app.host.send("release-one");
  await app.waitFor("id:mcp-check-error:github");
  await app.host.send("release");
  await app.waitUntil(() => log(app).split("|").length === 3);
  expect(app.shows("id:mcp-check-error:github")).toBe(true);
  expect(app.shows("id:mcp-tools:github")).toBe(false);
  expect(log(app)).toBe("log:save:local:github,docs,events,ely|check:github|check:github");
});

test("a list with a new revision closes the open edit and drops every check (T131)", async () => {
  const app = await ready();
  await app.press("id:mcp-check:github");
  await app.press("id:mcp-check:events");
  await app.waitFor("id:mcp-tools:events");
  await app.press("id:mcp-row:events");
  await app.press("id:mcp-delete");
  await app.host.send("offline");
  await app.host.send("elsewhere");
  await app.host.send("online");
  await app.waitFor("id:mcp-row:extra");
  expect(app.shows("id:mcp-editor")).toBe(false);
  expect(app.shows("id:mcp-tools:github")).toBe(false);
  expect(app.shows("id:mcp-tools:events")).toBe(false);
  expect(says(app, "mcp-target:github", "other")).toBe(true);
  expect(log(app)).toBe("log:check:github|check:events");
});

test("a save on a list the file has left is refused, said, and the list reloads; the next save goes through (T131)", async () => {
  const app = await ready();
  await app.host.send("elsewhere");
  await app.press("id:mcp-toggle:docs");
  await app.waitFor("id:mcp-page-error");
  expect(says(app, "mcp-page-error", "MCP config changed elsewhere; list reloaded, please try again")).toBe(true);
  await app.waitFor("id:mcp-row:extra");
  expect(stored(app).docs.disabled).toBe(true);
  expect(stored(app).github).toEqual({ command: "other" });
  await app.press("id:mcp-toggle:docs");
  await app.waitUntil(() => app.accessibility("id:mcp-toggle:docs")!.checked === "true");
  expect(stored(app).github).toEqual({ command: "other" });
  expect(log(app)).toBe("log:save:local:github,docs,events,ely|save:local:github,docs,events,ely,extra");
});

test("a list read before an earlier save landed cannot overwrite that save (T131)", async () => {
  const app = await ready();
  await app.host.send("hold");
  await app.press("id:mcp-toggle:docs");
  await app.host.send("remote");
  await app.host.send("local");
  await app.host.send("release-one");
  await app.waitFor("id:mcp-row:github");
  await app.host.send("release");
  await app.waitUntil(() => stored(app).docs.disabled === undefined);
  expect(app.accessibility("id:mcp-toggle:docs")!.checked).toBe("false");
  await app.press("id:mcp-toggle:github");
  await app.waitFor("id:mcp-page-error");
  await app.waitUntil(() => app.accessibility("id:mcp-toggle:docs")!.checked === "true");
  expect(stored(app).github.disabled).toBeUndefined();
  expect(stored(app).docs.disabled).toBeUndefined();
});

test("a check runs on the server the page shows: once the file has moved on, Core starts nothing, the row shows no result and the list reloads (T131)", async () => {
  const app = await ready();
  await app.host.send("elsewhere");
  await app.press("id:mcp-check:github");
  await app.waitFor("id:mcp-page-error");
  await app.waitFor("id:mcp-row:extra");
  expect(says(app, "mcp-page-error", "MCP config changed elsewhere; list reloaded, please try again")).toBe(true);
  expect(app.shows("id:mcp-tools:github")).toBe(false);
  await app.press("id:mcp-check:github");
  await app.waitFor("id:mcp-tools:github");
  expect(says(app, "mcp-target:github", "other")).toBe(true);
});

test("a check result goes when the server's missing variables change, the file unchanged (T131)", async () => {
  const app = await ready();
  await app.press("id:mcp-check:github");
  await app.press("id:mcp-check:events");
  await app.waitFor("id:mcp-tools:events");
  await app.waitFor("id:mcp-tools:github");
  await app.host.send("offline");
  await app.host.send("env");
  await app.host.send("online");
  await app.waitUntil(() => !app.shows("id:mcp-missing:github"));
  expect(app.shows("id:mcp-tools:github")).toBe(false);
  expect(app.shows("id:mcp-tools:events")).toBe(true);
});

test("a save after a refused one clears the conflict notice (T131)", async () => {
  const app = await ready();
  await app.host.send("elsewhere");
  await app.press("id:mcp-new");
  await app.type("id:mcp-name", "fresh");
  await app.type("id:mcp-json", '{"command": "f"}');
  await app.press("id:mcp-save");
  await app.waitFor("id:mcp-page-error");
  await app.waitFor("id:mcp-row:extra");
  await app.press("id:mcp-save");
  await app.waitFor("id:mcp-row:fresh");
  expect(app.shows("id:mcp-page-error")).toBe(false);
  expect(stored(app).fresh).toEqual({ command: "f" });
});

test("editing a server named ely unchanged saves it as it was (T131)", async () => {
  const app = await ready();
  await app.press("id:mcp-row:ely");
  await app.press("id:mcp-save");
  await app.waitUntil(() => !app.shows("id:mcp-editor"));
  expect(stored(app).ely).toEqual({ command: "mine" });
  expect(app.shows("id:mcp-form-error")).toBe(false);
});

test("switching machines shows the other machine's servers and drops a save still in flight (T131)", async () => {
  const app = await ready();
  await app.host.send("hold");
  await app.press("id:mcp-toggle:docs");
  await app.host.send("remote");
  await app.host.send("release");
  await app.waitFor("id:mcp-row:far");
  expect(app.shows("id:mcp-row:github")).toBe(false);
  expect(app.enabled("id:mcp-toggle:far")).toBe(true);
  expect(log(app)).toBe("log:save:local:github,docs,events,ely");
});

test("offline: the machine is named offline and nothing can change (T131)", async () => {
  const app = await ready();
  await app.host.send("offline");
  await app.waitFor("id:mcp-offline");
  expect(app.enabled("id:mcp-new")).toBe(false);
  expect(app.enabled("id:mcp-toggle:github")).toBe(false);
  expect(app.enabled("id:mcp-check:github")).toBe(false);
});

test("a failed save from the switch shows Core's text on the page (T131)", async () => {
  const app = await ready();
  await app.host.send("fail");
  await app.press("id:mcp-toggle:docs");
  await app.waitFor("id:mcp-page-error");
  expect(says(app, "mcp-page-error", "Request failed") && says(app, "mcp-page-error", "write mcp.json: disk full")).toBe(true);
  expect(app.accessibility("id:mcp-toggle:docs")!.checked).toBe("false");
});

test("at phone width a long command stays inside its row (T131)", async () => {
  const app = await open("./McpPage.fixture.tsx", { width: 320, height: 700, platform: "android" });
  await app.waitFor("id:mcp-row:github");
  const row = app.layout("id:mcp-row:github")!;
  const target = app.layout("id:mcp-target:github")!;
  expect(target.x + target.width).toBeLessThanOrEqual(row.x + row.width);
  expect(row.x + row.width).toBeLessThanOrEqual(320);
});

test("a phone lists the servers read-only: no new key, no check key, no switches, rows locked (A89, T163)", async () => {
  const app = await open("./McpPage.fixture.tsx", { width: 390, height: 844, platform: "ios" });
  await app.waitFor("id:mcp-row:github");
  expect(app.count("id:mcp-new")).toBe(0);
  expect(app.count("id:mcp-check:github")).toBe(0);
  expect(app.count("id:mcp-toggle:github")).toBe(0);
  expect(app.enabled("id:mcp-row:github")).toBe(false);
});
