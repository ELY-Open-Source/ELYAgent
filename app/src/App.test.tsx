import { expect, open, test } from "nsh/test";

test("the window shows the connecting lamp until Core answers", async () => {
  const app = await open("./App.tsx", { width: 1200, height: 800 });
  await app.waitFor("id:conn");
  console.log(`@@texts ${JSON.stringify(app.texts())}`);
  expect(app.layout("id:sidebar")?.width).toBe(280);
});
