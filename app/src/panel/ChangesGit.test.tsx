import { expect, open, test } from "nsh/test";

test("T212: the changes tab makes its git area once, so opening it, a turn's end and a reconnect each read git once", async () => {
  const app = await open("./ChangesGit.fixture.tsx", { width: 420, height: 640, platform: "windows", host: {} });
  await app.waitFor("id:git-branch");
  const calls = async () => {
    await app.wait(50);
    return app.accessibility("id:calls")!.label;
  };
  expect(await calls()).toBe("status");
  await app.host.send("turn");
  expect(await calls()).toBe("status,status");
  await app.host.send("online", false);
  await app.host.send("online", true);
  expect(await calls()).toBe("status,status,status");
});
