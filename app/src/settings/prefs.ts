import { Themes, type ThemeInfo } from "ely/ui";
import { locale, signal, Storage } from "nsh";
import { setLocale } from "nsh/i18n";

export type AppLanguage = "zh-CN" | "en";
export type ThemeErrorKey = "settings.appearance.failed";
export type StorageErrorKey = "settings.save.failed" | "settings.load.failed";

export const OMARCHY_THEME = "omarchy";

const KEY_THEME = "settings.theme";
const KEY_HOOK = "settings.omarchy.hook";
const KEY_LANGUAGE = "settings.language";

export type PrefsStorage = {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
};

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
};

export function normalizeLanguage(raw: string | null | undefined): AppLanguage | null {
  if (!raw) return null;
  const lower = raw.trim().toLowerCase();
  if (lower === "zh-cn" || lower.startsWith("zh")) return "zh-CN";
  if (lower === "en" || lower.startsWith("en-")) return "en";
  return null;
}

export function themeLabel(info: ThemeInfo, lang: AppLanguage): string {
  return lang === "zh-CN" ? info.zh : info.name;
}

/** Manages persisted appearance (ELY-NSH palette + Omarchy follow/hook) and live language switching. */
export class PrefsStore {
  readonly themes: readonly ThemeInfo[];
  readonly omarchy: boolean;
  readonly theme: () => string;
  readonly hooked: () => boolean;
  readonly language: () => AppLanguage;
  readonly themeError: () => ThemeErrorKey | null;
  readonly storageError: () => StorageErrorKey | null;

  private readonly storage: PrefsStorage;
  private readonly themeApi: PrefsThemes;
  private readonly applyLocale: (tag: AppLanguage) => void;
  private readonly _theme;
  private readonly _hooked;
  private readonly _language;
  private readonly _themeError;
  private readonly _storageError;
  private themeRev = 0;
  private hookRev = 0;
  private langRev = 0;
  private themeTail: Promise<void> = Promise.resolve();

  constructor(deps: PrefsDeps = {}) {
    this.storage = deps.storage ?? Storage;
    this.themeApi = deps.themes ?? Themes;
    this.applyLocale = deps.setLocale ?? ((tag) => setLocale(tag));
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

    this._theme = signal(initialTheme);
    this._hooked = signal(false);
    this._language = signal<AppLanguage>(initialLang);
    this._themeError = signal<ThemeErrorKey | null>(null);
    this._storageError = signal<StorageErrorKey | null>(null);

    this.theme = this._theme;
    this.hooked = this._hooked;
    this.language = this._language;
    this.themeError = this._themeError;
    this.storageError = this._storageError;
  }

  /** Restores saved theme, Omarchy hook, and language; skips any field the user already changed while loading. */
  async restore(): Promise<void> {
    let savedTheme: string | null = null;
    let savedHook: string | null = null;
    let savedLang: string | null = null;
    try {
      [savedTheme, savedHook, savedLang] = await Promise.all([
        this.storage.getItem(KEY_THEME),
        this.storage.getItem(KEY_HOOK),
        this.storage.getItem(KEY_LANGUAGE),
      ]);
    } catch (e) {
      console.error(`prefs: restore failed: ${e}`);
      this._storageError.set("settings.load.failed");
      return;
    }

    if (this.langRev === 0) {
      const lang = normalizeLanguage(savedLang);
      if (lang !== null) {
        this._language.set(lang);
        this.applyLocale(lang);
      }
    }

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
      let stopped = false;
      try {
        stopped = this.themeApi.follow(false);
      } catch (e) {
        console.error(`prefs: omarchy unfollow failed: ${e}`);
      }
      if (!stopped) {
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
    const rev = ++this.langRev;
    this._language.set(lang);
    this.applyLocale(lang);
    if (this.langRev !== rev) return;
    await this.save(KEY_LANGUAGE, lang);
  }

  private async save(key: string, value: string): Promise<void> {
    try {
      await this.storage.setItem(key, value);
      this._storageError.set(null);
    } catch (e) {
      console.error(`prefs: save ${key} failed: ${e}`);
      this._storageError.set("settings.save.failed");
    }
  }
}
