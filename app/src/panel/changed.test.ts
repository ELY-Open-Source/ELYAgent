import { expect, test } from "nsh/test";
import { createChanged } from "./changed";

test("T224: a turn's file count is its last read diff's heads, whoever read it; an older turn read later, a file line that looks like a head and an unread turn count nothing", async () => {
  const heads = (n: number) => Array.from({ length: n }, (_, i) => `diff --git a/f${i} b/f${i}\n--- a/f${i}\n+++ b/f${i}\n@@ -1 +1 @@\n-x\n+diff --git a/no b/no\n diff --git a/no b/no\n`).join("");
  let text = "";
  const changed = createChanged(async () => ({ text }));
  const at = { machine: "m", session: "s" };
  const read = (turn: number, n: number) => ((text = heads(n)), changed.read(at, turn));
  expect([changed.of(at, 1), changed.of(null, 1), changed.of(at, null)]).toEqual([0, 0, 0]);
  expect((await read(2, 3)).text).toBe(heads(3));
  expect([changed.of(at, 2), changed.of(at, 1), changed.of(at, 3), changed.of({ machine: "m", session: "t" }, 2)]).toEqual([3, 0, 0, 0]);
  await read(1, 7);
  expect(changed.of(at, 2)).toBe(3);
  await read(2, 4);
  expect(changed.of(at, 2)).toBe(4);
  await read(3, 0);
  expect([changed.of(at, 2), changed.of(at, 3)]).toEqual([0, 0]);
});
