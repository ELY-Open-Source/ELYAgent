import type { App } from "nsh/test";

/** Opens the composer's agent, model and level panel for a test, unless it is open. */
export async function openSetup(app: App): Promise<void> {
  if (app.count("id:composer-setup:panel") > 0) return;
  await app.press("id:composer-setup");
  await app.waitFor("id:composer-setup:panel");
}
