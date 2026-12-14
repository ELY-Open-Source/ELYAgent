import { batch, cleanup, computed, createAnimatedValue, effect, keymap, Overlay, platform, reduceMotion, setAccessibilityFocus, signal, Text, token, untracked, View, type Bounds, type ListRef, type ViewRef } from "nsh";
import { t } from "nsh/i18n";
import { ITEM_HEIGHT, MAX_MENU_HEIGHT, MENU_MARGIN, MenuList, menuSide, MIN_MENU_WIDTH, ROW_INSET, spotOf, TRIGGER, TRIGGER_WIDTH } from "../composer/Picker";
import { Failed } from "../net/core";
import type { Dir } from "../protocol/Dir";
import type { Dirs } from "../protocol/Dirs";
import { hairline } from "../settings/controls";
import { Button, Icon, List, Spinner } from "../ui/kit";
import { bounce, crossFade, curve, duration, early, glide, late, promptReveal, tactile } from "../ui/motion";
import { dim, icon, radius, space, type } from "../ui/tokens";
import { dirsErrorKey, folderLabel, folderName, type DirsErrorKey } from "./model";

export type FolderPickerProps = {
  testID: string;
  /** The machine whose folders show; another one closes the panel. */
  machine: () => string | null;
  /** Folders used on the machine, most recent first. */
  used: () => readonly string[];
  /** The chosen folder; "" is none. */
  value: () => string;
  disabled: () => boolean;
  placement: "top" | "bottom";
  /** `dirs.list` on the machine; null lists the home folder. */
  list: (path: string | null) => Promise<Dirs>;
  onSelect: (dir: string) => void;
};

type Place = {
  /** Null is the home folder before Core names it. */
  path: string | null;
  title: string;
  back: { path: string; title: string } | null;
};

/** The menu's last row, which turns the menu into the browser; no folder path is empty. */
const BROWSE = "";
const HEADER = platform.desktop ? space(10) : space(12);
const BACK_MAX_WIDTH = 128;
/** A listing shows its spinner only once it takes this long. */
const SPINNER_DELAY = 240;
/** The panel's border, top and bottom. */
const BORDERS = 2;

const titleOf = (path: string) => (path === "" ? t("new.dir.drives") : folderName(path));
const placeOf = (d: Dirs): Place => ({ path: d.path, title: titleOf(d.path), back: d.parent === null ? null : { path: d.parent, title: titleOf(d.parent) } });

/** Arrow keys over the browser's rows, bound only while the browser takes the keys. */
function Keys(props: { step: (delta: number) => void; edge: (end: boolean) => void }) {
  keymap.bind({ down: () => props.step(1), up: () => props.step(-1), home: () => props.edge(false), end: () => props.edge(true) });
  return null;
}

/** Folder button that grows in place into the used folders, the menu growing into a browser of the machine's folders (A42). */
export function FolderPicker(props: FolderPickerProps) {
  const open = signal(false);
  const box = signal({ width: 0, height: 0 });
  const room = signal(Number.POSITIVE_INFINITY);
  const side = signal<string>(props.placement);
  const place = signal<Place | null>(null);
  const listing = signal<Dirs | null>(null);
  const failure = signal<DirsErrorKey | null>(null);
  /** Core answered this visit's listing; the rows shown before it may be an earlier visit's. */
  const answered = signal(false);
  /** The menu, fading out over the browser it turned into. */
  const ghost = signal(false);
  /** The overlay's root holds the browser's box a frame before the panel grows into it: a root that grows under `animateLayout` keeps its old box in NSH, drawn so on macOS and measured so on Linux. */
  const framed = signal(false);
  /** The folder going up came from: the parent's list opens scrolled to it. */
  const arriving = signal<string | null>(null);
  /** The title going up leaves, sinking toward the list as it fades; a list row cannot take it, as List cells mount after the commit. */
  const leaving = signal<{ text: string; at: Bounds } | null>(null);
  /** Bumps per move between folders: the title, back key and rows are new views, so shared elements pair with the released ones. */
  const nav = signal(0);
  const shell = createAnimatedValue(1);
  const reveal = createAnimatedValue(1);
  const menuShown = createAnimatedValue(1);
  const content = createAnimatedValue(1);
  const rowsShown = createAnimatedValue(1);
  const backShown = createAnimatedValue(1);
  const spin = createAnimatedValue(0);
  const leaveShown = createAnimatedValue(1);
  const leaveY = createAnimatedValue(0);
  const leaveScale = createAnimatedValue(1);
  const titleScale = createAnimatedValue(1);
  const backScale = createAnimatedValue(1);
  const cache = new Map<string, Dirs>();
  const mounted = new Map<string, ViewRef>();
  let trigger: ViewRef | undefined;
  const { spot, locate, reposition, cancel: cancelLocate, dispose: disposeLocate } = spotOf(() => trigger);
  const across = computed(() => menuSide(spot()));
  let root: ViewRef | undefined;
  let panel: ViewRef | undefined;
  let listRef: ListRef | undefined;
  let moves = 0;
  let hops = 0;
  let asked = 0;
  let target = false;
  let wantTitle = false;
  /** A late fade covering the rows is running: a listing that lands meanwhile shows with it. */
  let covered = false;
  let titleAt: Bounds | null = null;
  let focused: string | null = null;
  let pending: string | null = null;

  const browsing = computed(() => place() !== null);
  const menuUp = computed(() => !browsing() || ghost());
  const backPath = computed(() => place()?.back?.path ?? null);
  /** A folder opens once this visit's listing is in, unless it is the drives or cannot be read; one with too many subfolders to list still opens (A42). */
  const openable = computed(() => {
    const d = listing();
    return answered() && failure() === null && d !== null && d.path !== "" && (d.unlisted === null || d.unlisted === "too_large");
  });
  /** Why no rows show: the listing failed, or Core named the folder without its subfolders. */
  const problem = computed(() => {
    const unlisted = listing()?.unlisted;
    return failure() ?? (unlisted ? dirsErrorKey(unlisted) : null);
  });
  const state = computed(() => (problem() !== null ? "error" : listing() === null ? "loading" : listing()!.dirs.length ? "rows" : "empty"));
  const canOpen = () => !props.disabled();
  const transition = () => (reduceMotion() ? null : curve(duration("sheet")));
  const share = (path: string | null) => (reduceMotion() || path === null ? undefined : `${props.testID}:dir:${path}`);
  const bodyHeight = () => Math.max(ITEM_HEIGHT, Math.min(MAX_MENU_HEIGHT, room() - HEADER - BORDERS));
  const menuItems = () => [...props.used().map((d) => ({ value: d, label: folderLabel(d, props.used()) })), { value: BROWSE, label: t("new.dir.browse") }];

  const focusView = (el: ViewRef) => {
    el.focus();
    setAccessibilityFocus(el);
  };

  const restoreFocus = () => {
    if (!props.disabled() && trigger) focusView(trigger);
  };

  const reset = () => {
    ++asked;
    ++hops;
    cache.clear();
    covered = false;
    for (const v of [menuShown, content, rowsShown, backShown, leaveShown, titleScale, backScale]) v.set(1);
    spin.set(0);
    batch(() => {
      place.set(null);
      listing.set(null);
      failure.set(null);
      answered.set(false);
      ghost.set(false);
      framed.set(false);
      arriving.set(null);
      leaving.set(null);
    });
  };

  const cover = (fade: Promise<{ finished: boolean }>) => {
    covered = true;
    void fade.then(({ finished }) => {
      if (finished) covered = false;
    });
  };

  /** Fades in what a slow listing brings, unless a running late fade already covers it. */
  const arrive = () => {
    if (covered || reduceMotion()) return;
    rowsShown.set(0);
    void rowsShown.timing(1, { duration: 150 });
  };

  const load = (path: string | null) => {
    const id = ++asked;
    props.list(path).then(
      (d) => {
        if (id !== asked) return;
        cache.set(d.path, d);
        const renamed = place()?.path !== d.path;
        const waited = listing() === null;
        batch(() => {
          listing.set(d);
          answered.set(true);
          place.set(placeOf(d));
          if (renamed) {
            wantTitle = true;
            nav.set(nav() + 1);
          }
        });
        if (waited) arrive();
      },
      (e) => {
        console.error(`app: dirs.list failed for ${path ?? "home"}: ${e}`);
        if (id !== asked) return;
        if (path !== null) cache.delete(path);
        batch(() => {
          failure.set(dirsErrorKey(e instanceof Failed ? e.failure.kind : null));
          answered.set(true);
        });
        arrive();
      },
    );
  };

  const go = (next: Place, immediate = false) => {
    const cached = next.path === null ? null : (cache.get(next.path) ?? null);
    batch(() => {
      place.set(cached ? placeOf(cached) : next);
      listing.set(cached);
      failure.set(null);
      answered.set(false);
      nav.set(nav() + 1);
    });
    if (!cached) {
      if (immediate) {
        spin.set(1);
      } else {
        spin.set(0);
        void spin.timing(1, { delay: SPINNER_DELAY, duration: 150 });
      }
    }
    load(next.path);
  };

  /** Moves between folders: down, the pressed row's name becomes the title and the title the back key; up, the back key becomes the title. */
  const navigate = (how: "down" | "up", next: Place) => {
    wantTitle = true;
    if (reduceMotion()) {
      const id = ++hops;
      void crossFade(content, () => id === hops && open(), () => go(next));
      return;
    }
    const ms = duration("sheet");
    const from = place();
    titleScale.set(type.small.size / type.title.size);
    void glide(titleScale, 1, ms);
    if (how === "down") {
      backShown.set(1);
      backScale.set(type.title.size / type.small.size);
      void glide(backScale, 1, ms);
    } else {
      backShown.set(0);
      void late(backShown, ms);
      if (from && titleAt) {
        leaving.set({ text: from.title, at: titleAt });
        leaveShown.set(1);
        leaveY.set(0);
        leaveScale.set(1);
        void glide(leaveY, ITEM_HEIGHT, ms);
        void glide(leaveScale, type.small.size / type.title.size, ms);
        void early(leaveShown, ms).then(({ finished }) => finished && leaving.set(null));
      }
    }
    arriving.set(how === "up" ? (from?.path ?? null) : null);
    rowsShown.set(0);
    cover(late(rowsShown, ms));
    go(next);
  };

  const down = (dir: Dir) => {
    const from = place();
    if (from?.path == null) return;
    navigate("down", { path: dir.path, title: dir.name, back: { path: from.path, title: from.title } });
  };

  const up = () => {
    const from = place();
    if (!from?.back) return;
    navigate("up", { path: from.back.path, title: from.back.title, back: null });
  };

  /** Turns the menu into the browser at the home folder; the panel grows to fit as the menu fades out over it. */
  const browse = (morph: boolean) => {
    wantTitle = true;
    const home = { path: null, title: "", back: null };
    if (!morph) return go(home, true);
    const id = moves;
    framed.set(true);
    void root?.measure().then((laid) => {
      if (!laid || id !== moves) return;
      const ms = duration("sheet");
      panel?.animateLayout(bounce(ms));
      ghost.set(true);
      menuShown.set(1);
      void early(menuShown, ms).then(() => ghost.set(false));
      content.set(0);
      cover(promptReveal(content, ms));
      go(home, true);
    });
  };

  const toggle = () =>
    void locate(() => {
      if (canOpen()) setOpen(!target, true);
    });

  const setOpen = (next: boolean, refocus: boolean) => {
    if (next && !canOpen()) return;
    if (next === target) return;
    target = next;
    const id = ++moves;
    const show = () => {
      open.set(next);
      if (!next) reset();
      else if (!props.used().length) browse(false);
    };
    if (reduceMotion()) {
      void crossFade(shell, () => id === moves, () => {
        if (next && !canOpen()) {
          target = false;
          return;
        }
        reveal.set(1);
        show();
        if (!next && refocus) restoreFocus();
      });
      return;
    }
    shell.set(1);
    if (next) {
      reveal.set(0);
      show();
      cover(promptReveal(reveal, duration("sheet")));
    } else {
      show();
      if (refocus) restoreFocus();
    }
  };

  /** Closes at once: the machine went offline or gave way to another, so the folders shown and the replies on the way are stale. */
  const drop = () => {
    ++moves;
    cancelLocate();
    target = false;
    shell.set(1);
    reveal.set(1);
    open.set(false);
    reset();
  };

  effect(() => {
    if (!canOpen()) drop();
  });

  let shownFor = untracked(props.machine);
  effect(() => {
    const machine = props.machine();
    if (machine === shownFor) return;
    shownFor = machine;
    untracked(() => {
      cancelLocate();
      if (!open() && !target) return;
      drop();
      restoreFocus();
    });
  });
  cleanup(disposeLocate);

  const choose = (value: string) => {
    if (value !== BROWSE) {
      props.onSelect(value);
      setOpen(false, true);
      return;
    }
    if (!reduceMotion()) return browse(true);
    const id = moves;
    void crossFade(reveal, () => id === moves && open(), () => browse(false));
  };

  const pickHere = () => {
    if (!openable()) return;
    props.onSelect(listing()!.path);
    setOpen(false, true);
  };

  const focusRow = (index: number) => {
    const d = listing()?.dirs[index];
    if (!d) return;
    focused = d.path;
    listRef?.scrollToIndex({ index, animated: false });
    const el = mounted.get(d.path);
    if (!el) {
      pending = d.path;
      return;
    }
    pending = null;
    focusView(el);
  };

  const step = (delta: number) => {
    const dirs = listing()?.dirs ?? [];
    if (!dirs.length) return;
    const at = focused === null ? -1 : dirs.findIndex((d) => d.path === focused);
    focusRow(at < 0 ? (delta > 0 ? 0 : dirs.length - 1) : Math.min(dirs.length - 1, Math.max(0, at + delta)));
  };

  const row = (d: () => Dir) => {
    let el: ViewRef | undefined;
    let shown: string | null = null;
    const bind = () => {
      const path = d().path;
      if (shown !== null && mounted.get(shown) === el) mounted.delete(shown);
      shown = el ? path : null;
      if (!el) return;
      mounted.set(path, el);
      if (pending === path) {
        pending = null;
        focusView(el);
      }
    };
    effect(bind);
    cleanup(() => {
      if (shown !== null && mounted.get(shown) === el) mounted.delete(shown);
    });
    return (
      <View
        ref={(r) => {
          el = r;
          bind();
        }}
        testID={`${props.testID}:row:${d().name}`}
        role="button"
        focusable
        accessibilityLabel={d().name}
        hoverStyle={{ backgroundColor: token("muted") }}
        focusVisibleStyle={{ backgroundColor: token("muted") }}
        onFocus={() => (focused = d().path)}
        onPress={() => down(d())}
        style={{ flexDirection: "row", alignItems: "center", gap: space(2), height: ITEM_HEIGHT, paddingHorizontal: ROW_INSET, opacity: rowsShown }}
      >
        <View style={{ width: icon.box, height: icon.box, alignItems: "center", justifyContent: "center" }}>
          <Icon glyph="folder" variant="muted" size="small" label={null} />
        </View>
        <View sharedElement={share(d().path)} sharedTransition={transition()} style={{ flex: 1, minWidth: 0, overflow: "hidden" }}>
          <Text class="text-foreground" style={{ fontSize: type.small.size, lineHeight: type.small.line, fontWeight: type.small.weight, numberOfLines: 1 }}>
            {d().name}
          </Text>
        </View>
      </View>
    );
  };

  const backKey = (path: string) => (
    <View
      testID={`${props.testID}:back`}
      role="button"
      focusable
      accessibilityLabel={t("new.dir.up")}
      hoverStyle={{ backgroundColor: token("muted") }}
      focusVisibleStyle={{ backgroundColor: token("muted") }}
      onFocus={() => (focused = null)}
      onPress={up}
      activeStyle={{ opacity: 0.78 }}
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: space(1),
        maxWidth: BACK_MAX_WIDTH,
        minHeight: space(8),
        marginLeft: -space(2),
        paddingHorizontal: space(2),
        borderRadius: radius.control,
        opacity: backShown,
        ...tactile("background-color, opacity"),
      }}
    >
      <View style={{ width: icon.box, height: icon.box, alignItems: "center", justifyContent: "center", rotate: "180deg" }}>
        <Icon glyph="arrowRight" variant="muted" size="small" label={null} />
      </View>
      <View sharedElement={share(path)} sharedTransition={transition()} style={{ flexShrink: 1, minWidth: 0, overflow: "hidden" }}>
        <View style={{ transformOrigin: "left center", scale: backScale }}>
          <Text class="text-muted-foreground" style={{ numberOfLines: 1, fontSize: type.small.size, lineHeight: type.small.line, fontWeight: type.smallStrong.weight }}>
            {place()?.back?.title ?? ""}
          </Text>
        </View>
      </View>
    </View>
  );

  const header = () => {
    nav();
    const path = untracked(place)?.path ?? null;
    return (
      <View style={{ flexDirection: "row", alignItems: "center", gap: space(2), height: HEADER, paddingHorizontal: ROW_INSET }}>
        {backPath() !== null ? backKey(backPath()!) : null}
        <View
          ref={(el) => {
            if (el && wantTitle) {
              wantTitle = false;
              focusView(el);
            }
          }}
          testID={`${props.testID}:title`}
          role="header"
          focusable
          accessibilityLabel={place()?.title ?? ""}
          onFocus={() => (focused = null)}
          onLayout={(e) => (titleAt = e.bounds)}
          sharedElement={share(path)}
          sharedTransition={transition()}
          style={{ flex: 1, minWidth: 0, overflow: "hidden" }}
        >
          <View style={{ transformOrigin: "left center", scale: titleScale }}>
            <Text class="text-foreground" style={{ fontSize: type.title.size, lineHeight: type.title.line, fontWeight: type.title.weight, numberOfLines: 1 }}>
              {place()?.title ?? ""}
            </Text>
          </View>
        </View>
        {openable() ? <Button testID={`${props.testID}:open`} label={t("new.dir.open")} variant="accent" size="small" onPress={pickHere} /> : null}
        {leaving() ? (
          <View
            accessibilityElementsHidden={true}
            importantForAccessibility="no-hide-descendants"
            style={{ position: "absolute", pointerEvents: "none", left: leaving()!.at.origin.x, top: leaving()!.at.origin.y, width: leaving()!.at.size.width, height: leaving()!.at.size.height, justifyContent: "center", opacity: leaveShown }}
          >
            <View style={{ transformOrigin: "left center", translate: [0, leaveY], scale: leaveScale }}>
              <Text class="text-foreground" style={{ fontSize: type.title.size, lineHeight: type.title.line, fontWeight: type.title.weight, numberOfLines: 1 }}>
                {leaving()!.text}
              </Text>
            </View>
          </View>
        ) : null}
      </View>
    );
  };

  const note = (text: string, alert: boolean) => (
    <Text
      testID={`${props.testID}:${alert ? "error" : "empty"}`}
      role={alert ? "alert" : undefined}
      class={alert ? "text-destructive" : "text-muted-foreground"}
      style={{ fontSize: type.small.size, lineHeight: type.small.line, fontWeight: type.small.weight, paddingHorizontal: ROW_INSET, paddingTop: space(2), opacity: rowsShown }}
    >
      {text}
    </Text>
  );

  const body = () => {
    nav();
    return (
      <View style={{ height: bodyHeight() }}>
        {state() === "error" ? (
          note(t(problem()!), true)
        ) : state() === "empty" ? (
          note(t("new.dir.empty"), false)
        ) : state() === "loading" ? (
          <View testID={`${props.testID}:loading`} style={{ paddingHorizontal: ROW_INSET, paddingTop: space(2), opacity: spin }}>
            <Spinner label={t("new.dir.loading")} variant="dots" size="small" />
          </View>
        ) : (
          <List
            ref={(r) => (listRef = r)}
            testID={`${props.testID}:rows`}
            keyboardShouldPersistTaps="handled"
            each={listing()?.dirs ?? []}
            keyExtractor={(d) => d.path}
            initialScrollIndex={untracked(() => Math.max(0, (listing()?.dirs ?? []).findIndex((d) => d.path === arriving())))}
            style={{ height: bodyHeight() }}
            contentStyle={{ paddingVertical: space(1) }}
          >
            {(d) => row(d)}
          </List>
        )}
      </View>
    );
  };

  const menu = () => (
    <View style={ghost() ? { position: "absolute", left: 0, right: 0, [side() === "top" ? "bottom" : "top"]: 0, pointerEvents: "none" } : undefined}>
      <MenuList testID={props.testID} items={menuItems} value={() => props.value() || null} maxHeight={() => room() - BORDERS} reveal={menuShown} onChoose={choose} />
    </View>
  );

  const browser = () => (
    <View style={{ opacity: content }}>
      {header()}
      {body()}
      {!ghost() ? <Keys step={step} edge={(end) => focusRow(end ? (listing()?.dirs.length ?? 0) - 1 : 0)} /> : null}
    </View>
  );

  const label = () => {
    const value = props.value();
    return value ? folderLabel(value, [...props.used(), value]) : t("new.dir.choose");
  };

  return (
    <View style={TRIGGER}>
      <View
        ref={(r) => (trigger = r)}
        testID={props.testID}
        role="button"
        disabled={!canOpen()}
        focusable={canOpen()}
        accessibilityLabel={t("new.dir")}
        accessibilityValue={{ text: label() }}
        accessibilityState={{ expanded: open(), disabled: !canOpen() }}
        sharedBounds={open() ? undefined : `${props.testID}:panel`}
        sharedTransition={transition()}
        hoverStyle={canOpen() ? { backgroundColor: token("muted") } : undefined}
        activeStyle={canOpen() ? { opacity: 0.78 } : undefined}
        focusVisibleStyle={canOpen() ? { backgroundColor: token("muted") } : undefined}
        onLayout={(e) => box.set(e.bounds.size)}
        onPress={toggle}
        style={{
          flexDirection: "row",
          alignItems: "center",
          gap: space(1),
          minHeight: space(8),
          maxWidth: TRIGGER_WIDTH,
          marginLeft: -space(2),
          paddingHorizontal: space(2),
          borderRadius: radius.control,
          opacity: open() ? 0 : canOpen() ? shell : dim,
          ...tactile("background-color, opacity"),
        }}
      >
        <Text class={props.value() ? "text-foreground" : "text-muted-foreground"} style={{ flexShrink: 1, minWidth: 0, fontSize: type.small.size, lineHeight: type.small.line, fontWeight: type.smallStrong.weight, numberOfLines: 1 }}>
          {label()}
        </Text>
        <View style={{ width: icon.box, height: icon.box, alignItems: "center", justifyContent: "center" }}>
          <Icon glyph="chevronDown" variant="muted" size="small" label={null} />
        </View>
      </View>
      {open() ? (
        <Overlay
          anchor={trigger}
          placement={props.placement}
          align={across().align}
          offset={-box().height}
          margin={MENU_MARGIN}
          onPosition={(e) => {
            room.set(e.available.height);
            side.set(e.placement);
            void reposition();
          }}
          onPressOutside={() => setOpen(false, true)}
          onCancel={() => setOpen(false, true)}
        >
          <View
            ref={(r) => (root = r)}
            testID={`${props.testID}:frame`}
            style={
              framed()
                ? { width: across().room, height: HEADER + bodyHeight() + BORDERS, alignItems: across().align === "end" ? "flex-end" : "flex-start", justifyContent: side() === "top" ? "flex-end" : "flex-start" }
                : undefined
            }
          >
            <View
              ref={(r) => (panel = r)}
              testID={`${props.testID}:panel`}
              role={browsing() ? undefined : "menu"}
              accessibilityLabel={t("new.dir")}
              sharedBounds={`${props.testID}:panel`}
              sharedTransition={transition()}
              class="bg-card"
              style={{
                overflow: "hidden",
                minWidth: browsing() ? across().room : Math.min(Math.max(box().width, MIN_MENU_WIDTH), across().room),
                maxWidth: across().room,
                borderWidth: 1,
                borderColor: hairline(),
                borderRadius: radius.panel,
                opacity: shell,
              }}
            >
              <View style={{ opacity: reveal }}>
                {browsing() ? browser() : null}
                {menuUp() ? menu() : null}
              </View>
            </View>
          </View>
        </Overlay>
      ) : null}
    </View>
  );
}
