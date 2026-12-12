import type { ThemeInfo } from "ely/ui";
import { expect, test } from "nsh/test";
import { normalizeLanguage, OMARCHY_THEME, PrefsStore, themeLabel, type AppLanguage, type PrefsStorage, type PrefsThemes } from "./prefs";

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
  expect(themeLabel(SAMPLE_THEMES[0], "en")).toBe("ORTHOGRAPHIC");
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
  expect(locales).toEqual(["zh-CN"]);
  expect(api.active()).toBe("cobalt");

  await store.setTheme(OMARCHY_THEME);
  expect(store.theme()).toBe("cobalt");

  await store.setTheme("amber");
  expect(store.theme()).toBe("amber");
  expect(mem.data.get("settings.theme")).toBe("amber");

  await store.setLanguage("en");
  expect(store.language()).toBe("en");
  expect(mem.data.get("settings.language")).toBe("en");
  expect(locales).toEqual(["zh-CN", "en"]);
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
  expect(locales).toEqual(["en"]);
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
  expect(locales).toEqual(["zh-CN"]);
  expect(store2.storageError()).toBe("settings.save.failed");

  // Next successful save clears storageError.
  saveFail.setFailSet(false);
  await store2.setLanguage("en");
  expect(store2.storageError()).toBe(null);
  expect(saveFail.data.get("settings.language")).toBe("en");
});
