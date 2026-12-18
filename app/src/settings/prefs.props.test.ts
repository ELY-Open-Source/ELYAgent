import { expect, test } from "nsh/test";
import { forAll } from "../prop";
import { DEFAULT_OPACITY, PrefsStore, type AppLanguage, type PrefsStorage, type PrefsThemes, type WindowBackdrop } from "./prefs";

const THEMES = [{ id: "orthographic", name: "O", zh: "O" }, { id: "amber", name: "A", zh: "A" }, { id: "cobalt", name: "C", zh: "C" }];
const KEYS = { theme: "settings.theme", language: "settings.language", backdrop: "settings.backdrop", opacity: "settings.opacity" } as const;
type Field = keyof typeof KEYS;
const tick = () => new Promise((r) => setTimeout(r, 0));

test("I65 property: restore applies each saved value valid here unless the user changed it meanwhile, a failed read restores nothing, and the error shown is the save error while a key's latest save failed, else the load error until a save succeeds", async () => {
  await forAll(300, async (rng, log) => {
    const data = new Map<string, string>();
    const saved: Record<Field, string> = {
      theme: rng.pick(["amber", "cobalt", "nope", ""]),
      language: rng.pick(["zh-CN", "en-GB", "fr", ""]),
      backdrop: rng.pick(["sidebar", "hud", "none", ""]),
      opacity: rng.pick(["40", "150", "x", ""]),
    };
    for (const f of Object.keys(KEYS) as Field[]) if (saved[f]) data.set(KEYS[f], saved[f]);
    const readFails = rng.int(0, 4) === 0;
    const failing = new Set<string>();
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    const storage: PrefsStorage = {
      async getItem(key) {
        await held;
        if (readFails) throw new Error("read failed");
        return data.get(key) ?? null;
      },
      async setItem(key, value) {
        if (failing.has(key)) throw new Error(`write ${key} failed`);
        data.set(key, value);
      },
    };
    const themes: PrefsThemes = { list: () => THEMES, set: async () => {}, follow: () => false, hook: () => false };
    const store = new PrefsStore({ storage, themes, os: "windows", currentLocale: () => "en", setLocale: () => {} });

    const want = { theme: "orthographic", language: "en" as AppLanguage, backdrop: "window" as WindowBackdrop, opacity: DEFAULT_OPACITY };
    const touched = new Set<Field>();
    const unsaved = new Set<string>();
    let loadFailed = false;
    const error = () => (unsaved.size ? "settings.save.failed" : loadFailed ? "settings.load.failed" : null);
    const change = async (f: Field) => {
      const key = KEYS[f];
      if (rng.int(0, 3) === 0) failing.add(key);
      else failing.delete(key);
      if (f === "theme") await store.setTheme((want.theme = rng.pick(THEMES).id));
      if (f === "language") await store.setLanguage((want.language = rng.pick(["en", "zh-CN"] as const)));
      if (f === "backdrop") await store.setBackdrop((want.backdrop = rng.pick(["none", "window", "sidebar", "popover"] as const)));
      if (f === "opacity") await store.setOpacity((want.opacity = rng.int(0, 100)));
      touched.add(f);
      if (failing.has(key)) unsaved.add(key);
      else {
        unsaved.delete(key);
        loadFailed = false;
      }
      log.push(`set ${f}${failing.has(key) ? " (fails)" : ""}`);
    };

    const restoring = store.restore();
    for (let i = rng.int(0, 3); i > 0; i--) await change(rng.pick(Object.keys(KEYS) as Field[]));
    release();
    await restoring;
    for (let i = 0; i < 4; i++) await tick();
    log.push(`restored ${readFails ? "(read failed)" : JSON.stringify(saved)}`);
    if (readFails) loadFailed = true;
    else {
      if (!touched.has("theme") && THEMES.some((t) => t.id === saved.theme)) want.theme = saved.theme;
      const language: Record<string, AppLanguage> = { "zh-CN": "zh-CN", "en-GB": "en" };
      const backdrop: Record<string, WindowBackdrop> = { sidebar: "sidebar", none: "none" };
      const opacity: Record<string, number> = { "40": 40, "150": 100 };
      if (!touched.has("language")) want.language = language[saved.language] ?? want.language;
      if (!touched.has("backdrop")) want.backdrop = backdrop[saved.backdrop] ?? want.backdrop;
      if (!touched.has("opacity")) want.opacity = opacity[saved.opacity] ?? want.opacity;
    }
    const check = () => {
      expect({ theme: store.theme(), language: store.language(), backdrop: store.backdrop(), opacity: store.opacity() }).toEqual(want);
      expect(store.storageError()).toBe(error());
      expect(store.restored()).toBe(true);
    };
    check();
    for (let i = 0; i < 8; i++) {
      await change(rng.pick(Object.keys(KEYS) as Field[]));
      check();
    }
  });
}, 120_000);
