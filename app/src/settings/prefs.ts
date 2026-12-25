import { AppThemes } from "ely/app";
import { Themes, type ThemeInfo } from "ely/ui";
import { effect, locale, platform, setTheme, signal, Storage, token, untracked, type StorageModule } from "nsh";
import type { Backdrop } from "nsh/desktop";
import { setLocale } from "nsh/i18n";
import { TREE_VIEWS, type TreeView } from "../tree/model";
import { CHAT_WIDTHS, chatWidth, type ChatWidth } from "../ui/chatWidth";
import { DOCK, PANEL_MODES, type Dock } from "../panel/model";

export type AppLanguage = "zh-CN" | "en";
export type WindowBackdrop = Backdrop;
type ThemeErrorKey = "settings.appearance.failed";
type StorageErrorKey = "settings.save.failed" | "settings.load.failed";

export const OMARCHY_THEME = "omarchy";
/** The theme `nsh.json` builds in (`themes/orthographic.json`, A94); choosing it restores that, not the library's copy. */
export const APP_THEME = "orthographic";
export const MIN_OPACITY = 0;
export const MAX_OPACITY = 100;
export const DEFAULT_OPACITY = 68;

const KEY_THEME = "settings.theme";
const KEY_HOOK = "settings.omarchy.hook";
const KEY_LANGUAGE = "settings.language";
const KEY_BACKDROP = "settings.backdrop";
const KEY_OPACITY = "settings.opacity";
const KEY_SIDEBAR = "settings.sidebar";
const KEY_SIDEBAR_SHOWN = "settings.sidebar.shown";
const KEY_WIDTH = "settings.width";
const KEY_TREE = "settings.tree";
const KEY_DOCK = "settings.dock";
/** The desktop sidebar's width: its default, range and arrow-key step. */
export const SIDEBAR = { initial: 280, min: 220, max: 420, step: 20 } as const;

export type PrefsStorage = Pick<StorageModule, "getItem" | "setItem">;

export type PrefsThemes = {
  list(): ThemeInfo[];
  set(id: string): Promise<void>;
  follow(on: boolean): boolean;
  hook(on: boolean): boolean;
};

export type PrefsDeps = {
  storage?: PrefsStorage;
  themes?: PrefsThemes;
  setLocale?: (tag: AppLanguage) => void;
  currentLocale?: () => string;
  os?: string;
};

export function allowedBackdrops(os: string): readonly WindowBackdrop[] {
  switch (os) {
    case "windows":
      return ["none", "window", "sidebar", "popover"];
    case "macos":
      return ["none", "window", "sidebar", "hud"];
    case "linux":
      return ["none", "window"];
    default:
      return ["none"];
  }
}

function defaultBackdropFor(os: string): WindowBackdrop {
  return os === "windows" || os === "macos" || os === "linux" ? "window" : "none";
}

export function normalizeBackdrop(raw: string | null | undefined, os: string): WindowBackdrop | null {
  if (!raw) return null;
  const val = raw.trim().toLowerCase() as WindowBackdrop;
  return allowedBackdrops(os).includes(val) ? val : null;
}

export function normalizeOpacity(raw: string | number | null | undefined): number | null {
  if (raw === null || raw === undefined || raw === "") return null;
  const n = typeof raw === "number" ? raw : Number(raw);
  if (!Number.isFinite(n)) return null;
  return Math.max(MIN_OPACITY, Math.min(MAX_OPACITY, Math.round(n)));
}

export function normalizeSidebar(raw: string | number | null | undefined): number | null {
  if (raw === null || raw === undefined || (typeof raw === "string" && raw.trim() === "")) return null;
  const n = typeof raw === "number" ? raw : Number(raw);
  if (!Number.isFinite(n)) return null;
  return Math.max(SIDEBAR.min, Math.min(SIDEBAR.max, Math.round(n)));
}

/** A stored docked panel; null when it is not one, its width kept from the narrowest up as a window may be any size. */
export function normalizeDock(raw: string | null | undefined): Dock | null {
  let was: Partial<Dock> | null;
  try {
    was = JSON.parse(raw ?? "null");
  } catch (e) {
    console.warn(`prefs: the stored panel is unreadable: ${e}`);
    return null;
  }
  if (typeof was?.open !== "boolean" || !PANEL_MODES.includes(was.mode!) || !Number.isFinite(was.width)) return null;
  return { open: was.open, mode: was.mode!, width: Math.max(DOCK.min, Math.round(was.width!)) };
}

/** Applies a 0..100 opacity percentage to a #rrggbb or #rrggbbaa hex color string. */
export function withOpacity(color: string, percent: number): string {
  const clamped = Math.max(0, Math.min(100, Math.round(percent)));
  if (clamped >= 100 || !color.startsWith("#") || color.length < 7) return color;
  const alpha = Math.round((clamped / 100) * 255)
    .toString(16)
    .padStart(2, "0");
  return `${color.slice(0, 7)}${alpha}`;
}

/** Maps a persisted backdrop preference to native NSH window attributes for Windows, macOS, and Linux. */
export function windowLook(os: string, backdrop: WindowBackdrop): { backdrop: WindowBackdrop; transparent: boolean } {
  if (os === "linux") return { backdrop, transparent: backdrop !== "none" };
  return { backdrop: os === "windows" || os === "macos" ? backdrop : "none", transparent: false };
}

export function normalizeLanguage(raw: string | null | undefined): AppLanguage | null {
  if (!raw) return null;
  const lower = raw.trim().toLowerCase();
  if (lower.startsWith("zh")) return "zh-CN";
  if (lower === "en" || lower.startsWith("en-")) return "en";
  return null;
}

/** A theme's name; the library writes the English one in capitals. */
export function themeLabel(info: ThemeInfo, lang: AppLanguage): string {
  return lang === "zh-CN" ? info.zh : info.name.slice(0, 1) + info.name.slice(1).toLowerCase();
}

/** Manages persisted appearance (ELY-NSH palette, Omarchy follow/hook, desktop backdrop/opacity) and live language switching. */
export class PrefsStore {
  readonly themes: readonly ThemeInfo[];
  readonly omarchy: boolean;
  readonly os: string;
  readonly theme: () => string;
  readonly hooked: () => boolean;
  readonly language: () => AppLanguage;
  readonly backdrop: () => WindowBackdrop;
  readonly opacity: () => number;
  readonly sidebar: () => number;
  readonly sidebarShown: () => boolean;
  readonly tree: () => TreeView;
  readonly dock: () => Dock;
  readonly restored: () => boolean;
  readonly themeError: () => ThemeErrorKey | null;
  readonly storageError: () => StorageErrorKey | null;

  private readonly storage: PrefsStorage;
  private readonly themeApi: PrefsThemes;
  private readonly applyLocale: (tag: AppLanguage) => void;
  private readonly _theme;
  private readonly _hooked;
  private readonly _language;
  private readonly _backdrop;
  private readonly _opacity;
  private readonly _sidebar;
  private readonly _sidebarShown;
  private readonly _tree;
  private readonly _dock;
  private readonly _restored;
  private readonly _themeError;
  private readonly _storageError;
  private themeRev = 0;
  private hookRev = 0;
  private langRev = 0;
  private backdropRev = 0;
  private opacityRev = 0;
  private sidebarRev = 0;
  private sidebarShownRev = 0;
  /** What was changed of the panel before the stored one was read. */
  private dockEarly: Partial<Dock> | null = {};
  private widthRev = 0;
  private treeRev = 0;
  private themeTail: Promise<void> = Promise.resolve();
  private readonly unsaved = new Set<string>();
  private loadFailed = false;

  constructor(deps: PrefsDeps = {}) {
    this.storage = deps.storage ?? Storage;
    this.themeApi = deps.themes ?? {
      list: () => Themes.list(),
      set: async (id) => (id === APP_THEME ? setTheme(null) : Themes.set(id)),
      follow: (on) => Themes.follow(on),
      hook: (on) => Themes.hook(on),
    };
    this.applyLocale = deps.setLocale ?? ((tag) => setLocale(tag));
    this.os = deps.os ?? platform.os;
    this.themes = this.themeApi.list();
    let isOmarchy = false;
    try {
      isOmarchy = this.themeApi.follow(false);
    } catch (e) {
      console.error(`prefs: omarchy probe failed: ${e}`);
    }
    this.omarchy = isOmarchy;

    const initialTheme = this.themes[0]?.id ?? "orthographic";
    const initialLang = normalizeLanguage((deps.currentLocale ?? locale)()) ?? "en";
    // The translations know zh-CN only, while Apple systems report zh-Hans-*.
    this.applyLocale(initialLang);

    this._theme = signal(initialTheme);
    this._hooked = signal(false);
    this._language = signal<AppLanguage>(initialLang);
    this._backdrop = signal<WindowBackdrop>(defaultBackdropFor(this.os));
    this._opacity = signal<number>(DEFAULT_OPACITY);
    this._sidebar = signal<number>(SIDEBAR.initial);
    this._sidebarShown = signal(true);
    this._tree = signal<TreeView>("folders");
    this._dock = signal<Dock>({ open: false, mode: "changes", width: DOCK.initial });
    this._restored = signal(false);
    this._themeError = signal<ThemeErrorKey | null>(null);
    this._storageError = signal<StorageErrorKey | null>(null);

    this.theme = this._theme;
    this.hooked = this._hooked;
    this.language = this._language;
    this.backdrop = this._backdrop;
    this.opacity = this._opacity;
    this.sidebar = this._sidebar;
    this.sidebarShown = this._sidebarShown;
    this.tree = this._tree;
    this.dock = this._dock;
    this.restored = this._restored;
    this.themeError = this._themeError;
    this.storageError = this._storageError;
  }

  /** Restores saved theme, Omarchy hook, backdrop, opacity, sidebar width, whether it shows and how it groups, docked panel, conversation width and language; skips any field the user already changed while loading. */
  async restore(): Promise<void> {
    let savedTheme: string | null = null;
    let savedHook: string | null = null;
    let savedLang: string | null = null;
    let savedBackdrop: string | null = null;
    let savedOpacity: string | null = null;
    let savedSidebar: string | null = null;
    let savedDock: string | null = null;
    let savedShown: string | null = null;
    let savedWidth: string | null = null;
    let savedTree: string | null = null;
    try {
      [savedTheme, savedHook, savedLang, savedBackdrop, savedOpacity, savedSidebar, savedDock, savedShown, savedWidth, savedTree] = await Promise.all([
        this.storage.getItem(KEY_THEME),
        this.storage.getItem(KEY_HOOK),
        this.storage.getItem(KEY_LANGUAGE),
        this.storage.getItem(KEY_BACKDROP),
        this.storage.getItem(KEY_OPACITY),
        this.storage.getItem(KEY_SIDEBAR),
        this.storage.getItem(KEY_DOCK),
        this.storage.getItem(KEY_SIDEBAR_SHOWN),
        this.storage.getItem(KEY_WIDTH),
        this.storage.getItem(KEY_TREE),
      ]);
    } catch (e) {
      console.error(`prefs: restore failed: ${e}`);
      this.loadFailed = true;
      this.showStorageError();
      this._restored.set(true);
      void this.mergeDock(null);
      return;
    }

    if (this.langRev === 0) {
      const lang = normalizeLanguage(savedLang);
      if (lang !== null) {
        this._language.set(lang);
        this.applyLocale(lang);
      }
    }

    if (this.backdropRev === 0) {
      const bd = normalizeBackdrop(savedBackdrop, this.os);
      if (bd !== null) this._backdrop.set(bd);
    }

    if (this.opacityRev === 0) {
      const op = normalizeOpacity(savedOpacity);
      if (op !== null) this._opacity.set(op);
    }

    if (this.sidebarRev === 0) {
      const width = normalizeSidebar(savedSidebar);
      if (width !== null) this._sidebar.set(width);
    }

    if (this.sidebarShownRev === 0) this._sidebarShown.set(savedShown !== "off");

    const width = CHAT_WIDTHS.find((w) => w === savedWidth);
    if (this.widthRev === 0 && width) chatWidth.set(width);

    const tree = TREE_VIEWS.find((v) => v === savedTree);
    if (this.treeRev === 0 && tree) this._tree.set(tree);

    void this.mergeDock(normalizeDock(savedDock));

    this._restored.set(true);

    if (this.omarchy && this.hookRev === 0 && savedHook === "on") {
      try {
        const on = this.themeApi.hook(true);
        if (this.hookRev === 0) this._hooked.set(on);
      } catch (e) {
        console.error(`prefs: restore hook failed: ${e}`);
        if (this.hookRev === 0) this._themeError.set("settings.appearance.failed");
      }
    }

    if (this.themeRev === 0) {
      const validSaved =
        savedTheme !== null &&
        ((savedTheme === OMARCHY_THEME && this.omarchy) || this.themes.some((item) => item.id === savedTheme));
      const target = validSaved ? savedTheme! : this.omarchy ? OMARCHY_THEME : null;
      if (target !== null) {
        await this.enqueueTheme(target, 0, false);
      }
    }
  }

  /** Switches to an ELY-NSH palette or Omarchy follow mode and persists the choice. */
  async setTheme(id: string): Promise<void> {
    if (id !== OMARCHY_THEME && !this.themes.some((item) => item.id === id)) return;
    if (id === OMARCHY_THEME && !this.omarchy) return;
    const rev = ++this.themeRev;
    await this.enqueueTheme(id, rev, true);
  }

  private enqueueTheme(id: string, rev: number, persist: boolean): Promise<void> {
    const next = this.themeTail.then(() => {
      if (this.themeRev !== rev) return;
      return this.applyTheme(id, rev, persist);
    });
    this.themeTail = next.catch(() => {});
    return next;
  }

  private async applyTheme(id: string, rev: number, persist: boolean): Promise<void> {
    const previous = this._theme();
    if (id === previous && this._themeError() === null) {
      if (persist) await this.save(KEY_THEME, id);
      return;
    }
    this._themeError.set(null);

    if (id === OMARCHY_THEME) {
      let ok = false;
      try {
        ok = this.themeApi.follow(true);
      } catch (e) {
        console.error(`prefs: omarchy follow failed: ${e}`);
      }
      if (!ok) {
        // Native follow(true) stops any existing watch before re-initializing, so clear stale omarchy highlight.
        if (previous === OMARCHY_THEME) this._theme.set("");
        if (this.themeRev === rev) this._themeError.set("settings.appearance.failed");
        return;
      }
      this._theme.set(OMARCHY_THEME);
      if (persist) await this.save(KEY_THEME, OMARCHY_THEME);
      return;
    }

    if (this.omarchy) {
      try {
        if (!this.themeApi.follow(false)) console.warn("prefs: omarchy unfollow found no Omarchy state directory; the watch is stopped");
      } catch (e) {
        console.error(`prefs: omarchy unfollow failed: ${e}`);
        if (this.themeRev === rev) this._themeError.set("settings.appearance.failed");
        return;
      }
    }

    try {
      await this.themeApi.set(id);
    } catch (e) {
      console.error(`prefs: theme switch to ${id} failed: ${e}`);
      if (previous === OMARCHY_THEME && this.omarchy) {
        let restored = false;
        try {
          restored = this.themeApi.follow(true);
        } catch (rollbackErr) {
          console.error(`prefs: omarchy rollback failed: ${rollbackErr}`);
        }
        if (!restored) this._theme.set("");
      }
      if (this.themeRev === rev) this._themeError.set("settings.appearance.failed");
      return;
    }
    this._theme.set(id);
    if (persist) await this.save(KEY_THEME, id);
  }

  /** Enables or disables Omarchy's theme-set hook and persists the setting. */
  async setHook(on: boolean): Promise<void> {
    if (!this.omarchy) return;
    const rev = ++this.hookRev;
    this._themeError.set(null);
    let applied = false;
    try {
      applied = this.themeApi.hook(on);
    } catch (e) {
      console.error(`prefs: hook(${on}) failed: ${e}`);
      if (this.hookRev === rev) this._themeError.set("settings.appearance.failed");
      return;
    }
    if (this.hookRev !== rev) return;
    if (on && !applied) {
      this._hooked.set(false);
      this._themeError.set("settings.appearance.failed");
      return;
    }
    this._hooked.set(on);
    await this.save(KEY_HOOK, on ? "on" : "off");
  }

  /** Switches app language live and persists the choice across launches. */
  async setLanguage(lang: AppLanguage): Promise<void> {
    this.langRev += 1;
    this._language.set(lang);
    this.applyLocale(lang);
    await this.save(KEY_LANGUAGE, lang);
  }

  /** Switches desktop window backdrop material (Windows Mica/Mica Alt/Acrylic, macOS vibrancy, Linux blur) and persists it. */
  async setBackdrop(next: WindowBackdrop): Promise<void> {
    const normalized = normalizeBackdrop(next, this.os);
    if (normalized === null) return;
    this.backdropRev += 1;
    this._backdrop.set(normalized);
    await this.save(KEY_BACKDROP, normalized);
  }

  /** Updates window surface opacity live during slider drag without persisting until drag ends. */
  previewOpacity(percent: number): void {
    const normalized = normalizeOpacity(percent);
    if (normalized === null) return;
    this.opacityRev += 1;
    this._opacity.set(normalized);
  }

  /** Commits and persists desktop window surface opacity (0–100%). */
  async setOpacity(percent: number): Promise<void> {
    const normalized = normalizeOpacity(percent);
    if (normalized === null) return;
    this.opacityRev += 1;
    this._opacity.set(normalized);
    await this.save(KEY_OPACITY, String(normalized));
  }

  /** Sets and persists the desktop sidebar's width, kept in its range. */
  async setSidebar(width: number): Promise<void> {
    const normalized = normalizeSidebar(width);
    if (normalized === null) return;
    this.sidebarRev += 1;
    this._sidebar.set(normalized);
    await this.save(KEY_SIDEBAR, String(normalized));
  }

  /** Sets how wide the conversation may get and persists it. */
  async setWidth(next: ChatWidth): Promise<void> {
    this.widthRev += 1;
    chatWidth.set(next);
    await this.save(KEY_WIDTH, next);
  }

  /** Sets how the sidebar groups its sessions and persists it. */
  async setTree(next: TreeView): Promise<void> {
    this.treeRev += 1;
    this._tree.set(next);
    await this.save(KEY_TREE, next);
  }

  /** Folds the desktop sidebar away or brings it back and persists that. */
  async setSidebarShown(on: boolean): Promise<void> {
    this.sidebarShownRev += 1;
    this._sidebarShown.set(on);
    await this.save(KEY_SIDEBAR_SHOWN, on ? "on" : "off");
  }

  /** Opens, closes, turns or widens the docked panel and persists it as it is then. */
  async setDock(change: Partial<Dock>): Promise<void> {
    const next = { ...untracked(this._dock), ...change };
    this._dock.set(next);
    // Until the stored panel is read, what was not changed here is not known, so it is written with that.
    if (this.dockEarly) Object.assign(this.dockEarly, change);
    else await this.save(KEY_DOCK, JSON.stringify(next));
  }

  /** Lays the changes made before the read over what it brought and stores them together. */
  private async mergeDock(stored: Dock | null): Promise<void> {
    const early = this.dockEarly ?? {};
    this.dockEarly = null;
    if (stored) this._dock.set({ ...stored, ...early });
    if (Object.keys(early).length > 0) await this.save(KEY_DOCK, JSON.stringify(untracked(this._dock)));
  }

  private async save(key: string, value: string): Promise<void> {
    try {
      await this.storage.setItem(key, value);
      this.unsaved.delete(key);
      this.loadFailed = false;
    } catch (e) {
      console.error(`prefs: save ${key} failed: ${e}`);
      this.unsaved.add(key);
    }
    this.showStorageError();
  }

  /** The save error while any key's latest save failed, else the load error until a save succeeds. */
  private showStorageError(): void {
    this._storageError.set(this.unsaved.size > 0 ? "settings.save.failed" : this.loadFailed ? "settings.load.failed" : null);
  }
}

/** Puts the app's fonts back whenever a theme brings the library's own (every theme but the built-in one). */
export function keepAppFonts(): void {
  effect(() => {
    token("font-sans");
    token("font-mono");
    untracked(() => void AppThemes.keepFonts().catch((e: unknown) => console.error(`theme fonts: ${e}`)));
  });
}
