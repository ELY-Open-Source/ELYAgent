import { effect, Text, View } from "nsh";
import { t } from "nsh/i18n";
import type { UpdateState, Updates } from "../net/update";
import { space, type } from "../ui/tokens";
import { ActionKey, SettingsGroup } from "./controls";

function note(s: UpdateState | null, online: boolean, busy: boolean): string {
  if (!online) return t("settings.update.offline");
  if (s === null || s.kind === "checking") return t("settings.update.checking");
  switch (s.kind) {
    case "latest":
      return t("settings.update.latest");
    case "available":
      return t("settings.update.available", { version: s.offer.version });
    case "downloading":
      return s.total ? t("settings.update.downloading", { percent: String(Math.floor((s.received / s.total) * 100)) }) : t("settings.update.downloading_plain");
    case "ready":
      return busy ? t("settings.update.busy", { version: s.offer.version }) : t("settings.update.ready", { version: s.offer.version });
    case "installing":
      return t("settings.update.installing", { version: s.offer.version });
    case "scheduled":
      return t("settings.update.scheduled", { version: s.offer.version });
    case "failed":
      return s.offer ? t("settings.update.install_failed", { reason: s.reason }) : t("settings.update.failed", { reason: s.reason });
  }
}

/** Version card: checks once when shown; downloads and installs where the app can replace itself, else opens the download page. */
export function UpdateCard(props: { update: Updates }) {
  const u = props.update;
  effect(() => {
    if (u.online() && u.state() === null) u.check();
  });
  const st = () => (u.online() ? u.state() : null);
  const offer = () => {
    const s = st();
    return s && s.kind !== "checking" && s.kind !== "latest" ? s.offer : null;
  };
  const primary = () => {
    const s = st();
    if (s?.kind === "available") return { id: "settings-update-download", label: t(s.offer.install ? "settings.update.fetch" : "settings.update.download"), press: u.get };
    if (s?.kind === "ready") return { id: "settings-update-install", label: t(u.busy() ? "settings.update.on_quit" : "settings.update.restart"), press: u.install };
    if (s?.kind === "scheduled" && !u.busy()) return { id: "settings-update-install", label: t("settings.update.restart"), press: u.install };
    return null;
  };
  const working = () => u.pending() || ["checking", "downloading", "installing", "scheduled"].includes(st()?.kind ?? "");
  const tone = () => (st()?.kind === "failed" ? "text-destructive" : offer() ? "text-accent" : "text-muted-foreground");
  const small = { fontSize: type.small.size, lineHeight: type.small.line } as const;
  return (
    <SettingsGroup testID="settings-update">
      <View style={{ paddingHorizontal: space(4), paddingVertical: space(2), minHeight: space(11), flexDirection: "row", alignItems: "center", gap: space(4) }}>
        <View style={{ flex: 1, minWidth: 0, gap: space(1) }}>
          <Text class="text-foreground" style={{ fontSize: type.body.size, lineHeight: type.body.line, fontWeight: type.bodyStrong.weight }}>
            {t("settings.update")}
          </Text>
          {u.current() ? (
            <Text testID="settings-update-current" class="text-muted-foreground" style={small}>
              {t("settings.update.current", { version: u.current()! })}
            </Text>
          ) : null}
          <Text testID="settings-update-note" class={tone()} style={small}>
            {note(st(), u.online(), u.busy())}
          </Text>
          {st()?.kind === "available" && offer()?.notes ? (
            <Text testID="settings-update-notes" class="text-muted-foreground" style={{ ...small, numberOfLines: 3 }}>
              {offer()!.notes!}
            </Text>
          ) : null}
          {(() => {
            const s = st();
            return s?.kind === "available" && s.openFailed ? (
              <Text testID="settings-update-open-failed" class="text-destructive" style={small}>
                {t("connection.error.open_url")}
              </Text>
            ) : null;
          })()}
        </View>
        {primary() ? <ActionKey testID={primary()!.id} variant="primary" label={primary()!.label} disabled={u.pending()} onPress={primary()!.press} /> : null}
        <ActionKey testID="settings-update-check" label={t("settings.update.check")} disabled={!u.online() || working()} onPress={u.check} />
      </View>
    </SettingsGroup>
  );
}
