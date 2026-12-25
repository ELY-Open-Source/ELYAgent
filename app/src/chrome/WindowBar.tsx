import { colorScheme, effect, platform, signal, Text, token, View, type WindowControl } from "nsh";
import { currentWindow, type WindowRef } from "nsh/desktop";
import { t } from "nsh/i18n";
import type { IconGlyph } from "ely/ui";
import { hairline, IconKey } from "../settings/controls";
import { Icon } from "../ui/kit";
import type { History } from "./history";
import { tactile } from "../ui/motion";
import { space, type } from "../ui/tokens";

/** Height of the custom desktop titlebar (points, aligned to the 4 px grid). */
export const WINDOW_BAR_H = 36;
const CAPTION_W = 46;
const MARK_SIZE = 14;
const LED_SIZE = 4;

export type WindowBarProps = {
  /** Called when the close key is activated via keyboard or headless press (Windows hides to tray). */
  onClose: () => void;
  /** Optional window ref override for isolated tests; defaults to `currentWindow()`. */
  win?: WindowRef;
  /** The key that folds the sidebar away and brings it back. */
  sidebar?: { can: () => boolean; toggle: () => void };
  /** The keys that go back and forward through the places seen. */
  history?: History;
  /** True while desktop window backdrop blur is active so the parent translucent canvas shows through. */
  translucent?: () => boolean;
};

type CaptionKeyProps = {
  testID: string;
  control: WindowControl;
  glyph: () => IconGlyph;
  label: () => string;
  focused: () => boolean;
  onPress: () => void;
};

function CaptionKey(props: CaptionKeyProps) {
  const hovered = signal(false);
  const close = props.control === "close";
  effect(() => {
    if (!props.focused()) hovered.set(false);
  });
  const idleHover = () => (colorScheme() === "dark" ? `${token("foreground").slice(0, 7)}14` : `${token("muted").slice(0, 7)}99`);
  const textClass = () => (close && hovered() ? "text-accent-foreground" : props.focused() ? "text-foreground" : "text-muted-foreground");

  return (
    <View
      testID={props.testID}
      role="button"
      focusable
      accessibilityLabel={props.label()}
      onPress={() => {
        hovered.set(false);
        props.onPress();
      }}
      onMouseEnter={() => hovered.set(true)}
      onMouseLeave={() => hovered.set(false)}
      activeStyle={{ opacity: 0.78 }}
      focusVisibleStyle={{ outlineWidth: 2, outlineStyle: "solid", outlineColor: token("ring"), outlineOffset: -2 }}
      class={textClass()}
      style={{
        width: CAPTION_W,
        height: "100%",
        alignItems: "center",
        justifyContent: "center",
        backgroundColor: hovered() ? (close ? token("accent") : idleHover()) : undefined,
        ...tactile("background-color, opacity"),
      }}
    >
      <View
        desktop={{ windowControl: props.control }}
        style={{ width: "100%", height: "100%", alignItems: "center", justifyContent: "center" }}
      >
        <Icon glyph={props.glyph()} size="small" variant="current" label={null} />
      </View>
    </View>
  );
}

/** Orthographic desktop titlebar: native drag region, ELY machined mark with unfocused ink dim, Windows caption keys, and macOS/Linux system-button inset clearance. */
export function WindowBar(props: WindowBarProps) {
  const win = props.win ?? currentWindow();
  const showControls = platform.os === "windows";
  const focused = () => win.state()?.focused ?? true;
  const maxed = () => {
    const mode = win.state()?.mode;
    return mode === "maximized" || mode === "fullScreen";
  };
  const insets = () => win.titleBar();
  const height = () => Math.max(WINDOW_BAR_H, insets().height);
  const padLeft = () => (insets().left > 0 ? insets().left + space(2) : space(3));
  const padRight = () => (showControls ? 0 : insets().right > 0 ? insets().right + space(2) : space(3));
  const ink = () => (focused() ? token("foreground") : token("muted-foreground"));

  return (
    <View
      testID="window-bar"
      style={{
        height: height(),
        flexDirection: "row",
        alignItems: "center",
        backgroundColor: props.translucent?.() ? undefined : token("background"),
        borderBottomWidth: 1,
        borderBottomColor: hairline(),
        flexShrink: 0,
      }}
    >
      <View
        testID="window-drag"
        accessibilityLabel={t("app.name")}
        desktop={{ windowDrag: true }}
        style={{
          flex: 1,
          minWidth: 0,
          height: "100%",
          flexDirection: "row",
          alignItems: "center",
          gap: space(2),
          paddingLeft: padLeft(),
          paddingRight: padRight(),
        }}
      >
        {props.sidebar ? <IconKey testID="sidebar-toggle" glyph="panelLeft" label={t("command.sidebar")} disabled={!props.sidebar.can()} onPress={props.sidebar.toggle} /> : null}
        {props.history ? (
          <View style={{ flexDirection: "row" }}>
            <IconKey testID="history-back" glyph="arrowLeft" label={t("history.back")} disabled={!props.history.can(-1)} onPress={() => props.history!.step(-1)} />
            <IconKey testID="history-forward" glyph="arrowRight" label={t("history.forward")} disabled={!props.history.can(1)} onPress={() => props.history!.step(1)} />
          </View>
        ) : null}
        <View
          accessibilityElementsHidden
          importantForAccessibility="no-hide-descendants"
          style={{
            width: MARK_SIZE,
            height: MARK_SIZE,
            borderWidth: 1.5,
            borderColor: ink(),
            borderRadius: 2,
            alignItems: "flex-end",
            justifyContent: "flex-end",
            padding: 2,
            ...tactile("border-color"),
          }}
        >
          <View
            style={{
              width: LED_SIZE,
              height: LED_SIZE,
              borderRadius: 1,
              backgroundColor: focused() ? token("accent") : token("ely-led-off"),
              ...tactile("background-color"),
            }}
          />
        </View>
        <Text
          testID="window-title"
          class={focused() ? "text-foreground" : "text-muted-foreground"}
          style={{
            flex: 1,
            minWidth: 0,
            fontSize: type.smallStrong.size,
            lineHeight: type.smallStrong.line,
            fontWeight: type.smallStrong.weight,
            letterSpacing: 1.2,
            textTransform: "uppercase",
            numberOfLines: 1,
          }}
        >
          {t("app.name")}
        </Text>
      </View>

      {showControls ? (
        <View testID="window-controls" role="toolbar" style={{ flexDirection: "row", alignItems: "stretch", height: "100%", flexShrink: 0 }}>
          <CaptionKey
            testID="window-minimize"
            control="minimize"
            glyph={() => "minus"}
            label={() => t("window.minimize")}
            focused={focused}
            onPress={() => win.minimize()}
          />
          <CaptionKey
            testID="window-maximize"
            control="maximize"
            glyph={() => (maxed() ? "restore" : "maximize")}
            label={() => t(maxed() ? "window.restore" : "window.maximize")}
            focused={focused}
            onPress={() => win.setMode(maxed() ? "normal" : "maximized")}
          />
          <CaptionKey
            testID="window-close"
            control="close"
            glyph={() => "close"}
            label={() => t("window.close")}
            focused={focused}
            onPress={props.onClose}
          />
        </View>
      ) : null}
    </View>
  );
}
