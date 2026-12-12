import {
  cleanup,
  computed,
  createAnimatedValue,
  keymap,
  platform,
  reduceMotion,
  setAccessibilityFocus,
  signal,
  Text,
  token,
  View,
  type JSX,
  type ViewRef,
} from "nsh";
import { t } from "nsh/i18n";
import { Icon, IconButton } from "../ui/kit";
import { Liquid } from "../ui/liquid";
import { bounce, BOUNCE_CSS, crossFade, duration, early, land, late } from "../ui/motion";
import { icon, space, type } from "../ui/tokens";
import { FAB_SIZE, nextPanelSize, PANEL_MARGIN, panelGeometry, type PanelMode, type PanelSize } from "./model";

export type FloatPanelProps = {
  /** Available viewport size of the conversation flow container. */
  area: () => { width: number; height: number };
  /** Optional content rendered for the Follow-up mode (T31). */
  followup?: () => JSX.Element | null;
  /** Optional content rendered for the Files mode (T32). */
  files?: () => JSX.Element | null;
  /** True while an outer view (e.g. Settings) hides this pane, suspending global Escape handling. */
  suspended?: () => boolean;
};

const MAX_TAB_WIDTH = 104;
const TAB_TEXT_MIN_WIDTH = 68;
const TAB_HEIGHT = space(8);
/** Horizontal budget reserved in the panel header for the action buttons and gap. */
const HEADER_BUTTONS = space(8) * 2 + space(1) + space(2);
const LIQUID_BRIDGE = { r1: 8, r2: 5, reach: 48, width: 68, height: 22 } as const;

function EscapeKey(props: { onClose: () => void }) {
  keymap.bind({ escape: props.onClose });
  return null;
}

/** Fixed bottom-right button that liquid-morphs into an opaque panel (Follow-up / Files, compact / expanded) with metaball adhesion and spring bounce. */
export function FloatPanel(props: FloatPanelProps) {
  const open = signal(false);
  const openTarget = signal(false);
  const mode = signal<PanelMode>("followup");
  const size = signal<PanelSize>("compact");
  const lifted = signal(false);
  const bridging = signal(false);
  const hit = signal<"fab" | "panel">("fab");
  const morphMs = signal(duration("sheet"));

  const shown = createAnimatedValue(1);
  const reveal = createAnimatedValue(0);
  const fabShown = createAnimatedValue(1);
  const neck = createAnimatedValue(0);
  const bridgeShown = createAnimatedValue(0);
  const pill = createAnimatedValue(0);
  const pillStretch = createAnimatedValue(1);
  const bodyShown = createAnimatedValue(1);

  let shellRef: ViewRef | undefined;
  let fabRef: ViewRef | undefined;
  let followupTabRef: ViewRef | undefined;
  let filesTabRef: ViewRef | undefined;
  let moves = 0;
  let bridgeMoves = 0;
  let tabMoves = 0;
  let targetSize: PanelSize = "compact";
  let targetMode: PanelMode = "followup";
  let settleTimer: ReturnType<typeof setTimeout> | undefined;

  const panelRadius = () => {
    const raw = token("radius");
    return typeof raw === "number" ? raw : space(2);
  };

  const openBox = () => panelGeometry(props.area(), true, size(), panelRadius());
  const box = () => (open() ? openBox() : panelGeometry(props.area(), false, size(), panelRadius()));
  const panelPad = () => (openBox().width < 260 ? space(3) : platform.desktop ? space(4) : space(5));
  const tabWidth = () => Math.max(space(8), Math.min(MAX_TAB_WIDTH, Math.floor((openBox().width - panelPad() * 2 - HEADER_BUTTONS) / 2)));
  const showTabText = () => tabWidth() >= TAB_TEXT_MIN_WIDTH;
  const activeTabRef = () => (mode() === "followup" ? followupTabRef : filesTabRef);

  const focusView = (el: ViewRef | undefined) => {
    if (!el) return;
    el.focus();
    setAccessibilityFocus(el);
  };

  const setOpen = (next: boolean) => {
    if (next === openTarget()) return;
    openTarget.set(next);
    const id = ++moves;
    targetSize = size();
    clearTimeout(settleTimer);
    const ms = duration("sheet");

    if (reduceMotion()) {
      ++bridgeMoves;
      bridging.set(false);
      lifted.set(false);
      neck.set(0);
      bridgeShown.set(0);
      void crossFade(shown, () => id === moves, () => {
        open.set(next);
        hit.set(next ? "panel" : "fab");
        reveal.set(next ? 1 : 0);
        fabShown.set(next ? 0 : 1);
        focusView(next ? activeTabRef() : fabRef);
      });
      return;
    }

    const bid = ++bridgeMoves;
    morphMs.set(ms);
    shown.set(1);
    lifted.set(true);
    bridging.set(true);
    shellRef?.animateLayout(bounce(ms));
    open.set(next);
    settleTimer = setTimeout(() => {
      if (id === moves) lifted.set(false);
    }, ms);
    bridgeShown.set(1);
    void bridgeShown.timing(0, { delay: Math.round(ms * 0.45), duration: Math.round(ms * 0.5), easing: "easeOut" }).then(() => {
      if (bid === bridgeMoves) bridging.set(false);
    });
    if (next) {
      reveal.set(0);
      const handoff = early(fabShown, ms);
      if (hit() === "fab") {
        void handoff.then(() => {
          if (id === moves) hit.set("panel");
        });
      }
      void late(reveal, ms);
      void land(neck, LIQUID_BRIDGE.reach);
      focusView(activeTabRef());
    } else {
      const handoff = early(reveal, ms);
      if (hit() === "panel") {
        void handoff.then(() => {
          if (id === moves) hit.set("fab");
        });
      }
      void late(fabShown, ms);
      void land(neck, 0);
      focusView(fabRef);
    }
  };

  const toggleSize = () => {
    if (!open() || !openTarget()) return;
    const next = nextPanelSize(targetSize);
    targetSize = next;
    const id = ++moves;
    clearTimeout(settleTimer);
    if (reduceMotion()) {
      ++bridgeMoves;
      bridging.set(false);
      neck.set(0);
      bridgeShown.set(0);
      void crossFade(shown, () => id === moves, () => size.set(next));
      return;
    }
    const ms = duration("sheet");
    morphMs.set(ms);
    shown.set(1);
    lifted.set(true);
    shellRef?.animateLayout(bounce(ms));
    size.set(next);
    settleTimer = setTimeout(() => {
      if (id === moves) lifted.set(false);
    }, ms);
  };

  const selectMode = (next: PanelMode) => {
    if (!open() || !openTarget() || next === targetMode) return;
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

  cleanup(() => {
    ++moves;
    ++bridgeMoves;
    ++tabMoves;
    clearTimeout(settleTimer);
  });

  const isFollowup = computed(() => mode() === "followup");
  const showBody = computed(() => open() || lifted());

  return (
    <View
      testID="float-anchor"
      style={{ position: "absolute", top: 0, right: 0, bottom: 0, left: 0, pointerEvents: "box-none" }}
    >
      {openTarget() && !props.suspended?.() ? <EscapeKey onClose={() => setOpen(false)} /> : null}
      {bridging() && !reduceMotion() ? (
        <View
          testID="float-liquid-bridge"
          accessibilityElementsHidden={true}
          importantForAccessibility="no-hide-descendants"
          style={{
            position: "absolute",
            right: PANEL_MARGIN + FAB_SIZE / 2 - (LIQUID_BRIDGE.width - LIQUID_BRIDGE.r1),
            bottom: PANEL_MARGIN + FAB_SIZE / 2 - LIQUID_BRIDGE.height / 2,
            zIndex: 5,
            rotate: "-135deg",
            transformOrigin: `${LIQUID_BRIDGE.r1}px ${LIQUID_BRIDGE.height / 2}px`,
            opacity: bridgeShown,
            pointerEvents: "none",
          }}
        >
          <Liquid {...LIQUID_BRIDGE} at={neck} />
        </View>
      ) : null}
      <View
        ref={(r) => (shellRef = r)}
        testID="float-panel"
        class="bg-card border border-border"
        style={{
          position: "absolute",
          right: PANEL_MARGIN,
          bottom: PANEL_MARGIN,
          width: box().width,
          height: box().height,
          borderRadius: box().radius,
          transitionProperty: reduceMotion() ? "none" : "border-radius",
          transitionDuration: morphMs(),
          transitionTimingFunction: BOUNCE_CSS,
          overflow: "hidden",
          zIndex: lifted() ? 4 : 3,
          opacity: shown,
        }}
      >
        <View
          ref={(r) => (fabRef = r)}
          testID="panel-toggle"
          role="button"
          focusable={!open()}
          accessibilityElementsHidden={open()}
          accessibilityLabel={t("panel.open")}
          accessibilityState={{ expanded: open() }}
          hoverStyle={open() ? undefined : { backgroundColor: token("muted") }}
          focusVisibleStyle={open() ? undefined : { backgroundColor: token("muted") }}
          onPress={() => setOpen(!openTarget())}
          style={{
            position: "absolute",
            right: 0,
            bottom: 0,
            width: FAB_SIZE,
            height: FAB_SIZE,
            alignItems: "center",
            justifyContent: "center",
            opacity: fabShown,
            pointerEvents: hit() === "fab" ? "auto" : "none",
          }}
        >
          <View style={{ width: icon.box, height: icon.box, alignItems: "center", justifyContent: "center" }}>
            <Icon glyph="chat" variant="accent" size="small" label={null} />
          </View>
        </View>
        <View
          testID="panel-content"
          accessibilityElementsHidden={!open()}
          importantForAccessibility={open() ? "yes" : "no-hide-descendants"}
          style={{
            position: "absolute",
            top: 0,
            left: 0,
            width: openBox().width,
            height: openBox().height,
            padding: panelPad(),
            gap: platform.desktop ? space(3) : space(4),
            opacity: !open() && !lifted() ? 0 : reveal,
            pointerEvents: hit() === "panel" ? "auto" : "none",
          }}
        >
          <View testID="panel-header" style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: space(2) }}>
            <View
              testID="panel-tabs"
              role="tablist"
              style={{ position: "relative", flexDirection: "row", alignItems: "center", width: tabWidth() * 2, height: TAB_HEIGHT }}
            >
              <View
                testID="panel-tab-pill"
                class="bg-primary"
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
                ref={(r) => (followupTabRef = r)}
                testID="panel-tab-followup"
                role="tab"
                focusable={open()}
                accessibilityLabel={t("panel.mode.followup")}
                accessibilityState={{ selected: mode() === "followup" }}
                onPress={() => selectMode("followup")}
                style={{
                  width: tabWidth(),
                  height: TAB_HEIGHT,
                  flexDirection: "row",
                  alignItems: "center",
                  justifyContent: "center",
                  gap: space(1),
                }}
              >
                <View style={{ width: icon.box, height: icon.box, alignItems: "center", justifyContent: "center" }}>
                  <Icon glyph="chat" variant={mode() === "followup" ? "accent" : "muted"} size="small" label={null} />
                </View>
                {showTabText() ? (
                  <Text
                    class={mode() === "followup" ? "text-foreground" : "text-muted-foreground"}
                    style={{ fontSize: type.small.size, lineHeight: type.small.line, fontWeight: mode() === "followup" ? type.smallStrong.weight : type.small.weight, numberOfLines: 1 }}
                  >
                    {t("panel.mode.followup")}
                  </Text>
                ) : null}
              </View>
              <View
                ref={(r) => (filesTabRef = r)}
                testID="panel-tab-files"
                role="tab"
                focusable={open()}
                accessibilityLabel={t("panel.mode.files")}
                accessibilityState={{ selected: mode() === "files" }}
                onPress={() => selectMode("files")}
                style={{
                  width: tabWidth(),
                  height: TAB_HEIGHT,
                  flexDirection: "row",
                  alignItems: "center",
                  justifyContent: "center",
                  gap: space(1),
                }}
              >
                <View style={{ width: icon.box, height: icon.box, alignItems: "center", justifyContent: "center" }}>
                  <Icon glyph="file" variant={mode() === "files" ? "accent" : "muted"} size="small" label={null} />
                </View>
                {showTabText() ? (
                  <Text
                    class={mode() === "files" ? "text-foreground" : "text-muted-foreground"}
                    style={{ fontSize: type.small.size, lineHeight: type.small.line, fontWeight: mode() === "files" ? type.smallStrong.weight : type.small.weight, numberOfLines: 1 }}
                  >
                    {t("panel.mode.files")}
                  </Text>
                ) : null}
              </View>
            </View>
            <View style={{ flexDirection: "row", alignItems: "center", gap: space(1) }}>
              <IconButton
                testID="panel-size"
                focusable={open()}
                glyph={size() === "expanded" ? "collapse" : "expand"}
                label={t(size() === "expanded" ? "panel.compact" : "panel.expand")}
                variant="quiet"
                size="small"
                onPress={toggleSize}
              />
              <IconButton
                testID="panel-close"
                focusable={open()}
                glyph="close"
                label={t("panel.close")}
                variant="quiet"
                size="small"
                onPress={() => setOpen(false)}
              />
            </View>
          </View>
          <View testID="panel-body" class="flex-1" style={{ minHeight: 0, opacity: bodyShown }}>
            {showBody() ? (isFollowup() ? (props.followup ? props.followup() : null) : (props.files ? props.files() : null)) : null}
          </View>
        </View>
      </View>
    </View>
  );
}
