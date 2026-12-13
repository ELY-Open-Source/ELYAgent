import { expect, open, test } from "nsh/test";

test(
  "embedded libtailscale starts on mobile, enforces 401 loopback auth, fetches real login URL, and rebuilds port on resume",
  async () => {
    const app = await open("./mobile-tailscale.fixture.tsx", { network: "live" });
    await app.waitUntil(() => app.texts().some((l) => l === "done:ok" || l.startsWith("error:")), { timeout: 90_000 });
    const lines = app.texts();
    const errors = lines.filter((l) => l.startsWith("error:"));
    expect(errors).toEqual([]);
    expect(lines).toContain("available:true");
    expect(lines.some((l) => l.startsWith("start:port=") && l.includes("toklen=64"))).toBe(true);
    expect(lines).toContain("unauth:401");
    expect(lines).toContain("login:online=false hasUrl=true");
    expect(lines).toContain("login2:online=false hasUrl=true");
    expect(lines.some((l) => l.startsWith("resume:port=") && l.includes("tokChanged=true toklen=64"))).toBe(true);
    expect(lines).toContain("oldClosed:true");
    expect(lines).toContain("newUnauth:401");
    expect(lines).toContain("done:ok");
  },
  120_000,
);

test(
  "phone App first launch chooses Tailscale, starts embedded libtailscale, and opens real sign-in inside the in-app WebView overlay",
  async () => {
    const app = await open("../App.tsx", { network: "live" });
    await app.waitFor("id:mobile-onboarding", { timeout: 15_000 });
    await app.waitFor("id:onboarding-choose-tailscale", { timeout: 10_000 });
    await app.press("id:onboarding-choose-tailscale");
    await app.waitFor("id:connection-tailscale-signin", { timeout: 10_000 });
    await app.press("id:connection-tailscale-signin");
    await app.waitFor("id:tailscale-auth-sheet", { timeout: 30_000 });
    await app.waitFor("id:tailscale-auth-webview", { timeout: 10_000 });
    expect(app.shows("id:tailscale-auth-close")).toBe(true);
    expect(app.shows("id:tailscale-auth-external")).toBe(true);
    await app.press("id:tailscale-auth-close");
    await app.waitUntil(() => !app.shows("id:tailscale-auth-sheet"), { timeout: 5_000 });
    await app.waitFor("id:connection-tailscale-open", { timeout: 5_000 });
    expect(app.shows("id:mobile-onboarding")).toBe(true);
  },
  120_000,
);
