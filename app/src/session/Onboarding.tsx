import { cleanup, createAnimatedValue, effect, Scroll, Text, token, View, windowSize, type JSX } from "nsh";
import { t } from "nsh/i18n";
import type { AgentInfo } from "../protocol/AgentInfo";
import { needsLogin } from "../settings/AgentLogin";
import { CHECK_POLL_MS } from "../settings/AgentsPage";
import { ActionKey, hairline, SettingsGroup, SettingsSeam } from "../settings/controls";
import { StatusDot } from "../ui/kit";
import { duration, NUDGE, rise } from "../ui/motion";
import { columnPadX, content, radius, row, space, type } from "../ui/tokens";
import { folderName } from "./model";

export type OnboardingProps = {
  /** The listed agents of the machine the new session goes to; null until `agents.list` answers. */
  agents: () => readonly AgentInfo[] | null;
  failed: () => boolean;
  /** Lists the machine's agents again: on a retry and while a self-check runs. */
  onReload: () => void;
  dir: () => string;
  onManage: () => void;
};

type Status = { variant: "online" | "idle" | "busy" | "offline"; key: "agents.checking" | "onboard.agent.login" | "agents.fit.unusable" | "onboard.agent.off" | "onboard.agent.ready" };

/** A listed agent's state for a first session, by the composer's and the agents page's rules: checking, needs sign-in, unusable, off, or ready. */
export function agentStatus(info: AgentInfo): Status {
  if (info.checking) return { variant: "busy", key: "agents.checking" };
  if (info.login || needsLogin(info)) return { variant: "busy", key: "onboard.agent.login" };
  if (info.fit === "unusable") return { variant: "offline", key: "agents.fit.unusable" };
  if (!info.enabled.on) return { variant: "idle", key: "onboard.agent.off" };
  return { variant: "online", key: "onboard.agent.ready" };
}

const small = { fontSize: type.small.size, lineHeight: type.small.line };

/** One numbered step: its key cap lights once the step is done. */
function Step(props: { n: number; title: string; done: () => boolean; children: JSX.Element }) {
  return (
    <View testID={`onboard-step-${props.n}`} style={{ flexDirection: "row", gap: space(3), padding: space(4) }}>
      <View
        accessibilityElementsHidden
        importantForAccessibility="no-hide-descendants"
        style={{
          width: row.text,
          height: row.text,
          borderRadius: radius.key,
          borderWidth: 1,
          borderColor: props.done() ? token("accent") : hairline(),
          alignItems: "center",
          justifyContent: "center",
        }}
      >
        <Text class={props.done() ? "text-accent" : "text-muted-foreground"} style={{ ...small, fontFamily: token("font-mono") }}>
          {String(props.n)}
        </Text>
      </View>
      <View style={{ flex: 1, minWidth: 0, gap: space(2) }}>
        <Text class="text-foreground" style={{ fontSize: type.bodyStrong.size, lineHeight: row.text, fontWeight: type.bodyStrong.weight }}>
          {props.title}
        </Text>
        {props.children}
      </View>
    </View>
  );
}

/** The main column before any session exists: the machine's agents with their state, then where to pick a folder and send the first message. */
export function Onboarding(props: OnboardingProps) {
  const shown = createAnimatedValue(0);
  const offset = createAnimatedValue(NUDGE);
  void rise(shown, offset, duration("sheet"));
  const listed = () => (props.agents() ?? []).filter((a) => a.found || a.checking);
  const ready = () => listed().some((a) => agentStatus(a).key === "onboard.agent.ready");
  effect(() => {
    if (!listed().some((a) => a.checking)) return;
    const timer = setInterval(props.onReload, CHECK_POLL_MS);
    cleanup(() => clearInterval(timer));
  });
  return (
    <Scroll testID="onboarding" class="flex-1" style={{ minHeight: 0 }}>
      <View
        style={{
          width: "100%",
          maxWidth: content + columnPadX(windowSize().width) * 2,
          alignSelf: "center",
          paddingHorizontal: columnPadX(windowSize().width),
          paddingVertical: space(8),
          gap: space(4),
          opacity: shown,
          translate: [0, offset],
        }}
      >
        <View style={{ gap: space(1) }}>
          <Text testID="onboard-title" class="text-foreground" style={{ fontSize: type.title.size, lineHeight: type.title.line, fontWeight: type.title.weight }}>
            {t("onboard.title")}
          </Text>
          <Text class="text-muted-foreground" style={small}>
            {t("onboard.lead")}
          </Text>
        </View>
        <SettingsGroup>
          <Step n={1} title={t("onboard.step.agents")} done={ready}>
            {props.failed() ? (
              <View style={{ flexDirection: "row", alignItems: "center", gap: space(3) }}>
                <Text testID="onboard-agents-failed" class="text-destructive" style={small}>
                  {t("agents.error.failed")}
                </Text>
                <ActionKey testID="onboard-retry" label={t("conn.retry")} insideCard onPress={props.onReload} />
              </View>
            ) : props.agents() === null ? (
              <StatusDot testID="onboard-agents-loading" label={t("agents.loading")} variant="busy" size="small" />
            ) : listed().length === 0 ? (
              <Text testID="onboard-agents-none" class="text-muted-foreground" style={small}>
                {t("onboard.agents.none")}
              </Text>
            ) : (
              <View style={{ gap: space(1) }}>
                <Each of={listed()} key={(a) => a.decl.id}>
                  {(a) => (
                    <View testID={`onboard-agent-${a().decl.id}`} style={{ flexDirection: "row", alignItems: "center", gap: space(3), height: row.text }}>
                      <Text class="text-foreground" style={{ ...small, flex: 1, minWidth: 0, numberOfLines: 1 }}>
                        {a().decl.name}
                      </Text>
                      <StatusDot testID={`onboard-status-${a().decl.id}`} label={t(agentStatus(a()).key)} variant={agentStatus(a()).variant} size="small" />
                    </View>
                  )}
                </Each>
              </View>
            )}
            <View style={{ flexDirection: "row" }}>
              <ActionKey testID="onboard-manage" label={t("onboard.manage")} insideCard onPress={props.onManage} />
            </View>
          </Step>
          <SettingsSeam />
          <Step n={2} title={t("onboard.step.folder")} done={() => props.dir() !== ""}>
            <Text testID="onboard-folder" class="text-muted-foreground" style={{ ...small, numberOfLines: 1 }}>
              {props.dir() === "" ? t("onboard.folder.none") : t("onboard.folder.chosen", { folder: folderName(props.dir()) })}
            </Text>
          </Step>
          <SettingsSeam />
          <Step n={3} title={t("onboard.step.send")} done={() => false}>
            <Text class="text-muted-foreground" style={small}>
              {t("onboard.send.hint")}
            </Text>
          </Step>
        </SettingsGroup>
      </View>
    </Scroll>
  );
}
