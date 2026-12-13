import { expect, open, test } from "nsh/test";
import { assertIsolatedCore } from "./guard";

for (const reducedMotion of [false, true]) {
  test(`clicking sidebar Tailscale expired notice opens Settings on Connection (reducedMotion=${reducedMotion})`, async () => {
    await assertIsolatedCore();
    const app = await open("../App.tsx", { width: 1200, height: 800, platform: "windows", network: "live", reducedMotion });
    await app.waitFor("id:conn-tailscale-expired", { timeout: 15000 });
    await app.press("id:conn-tailscale-expired");
    await app.waitFor("id:settings-screen", { timeout: 5000 });
    await app.waitFor("id:settings-connection", { timeout: 5000 });
    await app.waitFor("id:connection-tailscale-expired", { timeout: 5000 });
    expect(app.shows("id:connection-tailscale-signin")).toBe(true);
    expect(app.shows("text:Sign in again")).toBe(true);
    expect(app.shows("id:settings-appearance")).toBe(false);
  });
}
