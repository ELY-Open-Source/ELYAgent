import { Text, token, untracked, View } from "nsh";
import { t } from "nsh/i18n";
import type { AgentInfo } from "../protocol/AgentInfo";
import { space, type } from "../ui/tokens";
import { renderAgentError } from "./AgentModelsDrawer";
import { loginCommand, type AgentErrorDisplay } from "./agents";
import { ActionKey } from "./controls";

export type AgentLoginProps = {
  id: string;
  info: () => AgentInfo | undefined;
  running: () => boolean;
  busy: () => boolean;
  error: () => AgentErrorDisplay | null;
  onLogin: (method: string) => void;
};

/** Whether to offer sign-in: the agent asked for a login, or an added agent failed its streaming check, and it declares a method. */
export function needsLogin(info: AgentInfo | undefined): boolean {
  const asked = info?.login || (info?.builtin === false && info.checks?.stream?.result === "fail");
  return Boolean(asked) && (info?.caps?.auth.length ?? 0) > 0;
}

/** The sign-in methods of an agent that asked for a login: in-app methods as buttons, terminal methods with a shell-safe command as that command, then the last sign-in error. */
export function AgentLogin(props: AgentLoginProps) {
  return (
    <View testID={`agent-login-${props.id}`} style={{ marginLeft: space(6), marginRight: space(4), marginBottom: space(3), gap: space(2) }}>
      <Each of={props.info()?.caps?.auth ?? []} key={(a) => a.id}>
        {(method) =>
          method().terminal ? (
            loginCommand(props.info()!.decl, method().terminal!) === null ? null : (
            <View testID={`agent-login-terminal-${props.id}-${untracked(method).id}`} selectable style={{ gap: space(1) }}>
              <Text class="text-muted-foreground" style={{ fontSize: type.small.size, lineHeight: type.small.line, fontWeight: type.small.weight }}>
                {t("agents.login.terminal")}
              </Text>
              <Text class="text-foreground" style={{ fontFamily: token("font-mono"), fontSize: type.small.size, lineHeight: type.small.line, fontWeight: type.small.weight }}>
                {loginCommand(props.info()!.decl, method().terminal!)}
              </Text>
            </View>
            )
          ) : (
            <View style={{ flexDirection: "row" }}>
              <ActionKey
                testID={`agent-login-${props.id}-${untracked(method).id}`}
                label={props.running() ? t("agents.login.running") : t("agents.login.with", { name: method().name })}
                variant="subtle"
                insideCard
                disabled={props.running() || props.busy()}
                onPress={() => props.onLogin(untracked(method).id)}
              />
            </View>
          )
        }
      </Each>
      {props.error() ? (
        <Text testID={`agent-login-error-${props.id}`} class="text-destructive" style={{ fontSize: type.small.size, lineHeight: type.small.line, fontWeight: type.small.weight }}>
          {renderAgentError(props.error()!)}
        </Text>
      ) : null}
    </View>
  );
}
