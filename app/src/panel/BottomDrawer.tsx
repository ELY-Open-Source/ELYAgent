import {
  cleanup,
  computed,
  createAnimatedValue,
  effect,
  keyboardFrame,
  reduceMotion,
  safeAreaInsets,
  setAccessibilityFocus,
  signal,
  Text,
  untracked,
  View,
  type JSX,
  type PanEvent,
  type ViewRef,
} from "nsh";
import { t } from "nsh/i18n";
import { hairline, IconKey } from "../settings/controls";
import { Icon } from "../ui/kit";
import { crossFade, duration, early, land, late } from "../ui/motion";
import { icon, radius, space, type } from "../ui/tokens";
import { CONTROL, drawerDetent, drawerGeometry, FAB_RADIUS, FAB_SIZE, HEADER_BUTTONS, PANEL_GAP, PANEL_MARGIN, type DrawerDetent, type PanelMode } from "./model";

export type BottomDrawerControl = {
  isOpen: () => boolean;
  close: () => void;
};

export type BottomDrawerProps = {
  /** Full viewport size of the parent screen container. */
  area: () => { width: number; height: number };
  /** Distance from the bottom of the screen to place the collapsed FAB (above composer + safe area). */
  fabBottom?: () => number;
  /** Exposes open state and programmatic close for Android BackHandler / parent navigation. */
  onControl?: (ctrl: BottomDrawerControl | null) => void;
  /** Called whenever the sheet mounts or finishes closing so the parent can pause edge swipe-back. */
  onOpenChange?: (open: boolean) => void;
  /** Content rendered for Follow-up mode. */
  followup?: () => JSX.Element | null;
  /** Content rendered for Files mode. */
  files?: () => JSX.Element | null;
  /** Optional soft-keyboard height override (defaults to `keyboardFrame().height`). */
  keyboardHeight?: () => number;
};

const GRABBER_H = space(3);
const HEADER_H = space(2) + GRABBER_H + space(2) + CONTROL + space(2);
const OVERSCROLL = space(6);
const SHEET_RADIUS = radius.panel;
const SHEET_PAD_X = space(5);
const TAB_MAX_WIDTH = 128;

/** Phone bottom drawer: floating button opens an opaque sheet with 1:1 vertical drag, velocity-projected detent landing, and safe-area padding. */
export function BottomDrawer(props: BottomDrawerProps) {
  const insets = safeAreaInsets();
  const mounted = signal(false);
  const openTarget = signal(false);
  const dragging = signal(false);
  const detent = signal<DrawerDetent>("closed");
  const shownDetent = signal<"expanded" | "half">("half");
  const mode = signal<PanelMode>("followup");

  const sheetY = createAnimatedValue(1000);
  const sheetShown = createAnimatedValue(1);
  const fabShown = createAnimatedValue(1);
  const pill = createAnimatedValue(0);
  const pillStretch = createAnimatedValue(1);
  const bodyShown = createAnimatedValue(1);

  let fabRef: ViewRef | undefined;
  let followupTabRef: ViewRef | undefined;
  let filesTabRef: ViewRef | undefined;
  let moves = 0;
  let tabMoves = 0;
  let targetMode: PanelMode = "followup";
  let pendingFocus = false;

  const kbHeight = () => (props.keyboardHeight ? props.keyboardHeight() : keyboardFrame().height);
  const bottomInset = () => (kbHeight() > 0 ? 0 : Math.max(0, insets().bottom));
  const geom = computed(() => {
    const h = Math.max(0, (props.area().height || 844) - kbHeight());
    return drawerGeometry(h, insets().top, bottomInset());
  });

  const sheetPadLeft = () => SHEET_PAD_X + Math.max(0, insets().left);
  const sheetPadRight = () => SHEET_PAD_X + Math.max(0, insets().right);
  const sheetPadBottom = () => (kbHeight() > 0 ? space(2) : Math.max(space(4), bottomInset()));
  const tabWidth = () => {
    const avail = Math.max(CONTROL * 2, (props.area().width || 390) - sheetPadLeft() - sheetPadRight() - HEADER_BUTTONS);
    return Math.max(CONTROL, Math.min(TAB_MAX_WIDTH, Math.floor(avail / 2)));
  };
  const showTabLabels = () => tabWidth() >= 76;
  const visibleHeight = () => (shownDetent() === "expanded" ? geom().expandedHeight : geom().halfHeight);
  const bodyHeight = () => Math.max(0, visibleHeight() - 1 - HEADER_H);
  const activeTabRef = () => (mode() === "followup" ? followupTabRef : filesTabRef);

  const focusView = (el: ViewRef | undefined) => {
    if (!el) return;
    pendingFocus = false;
    el.focus();
    setAccessibilityFocus(el);
  };

  const focusActiveTab = () => {
    const el = activeTabRef();
    if (!el) {
      pendingFocus = true;
      return;
    }
    focusView(el);
  };

  // Keep resting sheet aligned only when viewport, safe-area insets, or keyboard height actually changes (never cancelling active springs).
  let prevGeom = untracked(geom);
  effect(() => {
    const g = geom();
    const changed = g.expandedHeight !== prevGeom.expandedHeight || g.halfY !== prevGeom.halfY || g.closedY !== prevGeom.closedY;
    prevGeom = g;
    if (!changed) return;
    untracked(() => {
      if (dragging()) return;
      if (!mounted() || !openTarget()) {
        sheetY.set(g.closedY);
      } else {
        sheetY.set(shownDetent() === "expanded" ? 0 : g.halfY);
      }
    });
  });

  const settleTo = (next: DrawerDetent, velocity: number) => {
    const id = ++moves;
    const g = geom();
    dragging.set(false);
    if (next === "closed") {
      openTarget.set(false);
      detent.set("closed");
      pendingFocus = false;
      if (reduceMotion()) {
        void sheetShown.timing(0, { duration: 75 }).then(() => {
          if (id !== moves) return;
          mounted.set(false);
          props.onOpenChange?.(false);
          sheetY.set(g.closedY);
          sheetShown.set(1);
          fabShown.set(1);
          focusView(fabRef);
        });
        return;
      }
      const ms = duration("sheet");
      void late(fabShown, ms);
      void land(sheetY, g.closedY, velocity).then(() => {
        if (id === moves && !openTarget()) {
          mounted.set(false);
          props.onOpenChange?.(false);
          focusView(fabRef);
        }
      });
      return;
    }

    const destY = next === "expanded" ? 0 : g.halfY;
    openTarget.set(true);
    mounted.set(true);
    detent.set(next);
    if (reduceMotion()) {
      if (next === shownDetent()) {
        sheetY.set(destY);
        fabShown.set(0);
        void sheetShown.timing(1, { duration: 75 });
        return;
      }
      void crossFade(sheetShown, () => id === moves, () => {
        shownDetent.set(next);
        sheetY.set(destY);
        fabShown.set(0);
      });
      return;
    }
    shownDetent.set(next);
    sheetShown.set(1);
    void land(sheetY, destY, velocity);
  };

  const openDrawer = () => {
    if (openTarget()) return;
    const id = ++moves;
    const g = geom();
    openTarget.set(true);
    dragging.set(false);
    detent.set("half");
    shownDetent.set("half");
    mounted.set(true);
    props.onOpenChange?.(true);
    if (reduceMotion()) {
      sheetY.set(g.halfY);
      sheetShown.set(0);
      fabShown.set(0);
      void sheetShown.timing(1, { duration: 150 }).then(() => {
        if (id === moves) focusActiveTab();
      });
      return;
    }
    sheetShown.set(1);
    sheetY.set(g.closedY);
    const ms = duration("sheet");
    void early(fabShown, ms);
    void land(sheetY, g.halfY, 0);
    focusActiveTab();
  };

  const closeDrawer = () => {
    if (!openTarget() && !mounted()) return;
    settleTo("closed", 0);
  };

  const toggleDetent = () => {
    if (!openTarget()) return;
    settleTo(detent() === "expanded" ? "half" : "expanded", 0);
  };

  const onGrab = () => {
    ++moves;
    dragging.set(true);
    sheetShown.set(1);
  };

  const onRelease = (e: PanEvent) => {
    const g = geom();
    const curY = e.value?.y ?? (detent() === "expanded" ? 0 : g.halfY);
    if (!reduceMotion() && (curY < -120 || curY > g.closedY)) {
      sheetY.set(Math.max(-120, Math.min(g.closedY, curY)));
    }
    const next: DrawerDetent = e.cancelled
      ? detent() === "expanded"
        ? "expanded"
        : "half"
      : drawerDetent(curY, e.velocity.y, g.halfY, g.closedY);
    settleTo(next, e.cancelled ? 0 : e.velocity.y);
  };

  const selectMode = (next: PanelMode) => {
    if (!openTarget() || next === targetMode) return;
    targetMode = next;
    const id = ++tabMoves;
    const target = next === "followup" ? 0 : 1;
    if (reduceMotion()) {
      pillStretch.set(1);
      void crossFade(bodyShown, () => id === tabMoves, () => {
        mode.set(next);
        pill.set(target);
      });
      return;
    }
    mode.set(next);
    bodyShown.set(1);
    void land(pill, target);
    void pillStretch.timing(1.38, { duration: 90, easing: "easeOut" }).then(() => {
      if (id === tabMoves) void land(pillStretch, 1);
    });
  };

  props.onControl?.({ isOpen: () => openTarget() || mounted(), close: closeDrawer });
  cleanup(() => {
    ++moves;
    ++tabMoves;
    props.onOpenChange?.(false);
    props.onControl?.(null);
  });

  const isFollowup = computed(() => mode() === "followup");
  const fabBottomPos = () => (props.fabBottom ? props.fabBottom() : bottomInset() + PANEL_MARGIN);

  return (
    <View testID="bottom-drawer-host" style={{ position: "absolute", top: 0, right: 0, bottom: 0, left: 0, pointerEvents: "box-none", zIndex: 20 }}>
      <View
        ref={(r) => (fabRef = r)}
        testID="panel-toggle"
        role="button"
        focusable={!openTarget()}
        accessibilityElementsHidden={openTarget()}
        accessibilityLabel={t("panel.open")}
        accessibilityState={{ expanded: openTarget() }}
        activeStyle={{ opacity: 0.75 }}
        onPress={openDrawer}
        class="bg-card"
        style={{
          position: "absolute",
          right: PANEL_MARGIN + Math.max(0, insets().right),
          bottom: fabBottomPos(),
          width: FAB_SIZE,
          height: FAB_SIZE,
          borderRadius: FAB_RADIUS,
          borderWidth: 1,
          borderColor: hairline(),
          alignItems: "center",
          justifyContent: "center",
          opacity: fabShown,
          pointerEvents: openTarget() ? "none" : "auto",
        }}
      >
        <View style={{ width: icon.box, height: icon.box, alignItems: "center", justifyContent: "center" }}>
          <Icon glyph="chat" variant="accent" size="small" label={null} />
        </View>
      </View>

      {mounted() ? (
        <View
          testID="drawer-layer"
          style={{ position: "absolute", top: 0, right: 0, bottom: 0, left: 0 }}
        >
          <View
            testID="drawer-backdrop"
            role="button"
            accessibilityLabel={t("panel.close")}
            onPress={closeDrawer}
            class="bg-foreground"
            style={{
              position: "absolute",
              top: 0,
              right: 0,
              bottom: 0,
              left: 0,
              opacity: reduceMotion()
                ? sheetShown.interpolate({ inputRange: [0, 1], outputRange: [0, 0.36], extrapolate: "clamp" })
                : sheetY.interpolate({
                    inputRange: [0, Math.max(1, geom().halfY), Math.max(2, geom().closedY)],
                    outputRange: [0.42, 0.34, 0],
                    extrapolate: "clamp",
                  }),
            }}
          />

          <View
            testID="bottom-drawer"
            class="bg-card"
            style={{
              position: "absolute",
              left: 0,
              right: 0,
              bottom: kbHeight() - OVERSCROLL,
              height: geom().expandedHeight + OVERSCROLL,
              borderTopWidth: 1,
              borderTopColor: hairline(),
              borderTopLeftRadius: SHEET_RADIUS,
              borderTopRightRadius: SHEET_RADIUS,
              overflow: "hidden",
              opacity: sheetShown,
              translate: [
                0,
                sheetY.interpolate({
                  inputRange: [-120, 0, Math.max(1, geom().closedY)],
                  outputRange: [-OVERSCROLL, 0, Math.max(1, geom().closedY)],
                  extrapolate: "clamp",
                }),
              ],
            }}
          >
            <View
              testID="drawer-handle"
              accessible={false}
              pan={{ y: sheetY }}
              panActivation={{ activeOffsetY: 6, failOffsetX: 20 }}
              onPanStart={onGrab}
              onPanEnd={onRelease}
              style={{
                height: HEADER_H,
                paddingLeft: sheetPadLeft(),
                paddingRight: sheetPadRight(),
                paddingTop: space(2),
                paddingBottom: space(2),
                gap: space(2),
              }}
            >
              <View
                testID="drawer-grabber"
                accessible
                accessibilityLabel={t("panel.grab")}
                style={{ alignItems: "center", justifyContent: "center", height: GRABBER_H }}
              >
                <View class="bg-muted-foreground" style={{ width: space(9), height: space(1), borderRadius: 2, opacity: 0.45 }} />
              </View>

              <View testID="panel-header" style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: space(2) }}>
                <View
                  testID="panel-tabs"
                  role="tablist"
                  style={{ position: "relative", flexDirection: "row", alignItems: "center", width: tabWidth() * 2, height: CONTROL }}
                >
                  <View
                    testID="panel-tab-pill"
                    class="bg-accent"
                    style={{
                      position: "absolute",
                      left: space(2),
                      bottom: 0,
                      width: Math.max(space(4), tabWidth() - space(4)),
                      height: 2,
                      borderRadius: 1,
                      translate: [pill.interpolate({ inputRange: [0, 1], outputRange: [0, tabWidth()], extrapolate: "extend" }), 0],
                      scale: [pillStretch, 1],
                      transformOrigin: "center center",
                    }}
                  />
                  <View
                    ref={(r) => {
                      followupTabRef = r;
                      if (r && pendingFocus && mode() === "followup") focusView(r);
                    }}
                    testID="panel-tab-followup"
                    role="tab"
                    focusable={openTarget()}
                    accessibilityLabel={t("panel.mode.followup")}
                    accessibilityState={{ selected: mode() === "followup" }}
                    onPress={() => selectMode("followup")}
                    style={{ width: tabWidth(), height: CONTROL, flexDirection: "row", alignItems: "center", justifyContent: "center", gap: space(1), overflow: "hidden" }}
                  >
                    <View style={{ width: icon.box, height: icon.box, alignItems: "center", justifyContent: "center", flexShrink: 0 }}>
                      <Icon glyph="chat" variant={mode() === "followup" ? "accent" : "muted"} size="small" label={null} />
                    </View>
                    {showTabLabels() ? (
                      <Text
                        class={mode() === "followup" ? "text-foreground" : "text-muted-foreground"}
                        style={{
                          flexShrink: 1,
                          minWidth: 0,
                          fontSize: type.small.size,
                          lineHeight: type.small.line,
                          fontWeight: mode() === "followup" ? type.smallStrong.weight : type.small.weight,
                          numberOfLines: 1,
                        }}
                      >
                        {t("panel.mode.followup")}
                      </Text>
                    ) : null}
                  </View>
                  <View
                    ref={(r) => {
                      filesTabRef = r;
                      if (r && pendingFocus && mode() === "files") focusView(r);
                    }}
                    testID="panel-tab-files"
                    role="tab"
                    focusable={openTarget()}
                    accessibilityLabel={t("panel.mode.files")}
                    accessibilityState={{ selected: mode() === "files" }}
                    onPress={() => selectMode("files")}
                    style={{ width: tabWidth(), height: CONTROL, flexDirection: "row", alignItems: "center", justifyContent: "center", gap: space(1), overflow: "hidden" }}
                  >
                    <View style={{ width: icon.box, height: icon.box, alignItems: "center", justifyContent: "center", flexShrink: 0 }}>
                      <Icon glyph="file" variant={mode() === "files" ? "accent" : "muted"} size="small" label={null} />
                    </View>
                    {showTabLabels() ? (
                      <Text
                        class={mode() === "files" ? "text-foreground" : "text-muted-foreground"}
                        style={{
                          flexShrink: 1,
                          minWidth: 0,
                          fontSize: type.small.size,
                          lineHeight: type.small.line,
                          fontWeight: mode() === "files" ? type.smallStrong.weight : type.small.weight,
                          numberOfLines: 1,
                        }}
                      >
                        {t("panel.mode.files")}
                      </Text>
                    ) : null}
                  </View>
                </View>

                <View style={{ flexDirection: "row", alignItems: "center", gap: space(1) }}>
                  <IconKey
                    testID="panel-size"
                    focusable={openTarget()}
                    glyph={detent() === "expanded" ? "collapse" : "expand"}
                    label={t(detent() === "expanded" ? "panel.compact" : "panel.expand")}
                    onPress={toggleDetent}
                  />
                  <IconKey
                    testID="panel-close"
                    focusable={openTarget()}
                    glyph="close"
                    label={t("panel.close")}
                    onPress={closeDrawer}
                  />
                </View>
              </View>
            </View>

            <View
              testID="panel-body"
              style={{
                height: bodyHeight(),
                paddingLeft: sheetPadLeft(),
                paddingRight: sheetPadRight(),
                paddingBottom: sheetPadBottom(),
                gap: PANEL_GAP,
                opacity: bodyShown,
              }}
            >
              {isFollowup() ? (props.followup ? props.followup() : null) : props.files ? props.files() : null}
            </View>
          </View>
        </View>
      ) : null}
    </View>
  );
}
