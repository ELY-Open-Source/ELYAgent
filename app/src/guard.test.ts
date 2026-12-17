import { expect, test } from "nsh/test";
import { checkIsolated } from "./.e2e/guard";

const CORE = [
  '{"port":7700,"token":"t"}',
  '{"port":7700,"token":"u"}',
  '{"port":7701,"token":"t"}',
  '{"port":"7700","token":"t"}',
  '{"port":7700,"token":""}',
  '{"port":7700}',
  '{"token":"t"}',
  '{"port":7700,"token":"t","version":"0.1.2"}',
  "null",
  "[]",
  "{",
];
const MARKER = [...CORE, '{"port":7700,"token":"t","exe":"x"}', '{"port":7700.0,"token":"t"}', ""];

/** The rule the guard keeps: both files are JSON objects, core.json has a number port and a non-empty token, and e2e.json repeats both. */
function proceeds(marker: string, core: string): boolean {
  const read = (s: string): Record<string, unknown> | undefined => {
    try {
      const v: unknown = JSON.parse(s);
      return v !== null && typeof v === "object" ? (v as Record<string, unknown>) : undefined;
    } catch {
      return undefined;
    }
  };
  const [m, c] = [read(marker), read(core)];
  return !!m && !!c && typeof c.port === "number" && typeof c.token === "string" && c.token !== "" && m.port === c.port && m.token === c.token;
}

test("i72: an E2E run proceeds only when e2e.json names the port and token of core.json", () => {
  let passed = 0;
  for (const marker of MARKER) {
    for (const core of CORE) {
      let ok = true;
      try {
        checkIsolated("home", marker, core);
      } catch {
        ok = false;
      }
      expect({ marker, core, ok }).toEqual({ marker, core, ok: proceeds(marker, core) });
      passed += ok ? 1 : 0;
    }
  }
  expect(passed).toBe(10);
});
