import { mount, signal, Text, View } from "nsh";
import { setLocale } from "nsh/i18n";
import type { DeployState } from "../protocol/DeployState";
import type { DeployStep } from "../protocol/DeployStep";
import type { Link } from "../protocol/Link";
import { space, type } from "../ui/tokens";
import { ConnectionPage } from "./ConnectionPage";

const HUB = "https://ely-hub.me.workers.dev";

function Fixture() {
  const link = signal<Link>({ via: null, online: false, revoked: false, expired: false });
  const state = signal<DeployState | null>(null);
  const starting = signal(false);
  const refused = signal<string | null>(null);
  const shown = signal(true);
  const cancels = signal(0);
  const linked = signal(0);

  const running = (step: DeployStep) => state.set({ state: "running", step });
  const deploy = {
    start: () => {
      refused.set(null);
      running("deploy");
    },
    cancel: async () => {
      cancels.set(cancels() + 1);
      state.set(null);
    },
    state,
    starting,
    refused,
  };
  const key = (id: string, label: string, onPress: () => void) => (
    <View testID={id} role="button" onPress={onPress} style={{ padding: space(1) }}>
      <Text style={{ fontSize: type.small.size, lineHeight: type.small.line }}>{label}</Text>
    </View>
  );

  return (
    <View class="flex-1 bg-background" style={{ padding: space(4), gap: space(3) }}>
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space(2) }}>
        {key("fixture-step-login", "login", () => running("login"))}
        {key("fixture-step-pair", "pair", () => running("pair"))}
        {key("fixture-deploy-ok", "ok", () => {
          link.set({ via: { via: "cloudflare", url: HUB }, online: true, revoked: false, expired: false });
          state.set({ state: "done", url: HUB, code: "ABCD2345", expires: Date.now() + 10 * 60_000 });
        })}
        {key("fixture-deploy-fail", "fail", () => {
          state.set({ state: "failed", message: "wrangler deploy failed: boom" });
        })}
        {key("fixture-restart", "restart", () => state.set(null))}
        {key("fixture-tailscale", "tailscale", () => link.set({ via: { via: "tailscale", login: "me@example.com" }, online: true, revoked: false, expired: false }))}
        {key("fixture-other-hub", "other", () => link.set({ via: { via: "cloudflare", url: "https://other.example.com" }, online: true, revoked: false, expired: false }))}
        {key("fixture-toggle", "toggle", () => shown.set(!shown()))}
        <Text testID="fixture-cancels" accessibilityLabel={String(cancels())}>{String(cancels())}</Text>
        <Text testID="fixture-linked" accessibilityLabel={String(linked())}>{String(linked())}</Text>
      </View>
      {shown() ? (
        <ConnectionPage
          online={() => true}
          onGet={async () => link()}
          onSet={async () => ({ login: null })}
          onLinked={() => linked.set(linked() + 1)}
          deploy={deploy}
          pollMs={25}
        />
      ) : null}
    </View>
  );
}

setLocale("en");
mount(() => <Fixture />);
