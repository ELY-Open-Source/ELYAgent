import { expect, test } from "nsh/test";
import { PrefsStore } from "../settings/prefs";
import { createDock } from "./dock";

test("T224: the key that opens the panel, a press on a tab and its edge each write their own part, so what is stored of the others comes back though it was pressed before the read (every start and part)", async () => {
  for (const open of [false, true])
    for (const part of ["open", "mode", "width"] as const) {
      const stored = { open, mode: "files", width: 570 };
      const data = new Map([["settings.dock", JSON.stringify(stored)]]);
      let release!: () => void;
      const held = new Promise<void>((r) => (release = r));
      const prefs = new PrefsStore({
        storage: { getItem: async (k) => (await held, data.get(k) ?? null), setItem: async (k, v) => void data.set(k, v) },
        os: "windows", currentLocale: () => "en", setLocale: () => {},
        themes: { list: () => [{ id: "orthographic", name: "O", zh: "O" }], set: async () => {}, follow: () => false, hook: () => false },
      });
      const restoring = prefs.restore();
      let left = 0;
      const dock = createDock(prefs, { open: () => false, leave: () => void left++ });
      ({ open: () => dock.set(!prefs.dock().open), mode: () => dock.set(undefined, "followup"), width: () => void prefs.setDock({ width: 300 }) })[part]();
      release();
      await restoring;
      for (let i = 0; i < 8; i++) await Promise.resolve();
      // The panel is shut until the read, so its key opens it.
      const want = { ...stored, ...{ open: { open: true }, mode: { mode: "followup" }, width: { width: 300 } }[part] };
      expect([open, part, prefs.dock(), JSON.parse(data.get("settings.dock")!), left]).toEqual([open, part, want, want, 0]);
    }
});

test("T224: shutting the panel or leaving its Workers tab leaves the open Worker's thread, opening it or pressing Workers does not (every change)", () => {
  for (const worker of [false, true])
    for (const open of [undefined, false, true])
      for (const mode of [undefined, "workers", "files"] as const) {
        let left = 0;
        const wrote: object[] = [];
        createDock({ setDock: async (c) => void wrote.push(c) }, { open: () => worker, leave: () => void left++ }).set(open, mode);
        expect([worker, open, mode, left, wrote]).toEqual([worker, open, mode, Number(worker && (open === false || mode === "files")), [{ ...(open === undefined ? {} : { open }), ...(mode ? { mode } : {}) }]]);
      }
});
