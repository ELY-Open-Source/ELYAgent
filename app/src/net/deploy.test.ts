import { expect, test } from "nsh/test";
import type { DeployState } from "../protocol/DeployState";
import { Core } from "./core";
import { FakeLink, waitFor } from "./mobile.fake";

/** A link that closes when the app asks to deploy, as when the start reply is lost. */
class Dropping extends FakeLink {
  override async write(data: string): Promise<void> {
    if ((JSON.parse(data) as { method: string }).method === "link.deploy") return this.end();
    return super.write(data);
  }
}

const HUB = "https://ely-hub.example.workers.dev";
const OLD: DeployState = { state: "done", started: 1, url: HUB, code: "ABCD2345", expires: Date.now() + 600_000 };

for (const [name, before, held] of [
  ["a deploy Core shows after a reconnect supersedes the closed connection that refused its start", null, { state: "done", started: 2, url: HUB, code: "EFGH2345", expires: Date.now() + 600_000 }],
  ["a start lost with the connection stays refused when Core shows no deploy after a reconnect", null, null],
  ["a start lost with the connection stays refused when Core shows only the deploy from before it", OLD, OLD],
] as [string, DeployState | null, DeployState | null][]) {
  test(`T170 ${name}`, async () => {
    let dials = 0;
    const core = new Core(
      async () => {
        const link = ++dials === 1 ? new Dropping() : new FakeLink();
        const deploy = dials === 1 ? before : held;
        queueMicrotask(() => link.push({ type: "hello", version: 3, ...(deploy ? { deploy } : {}) }));
        return link;
      },
      () => Promise.resolve(),
    );
    const running = core.run();
    try {
      await waitFor(() => core.state() === "open");
      await core.startDeploy();
      expect(core.deployRefused()).toBe("Error: core: connection closed");
      await waitFor(() => dials === 2 && core.state() === "open");
      expect(core.deploy()).toEqual(held);
      expect(core.deployRefused()).toBe(held && held !== before ? null : "Error: core: connection closed");
    } finally {
      core.close();
      await running;
    }
  });
}
