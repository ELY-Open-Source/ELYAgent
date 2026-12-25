import { expect, open, test } from "nsh/test";

// Headless text takes no metrics from the font, so only `--target macos` or `ios` can fail this; the usual runs do not reach it.
test("five lines of the app's font are five line heights tall, at every weight, as plain text and in the conversation's text view", async () => {
  const app = await open("./lines.fixture.tsx");
  await app.waitFor("id:view-700-20/5");
  for (const how of ["text", "view"])
    for (const weight of [400, 500, 700])
      for (const line of [16, 20]) {
        const id = `${how}-${weight}-${line}`;
        const height = (n: number) => app.layout(`id:${id}/${n}`)!.height;
        expect([id, Math.round(height(1)), Math.round(height(5))]).toEqual([id, line, line * 5]);
      }
});
