import {
  cleanup,
  computed,
  createAnimatedValue,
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
import { hairline, IconKey, rowFocus, rowHover } from "../settings/controls";
import { escapeLayer } from "../ui/escape";
import { Icon } from "../ui/kit";
import { crossFade, duration, NUDGE, press, rise, SETTLE, slide, tactile } from "../ui/motion";
import { icon, radius, space, type } from "../ui/tokens";
import { BORDER, CONTROL, FAB_SIZE, HEADER_BUTTONS, nextPanelSize, PANEL_GAP, PANEL_MARGIN, panelGeometry, panelPad, type PanelMode, type PanelSize } from "./model";

export type FloatPanelProps = {
  /** Available viewport size of the conversation flow container. */
  area: () => { width: number; height: number };
  /** Optional content rendered for the Follow-up mode (T31). */
  followup?: () => JSX.Element | null;
  /** Optional content rendered for the Files mode (T32). */
  files?: () => JSX.Element | null;
};

const MAX_TAB_WIDTH = 104;
const TAB_TEXT_MIN_WIDTH = 68;
const HALF_FADE = 75;

function EscapeKey(props: { onClose: () => void }) {
  escapeLayer({ close: props.onClose, text: true });
  return null;
}

/** Fixed bottom-right button that opens an opaque panel (Follow-up / Files, compact / expanded) in place: the button fades out, the panel fades and rises in (A54). */
export function FloatPanel(props: FloatPanelProps) {
  const open = signal(false);
  const openTarget = signal(false);
  const mode = signal<PanelMode>("followup");
  const size = signal<PanelSize>("compact");
  const hit = signal<"fab" | "panel">("fab");

  const shown = createAnimatedValue(1);
  const reveal = createAnimatedValue(0);
  const fabShown = createAnimatedValue(1);
  const offset = createAnimatedValue(0);
  const pill = createAnimatedValue(0);
  const bodyShown = createAnimatedValue(1);
  const bodyShift = createAnimatedValue(0);

  let fabRef: ViewRef | undefined;
  let followupTabRef: ViewRef | undefined;
  let filesTabRef: ViewRef | undefined;
  let moves = 0;
  let tabMoves = 0;
  let targetSize: PanelSize = "compact";
  let targetMode: PanelMode = "followup";

  const panelRadius = () => radius.panel;

  const openBox = () => panelGeometry(props.area(), true, size(), panelRadius());
  /** The open content's box: the open panel inside its border; the header and body size from it. */
  const contentBox = () => ({ width: openBox().width - BORDER * 2, height: openBox().height - BORDER * 2 });
  const box = () => (open() ? openBox() : panelGeometry(props.area(), false, size(), panelRadius()));
  const pad = () => panelPad(openBox().width);
  const tabWidth = () => Math.max(CONTROL, Math.min(MAX_TAB_WIDTH, Math.floor((contentBox().width - pad() * 2 - HEADER_BUTTONS) / 2)));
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
    const swap = () => {
      open.set(next);
      hit.set(next ? "panel" : "fab");
      reveal.set(next ? 1 : 0);
      fabShown.set(next ? 0 : 1);
      focusView(next ? activeTabRef() : fabRef);
    };
    if (reduceMotion()) {
      offset.set(0);
      void crossFade(shown, () => id === moves, swap);
      return;
    }
    const ms = duration("sheet");
    if (next) {
      swap();
      shown.set(0);
      offset.set(NUDGE);
      void rise(shown, offset, ms);
      return;
    }
    const half = duration("indicator");
    void slide(offset, NUDGE, half);
    void slide(shown, 0, half).then(({ finished }) => {
      if (!finished || id !== moves) return;
      swap();
      offset.set(0);
      void slide(shown, 1, half);
    });
  };

  const toggleSize = () => {
    if (!open() || !openTarget()) return;
    const next = nextPanelSize(targetSize);
    targetSize = next;
    const id = ++moves;
    if (reduceMotion()) {
      void crossFade(shown, () => id === moves, () => size.set(next));
      return;
    }
    const half = duration("indicator");
    void slide(offset, NUDGE, half);
    void slide(shown, 0, half).then(({ finished }) => {
      if (!finished || id !== moves) return;
      size.set(next);
      void rise(shown, offset, half);
    });
  };

  const selectMode = (next: PanelMode) => {
    if (!open() || !openTarget() || next === targetMode) return;
    targetMode = next;
    const id = ++tabMoves;
    const target = next === "followup" ? 0 : 1;

    if (reduceMotion()) {
      bodyShift.set(0);
      if (next === mode()) {
        void bodyShown.timing(1, { duration: HALF_FADE });
        return;
      }
      void crossFade(bodyShown, () => id === tabMoves, () => {
        mode.set(next);
        pill.set(target);
      });
      return;
    }

    const dir = next === "files" ? 1 : -1;
    const ms = duration("indicator");
    mode.set(next);
    bodyShift.set(dir * NUDGE);
    bodyShown.set(0);
    void slide(bodyShift, 0, ms);
    void slide(bodyShown, 1, ms);
    void slide(pill, target, ms);
  };

  cleanup(() => {
    ++moves;
    ++tabMoves;
  });

  const isFollowup = computed(() => mode() === "followup");
  return (
    <View
      testID="float-anchor"
      style={{ position: "absolute", top: 0, right: 0, bottom: 0, left: 0, pointerEvents: "box-none" }}
    >
      {openTarget() ? <EscapeKey onClose={() => setOpen(false)} /> : null}
      <View
        testID="float-panel"
        class="bg-card"
        style={{
          borderWidth: BORDER,
          borderColor: hairline(),
          position: "absolute",
          right: PANEL_MARGIN,
          bottom: PANEL_MARGIN,
          width: box().width,
          height: box().height,
          borderRadius: box().radius,
          overflow: "hidden",
          zIndex: 3,
          opacity: shown,
          transformOrigin: "100% 100%",
          translate: [0, offset],
          scale: offset.interpolate({ inputRange: [0, NUDGE], outputRange: [1, SETTLE] }),
        }}
      >
        <View
          style={{
            position: "absolute",
            right: 0,
            bottom: 0,
            width: FAB_SIZE - BORDER * 2,
            height: FAB_SIZE - BORDER * 2,
            opacity: fabShown,
            pointerEvents: hit() === "fab" ? "auto" : "none",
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
            activeStyle={open() ? undefined : press()}
            focusVisibleStyle={open() ? undefined : { backgroundColor: token("muted") }}
            onPress={() => setOpen(!openTarget())}
            style={{
              width: "100%",
              height: "100%",
              alignItems: "center",
              justifyContent: "center",
              ...tactile("background-color, opacity, transform"),
            }}
          >
            <View style={{ width: icon.box, height: icon.box, alignItems: "center", justifyContent: "center" }}>
              <Icon glyph="chat" variant="accent" size="small" label={null} />
            </View>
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
            width: contentBox().width,
            height: contentBox().height,
            padding: pad(),
            gap: PANEL_GAP,
            opacity: !open() ? 0 : reveal,
            pointerEvents: hit() === "panel" ? "auto" : "none",
          }}
        >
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
                }}
              />
              <View
                ref={(r) => (followupTabRef = r)}
                testID="panel-tab-followup"
                role="tab"
                focusable={open()}
                accessibilityLabel={t("panel.mode.followup")}
                accessibilityState={{ selected: mode() === "followup" }}
                hoverStyle={mode() === "followup" ? undefined : { backgroundColor: rowHover() }}
                activeStyle={{ opacity: 0.78 }}
                focusVisibleStyle={{ backgroundColor: rowFocus() }}
                onPress={() => selectMode("followup")}
                style={{
                  width: tabWidth(),
                  height: CONTROL,
                  borderRadius: radius.control,
                  flexDirection: "row",
                  alignItems: "center",
                  justifyContent: "center",
                  gap: space(1),
                  ...tactile("background-color, opacity"),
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
                hoverStyle={mode() === "files" ? undefined : { backgroundColor: rowHover() }}
                activeStyle={{ opacity: 0.78 }}
                focusVisibleStyle={{ backgroundColor: rowFocus() }}
                onPress={() => selectMode("files")}
                style={{
                  width: tabWidth(),
                  height: CONTROL,
                  borderRadius: radius.control,
                  flexDirection: "row",
                  alignItems: "center",
                  justifyContent: "center",
                  gap: space(1),
                  ...tactile("background-color, opacity"),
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
              <IconKey
                testID="panel-size"
                focusable={open()}
                glyph={size() === "expanded" ? "collapse" : "expand"}
                label={t(size() === "expanded" ? "panel.compact" : "panel.expand")}
                onPress={toggleSize}
              />
              <IconKey
                testID="panel-close"
                focusable={open()}
                glyph="close"
                label={t("panel.close")}
                onPress={() => setOpen(false)}
              />
            </View>
          </View>
          <View testID="panel-body" class="flex-1" style={{ minHeight: 0, opacity: bodyShown, translate: [bodyShift, 0] }}>
            {open() ? (isFollowup() ? (props.followup ? props.followup() : null) : (props.files ? props.files() : null)) : null}
          </View>
        </View>
      </View>
    </View>
  );
}
