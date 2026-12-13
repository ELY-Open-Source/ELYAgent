import { readFile } from "fs/promises";
import { homedir } from "os";

type CoreInfo = { port?: unknown; token?: unknown };

/** Fails fast unless `~/.config/ely/e2e.json` exists and matches `core.json`, preventing standalone runs from mutating a daily Core. */
export async function assertIsolatedCore(): Promise<void> {
  const dir = `${homedir()}/.config/ely`;
  let marker: CoreInfo;
  try {
    marker = JSON.parse(await readFile(`${dir}/e2e.json`, "utf8")) as CoreInfo;
  } catch (e) {
    throw new Error(`Refusing to run E2E against non-isolated Core (missing ${dir}/e2e.json; run via cargo test): ${e}`);
  }
  const core = JSON.parse(await readFile(`${dir}/core.json`, "utf8")) as CoreInfo;
  if (
    typeof core.port !== "number" ||
    typeof core.token !== "string" ||
    core.token.length === 0 ||
    marker.port !== core.port ||
    marker.token !== core.token
  ) {
    throw new Error(`Refusing to run E2E: ${dir}/e2e.json does not match ${dir}/core.json`);
  }
}
