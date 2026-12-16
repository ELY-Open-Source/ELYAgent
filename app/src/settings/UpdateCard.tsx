import { effect, Text, View } from "nsh";
import { t } from "nsh/i18n";
import type { UpdateCheck } from "../net/update";
import { space, type } from "../ui/tokens";
import { ActionKey, SettingsGroup } from "./controls";

/** Version card: checks once when shown while the local Core is online; the download opens the release page. */
export function UpdateCard(props: { update: UpdateCheck }) {
  const u = props.update;
  effect(() => {
    if (u.online() && u.state() === null) u.check();
  });
  const st = () => u.state();
  const done = () => {
    const s = st();
    return s?.kind === "done" ? s : null;
  };
  const offered = () => (u.online() ? done()?.release.newer === true : false);
  const note = () => {
    const s = st();
    if (!u.online()) return t("settings.update.offline");
    if (s === null || s.kind === "checking") return t("settings.update.checking");
    if (s.kind === "failed") return t("settings.update.failed", { reason: s.reason });
    return s.release.newer ? t("settings.update.available", { version: s.release.latest }) : t("settings.update.latest");
  };
  const small = { fontSize: type.small.size, lineHeight: type.small.line } as const;
  return (
    <SettingsGroup testID="settings-update">
      <View style={{ paddingHorizontal: space(4), paddingVertical: space(2), minHeight: space(11), flexDirection: "row", alignItems: "center", gap: space(4) }}>
        <View style={{ flex: 1, minWidth: 0, gap: space(1) }}>
          <Text class="text-foreground" style={{ fontSize: type.body.size, lineHeight: type.body.line, fontWeight: type.bodyStrong.weight }}>
            {t("settings.update")}
          </Text>
          {done() ? (
            <Text testID="settings-update-current" class="text-muted-foreground" style={small}>
              {t("settings.update.current", { version: done()!.release.current })}
            </Text>
          ) : null}
          <Text testID="settings-update-note" class={u.online() && st()?.kind === "failed" ? "text-destructive" : offered() ? "text-accent" : "text-muted-foreground"} style={small}>
            {note()}
          </Text>
          {u.online() && done()?.openFailed ? (
            <Text testID="settings-update-open-failed" class="text-destructive" style={small}>
              {t("connection.error.open_url")}
            </Text>
          ) : null}
        </View>
        {offered() ? <ActionKey testID="settings-update-download" variant="primary" label={t("settings.update.download")} onPress={u.download} /> : null}
        <ActionKey testID="settings-update-check" label={t("settings.update.check")} disabled={!u.online() || st()?.kind === "checking"} onPress={u.check} />
      </View>
    </SettingsGroup>
  );
}
