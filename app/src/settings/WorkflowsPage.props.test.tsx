import { expect, open, test, type App } from "nsh/test";
import { forAll } from "../prop";

const VIEW = { width: 1024, height: 900, platform: "windows" } as const;

test("I65 property: after any save, rename, set default or delete the page lists what Core holds, the default included, also when the list read after it is lost; a refused change leaves the list and the draft and says so", async () => {
  await forAll(12, async (rng, log) => {
    const app = await open("./WorkflowsPage.fixture.tsx", VIEW);
    await app.waitFor("id:workflow-editor");
    // The built-in's writer uses an agent that is off, which no save takes.
    await app.press("id:workflow-role-remove-2");
    await app.press("id:workflow-save");
    await app.waitUntil(() => app.enabled("id:workflow-duplicate") && !app.enabled("id:workflow-save"));
    const label = (id: string) => app.accessibility(id)!.label ?? "";
    let names = ["ely"];
    let made = 0;
    const shown = (a: App) => names.map((n) => `${a.count(`id:workflow-item-${n}`)}${n}${a.count(`id:workflow-default-${n}`) ? "*" : ""}`).join(",");
    const listed = (core: string) => core.split(",").map((n) => `1${n}`).join(",");
    const settled = () => app.waitUntil(() => app.enabled("id:workflows-new"));
    for (let step = 0; step < 14; step++) {
      const lost = rng.int(0, 2) === 0;
      const refused = rng.int(0, 4) === 0;
      await app.host.send("lose-list", lost);
      await app.host.send("refuse", refused);
      const name = rng.pick(names);
      await app.press(`id:workflow-item-${name}`);
      const before = label("id:core-list");
      const op = rng.pick(["copy", "copy", "rename", "default", "delete"]);
      const how = `${op} ${name}${lost ? " lost" : ""}${refused ? " refused" : ""}`;
      let keeps = name;
      if (op === "copy" || op === "rename") {
        if (op === "rename" && name === "ely") continue;
        if (op === "copy") {
          await app.press("id:workflow-duplicate");
          await app.waitFor("id:workflow-cancel");
        }
        keeps = `w${++made}`;
        await app.clear("id:workflow-name");
        await app.type("id:workflow-name", keeps);
        await app.press("id:workflow-save");
      } else if (op === "default") {
        if (app.count("id:workflow-set-default") === 0) continue;
        await app.press("id:workflow-set-default");
      } else {
        if (name === "ely") continue;
        await app.press("id:workflow-delete");
      }
      await settled();
      log.push(how);
      const core = label("id:core-list");
      expect([log.join(), core === before]).toEqual([log.join(), refused]);
      const gone = names.filter((n) => !core.split(",").some((c) => c.replace("*", "") === n));
      names = core.split(",").map((n) => n.replace("*", ""));
      expect([log.join(), shown(app)]).toEqual([log.join(), listed(core)]);
      expect([log.join(), gone.map((n) => app.count(`id:workflow-item-${n}`))]).toEqual([log.join(), gone.map(() => 0)]);
      expect([log.join(), app.count("id:workflow-form-error"), app.count("id:workflows-page-error")]).toEqual([log.join(), refused ? 1 : 0, lost && !refused ? 1 : 0]);
      const after = op === "delete" && !refused ? core.split(",").find((n) => n.endsWith("*"))!.replace("*", "") : keeps;
      expect([log.join(), app.value("id:workflow-name")]).toEqual([log.join(), after]);
    }
    app.dispose();
  });
}, 120_000);

test("I65: a change that Core answers after the page moved to another machine leaves that machine's page alone", async () => {
  const app = await open("./WorkflowsPage.fixture.tsx", VIEW);
  await app.waitFor("id:workflow-editor");
  await app.press("id:workflow-role-remove-2");
  await app.press("id:workflow-save");
  await app.waitUntil(() => app.enabled("id:workflow-duplicate") && !app.enabled("id:workflow-save"));
  await app.press("id:workflow-duplicate");
  await app.press("id:fixture-hold-save");
  await app.press("id:workflow-save");
  await app.waitUntil(() => !app.enabled("id:workflows-new"));
  await app.press("id:fixture-mac-online");
  await app.press("id:settings-machine-select");
  await app.waitFor("id:settings-machine-select:menu");
  await app.press("id:settings-machine-select:item:1");
  await app.waitUntil(() => app.enabled("id:workflows-new"));
  await app.press("id:fixture-release-save");
  await app.waitUntil(() => app.accessibility("id:core-list")!.label === "ely*,ely-copy");
  await app.wait(50);
  expect([app.count("id:workflow-item-ely"), app.count("id:workflow-item-ely-copy"), app.value("id:workflow-name"), app.count("id:workflow-form-error")]).toEqual([1, 0, "ely", 0]);
});
