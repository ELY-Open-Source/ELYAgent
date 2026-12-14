import { colorScheme, platform, Text, token, View } from "nsh";
import { t } from "nsh/i18n";
import { Slider } from "../ui/kit";
import { tactile } from "../ui/motion";
import { dim, space, type } from "../ui/tokens";
import { SegmentedPill, SettingsGroup, SettingsRow, ToggleSwitch, type SegmentedOption } from "./controls";
import { MAX_OPACITY, MIN_OPACITY, type PrefsStore, type WindowBackdrop } from "./prefs";

export type BackdropCardProps = {
  prefs: PrefsStore;
};

const WINDOWS_OPTIONS: readonly SegmentedOption<WindowBackdrop>[] = [
  { id: "none", testID: "backdrop-none", label: () => t("settings.appearance.blur.off") },
  { id: "window", testID: "backdrop-mica", label: () => t("settings.appearance.blur.mica") },
  { id: "sidebar", testID: "backdrop-mica-alt", label: () => t("settings.appearance.blur.mica_alt") },
  { id: "popover", testID: "backdrop-acrylic", label: () => t("settings.appearance.blur.acrylic") },
];

const MACOS_OPTIONS: readonly SegmentedOption<WindowBackdrop>[] = [
  { id: "none", testID: "backdrop-none", label: () => t("settings.appearance.blur.off") },
  { id: "window", testID: "backdrop-window", label: () => t("settings.appearance.blur.window") },
  { id: "sidebar", testID: "backdrop-sidebar", label: () => t("settings.appearance.blur.sidebar") },
  { id: "hud", testID: "backdrop-hud", label: () => t("settings.appearance.blur.hud") },
];

function scalarValue(v: number | [number, number]): number {
  return Array.isArray(v) ? v[0] : v;
}

/** Desktop appearance card for Windows (Mica/Mica Alt/Acrylic), macOS vibrancy, and Linux compositor blur + live opacity slider. */
export function BackdropCard(props: BackdropCardProps) {
  const os = props.prefs.os;
  if (os !== "windows" && os !== "macos" && os !== "linux") return null;

  const active = () => props.prefs.backdrop() !== "none";
  const railBg = () => (colorScheme() === "dark" ? token("background") : token("muted"));

  return (
    <View testID="settings-backdrop" style={{ gap: space(2) }}>
      <SettingsGroup>
        <View
          style={{
            paddingHorizontal: space(4),
            paddingVertical: platform.desktop ? space(2) : space(3),
            minHeight: platform.desktop ? space(11) : space(13),
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
            flexWrap: "wrap",
            gap: space(3),
          }}
        >
          <Text
            class="text-foreground"
            style={{
              flexShrink: 1,
              minWidth: 0,
              fontSize: type.body.size,
              lineHeight: type.body.line,
              fontWeight: type.bodyStrong.weight,
            }}
          >
            {t("settings.appearance.blur")}
          </Text>

          {os === "linux" ? (
            <ToggleSwitch
              testID="settings-backdrop-toggle"
              accessibilityLabel={t("settings.appearance.blur")}
              checked={active}
              onChange={(on) => void props.prefs.setBackdrop(on ? "window" : "none")}
            />
          ) : (
            <SegmentedPill
              indicatorTestID="settings-backdrop-pill"
              items={os === "windows" ? WINDOWS_OPTIONS : MACOS_OPTIONS}
              value={props.prefs.backdrop}
              onChange={(next) => void props.prefs.setBackdrop(next)}
            />
          )}
        </View>

        <SettingsRow testID="settings-opacity-row" label={t("settings.appearance.opacity")}>
          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
              gap: space(3),
              width: 208,
              maxWidth: "100%",
              opacity: active() ? 1 : dim,
              ...tactile("opacity"),
            }}
          >
            <Slider
              testID="settings-opacity-slider"
              accessibilityLabel={t("settings.appearance.opacity")}
              min={MIN_OPACITY}
              max={MAX_OPACITY}
              step={1}
              value={props.prefs.opacity()}
              disabled={!active()}
              onChange={(e) => props.prefs.previewOpacity(scalarValue(e.value))}
              onChangeEnd={(e) => void props.prefs.setOpacity(scalarValue(e.value))}
              style={{ flex: 1, minWidth: 120 }}
              trackStyle={{ height: space(6), justifyContent: "center" }}
              indicatorStyle={{ height: 4, borderRadius: 2, backgroundColor: railBg() }}
              rangeStyle={{ borderRadius: 2, backgroundColor: active() ? token("accent") : token("ely-disabled") }}
              thumbStyle={{
                width: 14,
                height: 14,
                borderRadius: 7,
                backgroundColor: token("foreground"),
                borderWidth: 2,
                borderColor: token("card"),
              }}
            />
            <Text
              testID="settings-opacity-value"
              class={active() ? "text-foreground" : "text-muted-foreground"}
              style={{
                width: 38,
                textAlign: "right",
                fontSize: type.small.size,
                lineHeight: type.small.line,
                fontWeight: type.smallStrong.weight,
                fontVariant: ["tabular-nums"],
              }}
            >
              {`${props.prefs.opacity()}%`}
            </Text>
          </View>
        </SettingsRow>
      </SettingsGroup>

      {os === "linux" ? (
        <Text
          testID="settings-backdrop-linux-hint"
          class="text-muted-foreground"
          style={{
            paddingHorizontal: space(1),
            fontSize: type.small.size,
            lineHeight: type.small.line,
          }}
        >
          {t("settings.appearance.blur.linux_hint")}
        </Text>
      ) : null}
    </View>
  );
}
