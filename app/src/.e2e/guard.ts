import { readFile } from "fs/promises";
import { homedir } from "os";

type CoreInfo = { port?: unknown; token?: unknown };

/** Throws unless `marker`, the text of `dir`/e2e.json, names the port and token of `core`, the text of `dir`/core.json. */
export function checkIsolated(dir: string, marker: string, core: string): void {
  let saved: CoreInfo;
  try {
    saved = JSON.parse(marker) as CoreInfo;
  } catch (e) {
    throw new Error(`Refusing to run E2E against non-isolated Core (unreadable ${dir}/e2e.json; run via cargo test): ${e}`);
  }
  const live = JSON.parse(core) as CoreInfo;
  if (
    typeof live.port !== "number" ||
    typeof live.token !== "string" ||
    live.token.length === 0 ||
    saved.port !== live.port ||
    saved.token !== live.token
  ) {
    throw new Error(`Refusing to run E2E: ${dir}/e2e.json does not match ${dir}/core.json`);
  }
}

/** Fails fast unless `~/.config/ely/e2e.json` exists and matches `core.json`, preventing standalone runs from mutating a daily Core. */
export async function assertIsolatedCore(): Promise<void> {
  const dir = `${homedir()}/.config/ely`;
  let marker: string;
  try {
    marker = await readFile(`${dir}/e2e.json`, "utf8");
  } catch (e) {
    throw new Error(`Refusing to run E2E against non-isolated Core (missing ${dir}/e2e.json; run via cargo test): ${e}`);
  }
  checkIsolated(dir, marker, await readFile(`${dir}/core.json`, "utf8"));
}
