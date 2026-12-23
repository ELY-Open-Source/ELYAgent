import { colorScheme, platform, signal, token, View, effect, reduceMotion, type JSX, type ViewStyle } from "nsh";
import { currentWindow, isAvailable as desktopAvailable } from "nsh/desktop";
import { t } from "nsh/i18n";
import { hairline } from "../settings/controls";
import { SIDEBAR, windowLook, withOpacity, type PrefsStore } from "../settings/prefs";
import type { createSettingsNav } from "../settings/SettingsNav";
import { space } from "../ui/tokens";
import { DOCK } from "../panel/model";
import { nudge } from "../ui/motion";
import { Grip } from "./Grip";
import { WindowBar } from "./WindowBar";

/** The thread's narrowest beside the sidebar: a wide sidebar gives way to it in a small window. */
const THREAD = DOCK.thread;
/** The conversation height the composer always leaves above it. */
const FLOW_MIN = space(30);

type DesktopLayoutProps = {
  prefs: PrefsStore;
  settings: ReturnType<typeof createSettingsNav>;
  /** The width the thread and the docked panel share. */
  onRow: (width: number) => void;
  /** The panel lies over the thread's right side below its header, instead of beside it. */
  panelOver: () => boolean;
  onHide: () => void;
  sessionTree: () => JSX.Element;
  settingsSidebar: () => JSX.Element;
  settingsPane: (translucent: () => boolean) => JSX.Element;
  header: () => JSX.Element;
  flow: () => JSX.Element;
  panel: () => JSX.Element | null;
  /** The composer, given the height the thread column leaves below its header and the conversation's minimum. */
  composer: (height: () => number) => JSX.Element | null;
  dialog: () => JSX.Element;
};

/** The desktop window: bar, sidebar with the session tree or settings directory, and the thread with its docked panel or the settings page. */
export function DesktopLayout(props: DesktopLayoutProps) {
  const { prefs, settings } = props;
  const headerHeight = signal(0);
  const columnHeight = signal(0);
  if (desktopAvailable) {
    const win = currentWindow();
    effect(() => {
      win.set(windowLook(platform.os, prefs.backdrop()));
    });
  }
  const translucent = () => prefs.restored() && prefs.backdrop() !== "none";
  const rootBg = () => (translucent() ? withOpacity(token("background"), prefs.opacity()) : token("background"));
  const sidebarWash = () => (translucent() ? (colorScheme() === "dark" ? "#ffffff08" : "#00000008") : undefined);
  /** The conversation column settles in with its fade back from Settings (A54). */
  const settled = (): ViewStyle["translate"] => (reduceMotion() ? undefined : [0, nudge(settings.treeOpacity)]);
  const settingsSlotStyle = (): ViewStyle =>
    settings.open()
      ? { flex: 1, minHeight: 0, zIndex: 2, ...(settings.wanted() ? null : { pointerEvents: "none" as const }) }
      : { position: "absolute", top: 0, left: 0, right: 0, bottom: 0, zIndex: 0, pointerEvents: "none" };
  const mainWidth = signal(0);
  /** The widest the sidebar may be now: its range's top, less whatever the thread needs in this window. */
  const most = () => (mainWidth() > 0 ? Math.max(SIDEBAR.min, Math.min(SIDEBAR.max, mainWidth() - THREAD)) : SIDEBAR.max);
  const width = () => Math.min(prefs.sidebar(), most());
  const resize = (want: number) => void prefs.setSidebar(Math.min(want, most()));
  return (
    <View class="flex-1" style={{ backgroundColor: rootBg() }}>
      <WindowBar onClose={props.onHide} translucent={translucent} />
      <View testID="main" class="flex-1 flex-row" style={{ minHeight: 0 }} onLayout={(e) => mainWidth.set(e.bounds.size.width)}>
      <View
        testID="sidebar"
        style={{
          width: width(),
          position: "relative",
          zIndex: 3,
          paddingHorizontal: space(2),
          paddingVertical: space(4),
          backgroundColor: sidebarWash(),
          borderRightWidth: 1,
          borderRightColor: hairline(),
        }}
      >
        <View class="flex-1" style={{ position: "relative", minHeight: 0 }}>
          <View
            accessibilityElementsHidden={settings.open()}
            importantForAccessibility={settings.open() ? "no-hide-descendants" : "auto"}
            style={
              settings.treeParked()
                ? { display: "none" }
                : settings.open()
                  ? { position: "absolute", top: 0, left: 0, right: 0, bottom: 0, zIndex: 0, pointerEvents: "none" }
                  : { flex: 1, minHeight: 0, zIndex: 1 }
            }
          >
            {props.sessionTree()}
          </View>
          {settings.navMounted() ? (
            <View accessibilityElementsHidden={!settings.wanted()} importantForAccessibility={!settings.wanted() ? "no-hide-descendants" : "auto"} style={settingsSlotStyle()}>
              {props.settingsSidebar()}
            </View>
          ) : null}
        </View>
        <Grip testID="sidebar-resize" label={t("sidebar.resize")} edge="right" width={width} min={SIDEBAR.min} max={most} step={SIDEBAR.step} onWidth={resize} onReset={() => resize(SIDEBAR.initial)} />
      </View>
      <View testID="thread" class="flex-1" style={{ position: "relative" }}>
        {settings.navMounted() ? (
          <View accessibilityElementsHidden={!settings.wanted()} importantForAccessibility={!settings.wanted() ? "no-hide-descendants" : "auto"} style={settingsSlotStyle()}>
            {props.settingsPane(translucent)}
          </View>
        ) : null}
        <View
          class="flex-1"
          accessibilityElementsHidden={settings.wanted()}
          importantForAccessibility={settings.wanted() ? "no-hide-descendants" : "auto"}
          style={
            settings.treeParked()
              ? { display: "none" }
              : settings.open()
                ? { position: "absolute", top: 0, left: 0, right: 0, bottom: 0, zIndex: 0, pointerEvents: "none", opacity: settings.treeOpacity, translate: settled() }
                : { flex: 1, minHeight: 0, zIndex: 1, opacity: settings.treeOpacity, translate: settled(), ...(settings.wanted() ? { pointerEvents: "none" } : null) }
          }
        >
          <View testID="thread-row" class="flex-1 flex-row" style={{ position: "relative", minHeight: 0 }} onLayout={(e) => props.onRow(e.bounds.size.width)}>
            <View class="flex-1" style={{ minWidth: 0, minHeight: 0 }} onLayout={(e) => columnHeight.set(e.bounds.size.height)}>
              <View testID="thread-stage" class="flex-1" style={{ position: "relative", minHeight: 0 }}>
                <View onLayout={(e) => headerHeight.set(e.bounds.size.height)}>{props.header()}</View>
                <View class="flex-1" style={{ minHeight: 0 }}>
                  {props.flow()}
                </View>
              </View>
              {props.composer(() => Math.max(0, columnHeight() - headerHeight() - FLOW_MIN))}
            </View>
            <View class={props.panelOver() ? "bg-background" : undefined} style={props.panelOver() ? { flexDirection: "row", position: "absolute", top: headerHeight(), right: 0, bottom: 0, zIndex: 3 } : { flexDirection: "row", flexShrink: 0 }}>
              {props.panel()}
            </View>
          </View>
        </View>
      </View>
      </View>
      {props.dialog()}
    </View>
  );
}
