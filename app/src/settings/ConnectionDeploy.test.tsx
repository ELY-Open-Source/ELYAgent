import { expect, open, test } from "nsh/test";

const VIEW = { width: 1024, height: 760, platform: "windows" } as const;

test("T170 Deploy shows each step, cancels quietly, shows the phone code with its expiry, and reports a failure", async () => {
  const app = await open("./ConnectionDeploy.fixture.tsx", VIEW);
  await app.waitFor("id:connection-deploy");

  await app.press("id:connection-deploy");
  await app.waitFor("text:Deploying Hub to Cloudflare…");
  expect(app.shows("id:connection-deploy")).toBe(false);
  await app.press("id:fixture-step-login");
  await app.waitFor("text:Waiting for Cloudflare sign-in…");
  await app.press("id:connection-deploy-cancel");
  await app.waitFor("id:connection-deploy");
  expect(app.accessibility("id:fixture-cancels")!.label).toBe("1");
  expect(app.shows("id:connection-deploy-error")).toBe(false);

  await app.press("id:connection-deploy");
  await app.press("id:fixture-step-pair");
  await app.waitFor("text:Pairing this device…");
  await app.press("id:fixture-deploy-ok");
  await app.waitFor("id:connection-phone-code");
  expect(app.shows("id:connection-phone-code >> text:ABCD2345")).toBe(true);
  expect(app.shows("id:connection-phone-code >> text:Expires in 10 min")).toBe(true);
  expect(app.shows("id:connection-phone-code >> text:Phone pairing code")).toBe(true);
  expect(app.value("id:connection-url")).toBe("https://ely-hub.me.workers.dev");
  expect(app.accessibility("id:fixture-linked")!.label).not.toBe("0");

  await app.press("id:connection-deploy");
  expect(app.shows("id:connection-phone-code")).toBe(false);
  await app.press("id:fixture-deploy-fail");
  await app.waitFor("id:connection-deploy-error");
  expect(app.shows("id:connection-deploy-row >> text:Deploy failed: wrangler deploy failed: boom")).toBe(true);
});

test("T170 a deploy keeps its step, cancel key and phone code when the page is left and opened again", async () => {
  const app = await open("./ConnectionDeploy.fixture.tsx", VIEW);
  await app.waitFor("id:connection-deploy");
  await app.press("id:connection-deploy");
  await app.press("id:fixture-step-login");
  await app.waitFor("text:Waiting for Cloudflare sign-in…");

  await app.press("id:fixture-toggle");
  await app.waitUntil(() => !app.shows("id:connection-deploy-row"));
  await app.press("id:fixture-toggle");
  await app.waitFor("text:Waiting for Cloudflare sign-in…");
  expect(app.shows("id:connection-deploy-cancel")).toBe(true);

  await app.press("id:fixture-toggle");
  await app.waitUntil(() => !app.shows("id:connection-deploy-row"));
  await app.press("id:fixture-deploy-ok");
  await app.press("id:fixture-toggle");
  await app.waitFor("id:connection-phone-code >> text:ABCD2345");
});

test("T170 a Core that ends mid-deploy gives the Deploy key back, and the phone code hides once another hub is linked", async () => {
  const app = await open("./ConnectionDeploy.fixture.tsx", VIEW);
  await app.waitFor("id:connection-deploy");
  await app.press("id:connection-deploy");
  await app.waitFor("id:connection-deploy-cancel");
  await app.press("id:fixture-restart");
  await app.waitFor("id:connection-deploy");

  await app.press("id:connection-deploy");
  await app.press("id:fixture-deploy-ok");
  await app.waitFor("id:connection-phone-code");
  await app.press("id:fixture-other-hub");
  await app.waitUntil(() => !app.shows("id:connection-phone-code"));
});

test("T170 a deploy started over a Tailscale link still shows its step and cancel key when the page opens again", async () => {
  const app = await open("./ConnectionDeploy.fixture.tsx", VIEW);
  await app.waitFor("id:connection-deploy");
  await app.press("id:fixture-tailscale");
  await app.waitFor("text:me@example.com");
  await app.press("text:Cloudflare");
  await app.press("id:connection-deploy");
  await app.press("id:fixture-step-login");
  await app.waitFor("text:Waiting for Cloudflare sign-in…");

  await app.press("id:fixture-toggle");
  await app.waitUntil(() => !app.shows("id:connection-deploy-row"));
  await app.press("id:fixture-toggle");
  await app.waitFor("text:Waiting for Cloudflare sign-in…");
  expect(app.shows("id:connection-deploy-cancel")).toBe(true);
});
