import type { ThemeInfo } from "ely/ui";
import { token } from "nsh";
import { expect, test } from "nsh/test";
import {
  allowedBackdrops,
  APP_THEME,
  DEFAULT_OPACITY,
  normalizeBackdrop,
  normalizeDock,
  normalizeLanguage,
  normalizeOpacity,
  normalizeSidebar,
  SIDEBAR,
  OMARCHY_THEME,
  PrefsStore,
  themeLabel,
  windowLook,
  withOpacity,
  type AppLanguage,
  type PrefsStorage,
  type PrefsThemes,
} from "./prefs";

const SAMPLE_THEMES: ThemeInfo[] = [
  { id: "orthographic", name: "ORTHOGRAPHIC", zh: "正交工业" },
  { id: "amber", name: "AMBER", zh: "琥珀" },
  { id: "cobalt", name: "COBALT", zh: "钴蓝" },
];

function memStorage(initial: Record<string, string> = {}, opts: { failGet?: boolean; failSet?: boolean } = {}) {
  const data = new Map<string, string>(Object.entries(initial));
  const pendingGets: Array<() => void> = [];
  let holdGets = false;
  let failGet = opts.failGet ?? false;
  let failSet = opts.failSet ?? false;
  const storage: PrefsStorage = {
    async getItem(key) {
      if (holdGets) await new Promise<void>((r) => pendingGets.push(r));
      if (failGet) throw new Error("storage read failed");
      return data.get(key) ?? null;
    },
    async setItem(key, value) {
      if (failSet) throw new Error("storage write failed");
      data.set(key, value);
    },
  };
  return {
    storage,
    data,
    setFailSet(v: boolean) {
      failSet = v;
    },
    hold() {
      holdGets = true;
    },
    release() {
      holdGets = false;
      while (pendingGets.length) pendingGets.shift()!();
    },
  };
}

function fakeThemes(opts: {
  omarchy: boolean;
  failSet?: Set<string>;
  failFollowOn?: boolean;
  failFollowOnAfter?: number;
  failFollowOff?: boolean;
  goneOnFollowOff?: boolean;
  failHook?: boolean;
}) {
  const calls: string[] = [];
  const pendingSets: Array<() => void> = [];
  const waiters: Array<() => void> = [];
  let holdSets = false;
  let active = "orthographic";
  let followOnCalls = 0;
  let watching = false;
  const themes: PrefsThemes = {
    list: () => SAMPLE_THEMES,
    async set(id) {
      calls.push(`set:${id}`);
      if (holdSets) {
        await new Promise<void>((r) => {
          pendingSets.push(r);
          while (waiters.length) waiters.shift()!();
        });
      }
      if (opts.failSet?.has(id)) throw new Error(`boom:${id}`);
      active = id;
    },
    follow(on) {
      calls.push(`follow:${on}`);
      if (!opts.omarchy) return false;
      if (!on) {
        if (opts.failFollowOff && calls.filter((c) => c === "follow:false").length > 1) {
          throw new Error("unfollow failed");
        }
        // Match ely-base/src/follow.rs: follow(false) stops the watch, then answers false when the state directory is gone.
        if (opts.goneOnFollowOff && calls.filter((c) => c === "follow:false").length > 1) {
          watching = false;
          return false;
        }
        watching = false;
        return true;
      }
      // Match ely-base/src/follow.rs: follow(true) stops any existing watch before starting the new one.
      watching = false;
      followOnCalls += 1;
      if (opts.failFollowOn || (opts.failFollowOnAfter !== undefined && followOnCalls > opts.failFollowOnAfter)) {
        throw new Error("inotify failed");
      }
      watching = true;
      active = OMARCHY_THEME;
      return true;
    },
    hook(on) {
      calls.push(`hook:${on}`);
      if (!opts.omarchy) return false;
      if (opts.failHook) throw new Error("hook io error");
      return true;
    },
  };
  return {
    themes,
    calls,
    active: () => active,
    watching: () => watching,
    holdSets() {
      holdSets = true;
    },
    async waitForPendingSet() {
      if (!pendingSets.length) await new Promise<void>((r) => waiters.push(r));
    },
    async releaseNextSet() {
      if (!pendingSets.length) await new Promise<void>((r) => waiters.push(r));
      pendingSets.shift()!();
    },
  };
}

test("normalizeLanguage and themeLabel map supported locales cleanly", () => {
  expect(normalizeLanguage("zh-CN")).toBe("zh-CN");
  expect(normalizeLanguage("zh-Hans")).toBe("zh-CN");
  expect(normalizeLanguage("en-US")).toBe("en");
  expect(normalizeLanguage("EN")).toBe("en");
  expect(normalizeLanguage("fr")).toBe(null);
  expect(normalizeLanguage(null)).toBe(null);

  expect(themeLabel(SAMPLE_THEMES[0], "zh-CN")).toBe("正交工业");
  expect(themeLabel(SAMPLE_THEMES[0], "en")).toBe("Orthographic");
});

test("non-Omarchy store restores saved theme and language, switches palettes, and ignores Omarchy controls", async () => {
  const mem = memStorage({ "settings.theme": "cobalt", "settings.language": "zh-CN" });
  const api = fakeThemes({ omarchy: false });
  const locales: AppLanguage[] = [];
  const store = new PrefsStore({
    storage: mem.storage,
    themes: api.themes,
    currentLocale: () => "en",
    setLocale: (tag) => locales.push(tag),
  });

  expect(store.omarchy).toBe(false);
  expect(store.theme()).toBe("orthographic");
  expect(store.language()).toBe("en");

  await store.restore();
  expect(store.theme()).toBe("cobalt");
  expect(store.language()).toBe("zh-CN");
  expect(locales).toEqual(["en", "zh-CN"]);
  expect(api.active()).toBe("cobalt");

  await store.setTheme(OMARCHY_THEME);
  expect(store.theme()).toBe("cobalt");

  await store.setTheme("amber");
  expect(store.theme()).toBe("amber");
  expect(mem.data.get("settings.theme")).toBe("amber");

  await store.setLanguage("en");
  expect(store.language()).toBe("en");
  expect(mem.data.get("settings.language")).toBe("en");
  expect(locales).toEqual(["en", "zh-CN", "en"]);
});

test("Omarchy store defaults to following system theme, rolls back failed switches, and persists hook state", async () => {
  const mem = memStorage({ "settings.omarchy.hook": "on" });
  const api = fakeThemes({ omarchy: true, failSet: new Set(["cobalt"]) });
  const store = new PrefsStore({
    storage: mem.storage,
    themes: api.themes,
    currentLocale: () => "en",
    setLocale: () => {},
  });

  expect(store.omarchy).toBe(true);
  await store.restore();
  expect(store.theme()).toBe(OMARCHY_THEME);
  expect(store.hooked()).toBe(true);
  expect(api.active()).toBe(OMARCHY_THEME);

  // Failed switch from Omarchy rolls back to following Omarchy and reports error.
  await store.setTheme("cobalt");
  expect(store.theme()).toBe(OMARCHY_THEME);
  expect(store.themeError()).toBe("settings.appearance.failed");
  expect(api.active()).toBe(OMARCHY_THEME);

  // Successful switch clears error, stops Omarchy follow, and persists palette.
  await store.setTheme("amber");
  expect(store.theme()).toBe("amber");
  expect(store.themeError()).toBe(null);
  expect(mem.data.get("settings.theme")).toBe("amber");

  await store.setHook(false);
  expect(store.hooked()).toBe(false);
  expect(mem.data.get("settings.omarchy.hook")).toBe("off");
});

test("user choices beat in-flight restore and rapid theme switches serialize without out-of-order native state", async () => {
  const mem = memStorage({ "settings.theme": "cobalt", "settings.language": "zh-CN" });
  mem.hold();
  const api = fakeThemes({ omarchy: false });
  const locales: AppLanguage[] = [];
  const store = new PrefsStore({
    storage: mem.storage,
    themes: api.themes,
    currentLocale: () => "en",
    setLocale: (tag) => locales.push(tag),
  });

  const restoring = store.restore();
  await store.setLanguage("en");
  api.holdSets();
  const first = store.setTheme("cobalt");
  await api.waitForPendingSet();
  const second = store.setTheme("amber");
  mem.release();
  await restoring;

  // Release the held first switch; second switch then runs and wins.
  await api.releaseNextSet();
  await api.releaseNextSet();
  await Promise.all([first, second]);

  expect(store.theme()).toBe("amber");
  expect(api.active()).toBe("amber");
  expect(store.language()).toBe("en");
  expect(locales).toEqual(["en", "en"]);
});

test("committed in-flight theme switch stays synced with UI and storage if a queued follow-up switch fails", async () => {
  const mem = memStorage();
  const api = fakeThemes({ omarchy: false, failSet: new Set(["cobalt"]) });
  const store = new PrefsStore({
    storage: mem.storage,
    themes: api.themes,
    currentLocale: () => "en",
    setLocale: () => {},
  });

  api.holdSets();
  const first = store.setTheme("amber");
  await api.waitForPendingSet();
  const second = store.setTheme("cobalt");
  await api.releaseNextSet();
  await api.releaseNextSet();
  await Promise.all([first, second]);

  expect(api.active()).toBe("amber");
  expect(store.theme()).toBe("amber");
  expect(mem.data.get("settings.theme")).toBe("amber");
  expect(store.themeError()).toBe("settings.appearance.failed");
});

test("Omarchy follow/hook exceptions surface themeError without throwing or corrupting hook state", async () => {
  const mem = memStorage();
  const api = fakeThemes({ omarchy: true, failFollowOn: true, failHook: true });
  const store = new PrefsStore({
    storage: mem.storage,
    themes: api.themes,
    currentLocale: () => "en",
    setLocale: () => {},
  });

  await store.setTheme(OMARCHY_THEME);
  expect(store.theme()).toBe("orthographic");
  expect(store.themeError()).toBe("settings.appearance.failed");

  await store.setHook(true);
  expect(store.hooked()).toBe(false);
  expect(store.themeError()).toBe("settings.appearance.failed");
  expect(mem.data.has("settings.omarchy.hook")).toBe(false);
});

test("re-selecting active Omarchy is a no-op, and failed Omarchy rollback or unfollow keeps highlight honest", async () => {
  const mem = memStorage();
  const api = fakeThemes({ omarchy: true, failSet: new Set(["cobalt"]), failFollowOnAfter: 1 });
  const store = new PrefsStore({
    storage: mem.storage,
    themes: api.themes,
    currentLocale: () => "en",
    setLocale: () => {},
  });

  await store.restore();
  expect(store.theme()).toBe(OMARCHY_THEME);
  expect(api.watching()).toBe(true);
  const followTrueBefore = api.calls.filter((c) => c === "follow:true").length;

  // Clicking already-active Omarchy does not restart the live inotify watch.
  await store.setTheme(OMARCHY_THEME);
  expect(api.calls.filter((c) => c === "follow:true").length).toBe(followTrueBefore);
  expect(api.watching()).toBe(true);
  expect(store.theme()).toBe(OMARCHY_THEME);

  // Switching away to failing Cobalt stops the watch and fails rollback follow(true): highlight clears to "".
  await store.setTheme("cobalt");
  expect(api.watching()).toBe(false);
  expect(store.theme()).toBe("");
  expect(store.themeError()).toBe("settings.appearance.failed");

  // If unfollow fails when leaving Omarchy, built-in set() is not called and Omarchy stays active with error.
  const api2 = fakeThemes({ omarchy: true, failFollowOff: true });
  const store2 = new PrefsStore({
    storage: memStorage().storage,
    themes: api2.themes,
    currentLocale: () => "en",
    setLocale: () => {},
  });
  await store2.restore();
  await store2.setTheme("amber");
  expect(api2.calls).not.toContain("set:amber");
  expect(store2.theme()).toBe(OMARCHY_THEME);
  expect(store2.themeError()).toBe("settings.appearance.failed");

  // follow(false) answering false has still stopped the watch, so the palette applies and Omarchy no longer shows (T33 (2)).
  const api3 = fakeThemes({ omarchy: true, goneOnFollowOff: true });
  const store3 = new PrefsStore({ storage: memStorage().storage, themes: api3.themes, currentLocale: () => "en", setLocale: () => {} });
  await store3.restore();
  expect(api3.watching()).toBe(true);
  await store3.setTheme("amber");
  expect(api3.watching()).toBe(false);
  expect(api3.calls).toContain("set:amber");
  expect(store3.theme()).toBe("amber");
  expect(store3.themeError()).toBe(null);
});

test("storage load and save failures surface storageError without rolling back applied preferences", async () => {
  const loadFail = memStorage({}, { failGet: true });
  const api = fakeThemes({ omarchy: false });
  const store = new PrefsStore({
    storage: loadFail.storage,
    themes: api.themes,
    currentLocale: () => "en",
    setLocale: () => {},
  });
  await store.restore();
  expect(store.storageError()).toBe("settings.load.failed");

  // Save failure keeps applied theme and language active and reports settings.save.failed.
  const saveFail = memStorage({}, { failSet: true });
  const locales: AppLanguage[] = [];
  const store2 = new PrefsStore({
    storage: saveFail.storage,
    themes: fakeThemes({ omarchy: false }).themes,
    currentLocale: () => "en",
    setLocale: (tag) => locales.push(tag),
  });
  await store2.setTheme("amber");
  expect(store2.theme()).toBe("amber");
  expect(store2.storageError()).toBe("settings.save.failed");

  await store2.setLanguage("zh-CN");
  expect(store2.language()).toBe("zh-CN");
  expect(locales).toEqual(["en", "zh-CN"]);
  expect(store2.storageError()).toBe("settings.save.failed");

  // The error stays until every failed key saves: language alone leaves the theme unsaved.
  saveFail.setFailSet(false);
  await store2.setLanguage("en");
  expect(store2.storageError()).toBe("settings.save.failed");
  expect(saveFail.data.get("settings.language")).toBe("en");
  await store2.setTheme("amber");
  expect(store2.storageError()).toBe(null);
  expect(saveFail.data.get("settings.theme")).toBe("amber");
});

test("backdrop and opacity helpers validate per-OS materials, clamp opacity, and map native window attributes", () => {
  expect(allowedBackdrops("windows")).toEqual(["none", "window", "sidebar", "popover"]);
  expect(allowedBackdrops("macos")).toEqual(["none", "window", "sidebar", "hud"]);
  expect(allowedBackdrops("linux")).toEqual(["none", "window"]);
  expect(allowedBackdrops("ios")).toEqual(["none"]);

  expect(normalizeBackdrop("popover", "windows")).toBe("popover");
  expect(normalizeBackdrop("hud", "windows")).toBe(null);
  expect(normalizeBackdrop("hud", "macos")).toBe("hud");
  expect(normalizeBackdrop("popover", "macos")).toBe(null);
  expect(normalizeBackdrop("window", "linux")).toBe("window");
  expect(normalizeBackdrop("popover", "linux")).toBe(null);
  expect(normalizeBackdrop("window", "ios")).toBe(null);

  expect(normalizeOpacity("75")).toBe(75);
  expect(normalizeOpacity(-10)).toBe(0);
  expect(normalizeOpacity(140)).toBe(100);
  expect(normalizeOpacity("bad")).toBe(null);

  expect(withOpacity("#111111", 100)).toBe("#111111");
  expect(withOpacity("#111111ff", 50)).toBe("#11111180");
  expect(withOpacity("#EAE9E4", 0)).toBe("#EAE9E400");

  expect(windowLook("windows", "popover")).toEqual({ backdrop: "popover", transparent: false });
  expect(windowLook("windows", "window")).toEqual({ backdrop: "window", transparent: false });
  expect(windowLook("macos", "hud")).toEqual({ backdrop: "hud", transparent: false });
  expect(windowLook("linux", "window")).toEqual({ backdrop: "window", transparent: true });
  expect(windowLook("linux", "none")).toEqual({ backdrop: "none", transparent: false });
  expect(windowLook("ios", "window")).toEqual({ backdrop: "none", transparent: false });
});

test("PrefsStore restores, previews, persists, and guards desktop backdrop and opacity across platforms", async () => {
  const mem = memStorage({ "settings.backdrop": "popover", "settings.opacity": "55" });
  const win = new PrefsStore({
    storage: mem.storage,
    themes: fakeThemes({ omarchy: false }).themes,
    currentLocale: () => "en",
    setLocale: () => {},
    os: "windows",
  });
  expect(win.backdrop()).toBe("window");
  expect(win.opacity()).toBe(DEFAULT_OPACITY);
  expect(win.restored()).toBe(false);

  await win.restore();
  expect(win.restored()).toBe(true);
  expect(win.backdrop()).toBe("popover");
  expect(win.opacity()).toBe(55);

  // previewOpacity updates live without touching storage; setOpacity commits to storage.
  win.previewOpacity(42);
  expect(win.opacity()).toBe(42);
  expect(mem.data.get("settings.opacity")).toBe("55");

  await win.setOpacity(42);
  expect(mem.data.get("settings.opacity")).toBe("42");

  // Unsupported material for Windows is ignored; valid material persists.
  await win.setBackdrop("hud");
  expect(win.backdrop()).toBe("popover");
  await win.setBackdrop("sidebar");
  expect(win.backdrop()).toBe("sidebar");
  expect(mem.data.get("settings.backdrop")).toBe("sidebar");

  // User backdrop/opacity changes made while restore is in flight are not overwritten.
  const slow = memStorage({ "settings.backdrop": "none", "settings.opacity": "90" });
  slow.hold();
  const mac = new PrefsStore({
    storage: slow.storage,
    themes: fakeThemes({ omarchy: false }).themes,
    currentLocale: () => "en",
    setLocale: () => {},
    os: "macos",
  });
  const restoring = mac.restore();
  await mac.setBackdrop("hud");
  await mac.setOpacity(64);
  slow.release();
  await restoring;
  expect(mac.backdrop()).toBe("hud");
  expect(mac.opacity()).toBe(64);
});

test("T135a width: the sidebar width restores, persists within 220 to 420, ignores junk, and a width set while restoring wins", async () => {
  expect([normalizeSidebar("300"), normalizeSidebar(100), normalizeSidebar(999), normalizeSidebar("x"), normalizeSidebar(null), normalizeSidebar("  "), normalizeSidebar("\n")]).toEqual([300, 220, 420, null, null, null, null]);
  const mem = memStorage({ "settings.sidebar": "333" });
  const store = new PrefsStore({ storage: mem.storage, themes: fakeThemes({ omarchy: false }).themes, currentLocale: () => "en", setLocale: () => {}, os: "windows" });
  expect(store.sidebar()).toBe(SIDEBAR.initial);
  await store.restore();
  expect(store.sidebar()).toBe(333);
  await store.setSidebar(500);
  expect([store.sidebar(), mem.data.get("settings.sidebar")]).toEqual([420, "420"]);

  let answer!: () => void;
  const gate = new Promise<void>((done) => (answer = done));
  const late: PrefsStorage = {
    getItem: async (key) => {
      const old = key === "settings.sidebar" ? "250" : null;
      await gate;
      return old;
    },
    setItem: async () => {},
  };
  const held = new PrefsStore({ storage: late, themes: fakeThemes({ omarchy: false }).themes, currentLocale: () => "en", setLocale: () => {}, os: "windows" });
  const restoring = held.restore();
  await held.setSidebar(360);
  answer();
  await restoring;
  expect(held.sidebar()).toBe(360);

  const broken = memStorage({}, { failSet: true });
  const failing = new PrefsStore({ storage: broken.storage, themes: fakeThemes({ omarchy: false }).themes, currentLocale: () => "en", setLocale: () => {}, os: "windows" });
  await failing.setSidebar(300);
  expect([failing.sidebar(), failing.storageError()]).toEqual([300, "settings.save.failed"]);
});

test("A94: choosing the built-in theme after another restores the app's own palette, not the library's copy", async () => {
  const mem = memStorage();
  const store = new PrefsStore({ storage: mem.storage, currentLocale: () => "en", setLocale: () => {} });
  const own = token("accent");
  const other = store.themes.find((item) => item.id !== APP_THEME)!.id;
  await store.setTheme(other);
  await new Promise((next) => setTimeout(next, 50));
  expect(token("accent")).not.toBe(own);
  await store.setTheme(APP_THEME);
  await new Promise((next) => setTimeout(next, 50));
  expect(store.theme()).toBe(APP_THEME);
  expect(token("accent")).toBe(own);
  expect(token("accent-foreground").toLowerCase().startsWith("#ffffff")).toBe(true);
});

test("T224: the docked panel comes back open, on its tab and as wide as it was left; what is changed while restoring stays and the rest is what was stored, on screen and in storage, and junk is ignored", async () => {
  const shut = { open: false, mode: "changes", width: 420 };
  const made = (storage: PrefsStorage) => new PrefsStore({ storage, themes: fakeThemes({ omarchy: false }).themes, currentLocale: () => "en", setLocale: () => {}, os: "windows" });
  const mem = memStorage();
  const first = made(mem.storage);
  await first.restore();
  expect(first.dock()).toEqual(shut);
  await first.setDock({ open: true, mode: "files" });
  await first.setDock({ width: 512 });
  const again = made(mem.storage);
  await again.restore();
  expect(again.dock()).toEqual({ open: true, mode: "files", width: 512 });

  const stored = { open: true, mode: "files", width: 512 };
  const changes = { open: false, mode: "followup", width: 300 } as const;
  for (const fields of [["open"], ["mode"], ["width"], ["open", "mode"], ["open", "width"], ["mode", "width"], ["open", "mode", "width"]] as const) {
    const mem = memStorage({ "settings.dock": JSON.stringify(stored) });
    mem.hold();
    const late = made(mem.storage);
    const restoring = late.restore();
    const want: Record<string, unknown> = { ...stored };
    for (const f of fields) {
      void late.setDock({ [f]: changes[f] });
      want[f] = changes[f];
    }
    mem.release();
    await restoring;
    expect([fields, late.dock(), JSON.parse(mem.data.get("settings.dock")!)]).toEqual([fields, want, want]);
  }

  for (const junk of [null, "", "{", "3", "null", "[]", '{"open":1,"mode":"files","width":300}', '{"open":true,"mode":"nope","width":300}', '{"open":true,"mode":"files","width":"x"}', '{"open":true,"mode":"files"}'])
    expect([junk, normalizeDock(junk)]).toEqual([junk, null]);
  expect(normalizeDock('{"open":true,"mode":"files","width":10.4}')).toEqual({ open: true, mode: "files", width: 240 });
});

test("T223: how the sidebar groups its sessions comes back after a restart; a choice made while restoring stays and junk is ignored", async () => {
  const start = async (stored: string | null, early?: "folders" | "time") => {
    const saved = new Map(stored === null ? [] : [["settings.tree", stored]]);
    const store = new PrefsStore({ storage: { getItem: async (k) => saved.get(k) ?? null, setItem: async (k, v) => void saved.set(k, v) }, os: "windows", currentLocale: () => "en", setLocale: () => {}, themes: { list: () => [{ id: "orthographic", name: "O", zh: "O" }], set: async () => {}, follow: () => false, hook: () => false } });
    const restoring = store.restore();
    if (early) await store.setTree(early);
    await restoring;
    return { store, saved };
  };
  expect((await start(null)).store.tree()).toBe("folders");
  expect((await start("junk")).store.tree()).toBe("folders");
  expect((await start("time")).store.tree()).toBe("time");
  expect((await start("time", "folders")).store.tree()).toBe("folders");
  const { store, saved } = await start(null);
  await store.setTree("time");
  expect((await start(saved.get("settings.tree")!)).store.tree()).toBe("time");
});
