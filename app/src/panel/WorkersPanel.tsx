import { Text, View, type JSX } from "nsh";
import { t } from "nsh/i18n";
import { modelName, modelSpoken } from "../composer/model";
import type { AgentInfo } from "../protocol/AgentInfo";
import type { Worker } from "../protocol/Worker";
import { IconKey, rowFocus, rowHover } from "../settings/controls";
import { Icon, List } from "../ui/kit";
import { press, tactile } from "../ui/motion";
import { Breath } from "../ui/running";
import { dim, icon, radius, row, space, type } from "../ui/tokens";
import { FILES_GAP, workerState } from "./model";

export type WorkersPanelProps = {
  workers: () => readonly Worker[];
  /** The machine's agents, for the names of the Workers' agents and models. */
  agents: () => readonly AgentInfo[];
  /** The Worker whose thread is open in the panel; null shows the list. */
  open: () => string | null;
  online: () => boolean;
  onOpen: (role: string) => void;
  onBack: () => void;
  /** The open Worker's thread. */
  flow: () => JSX.Element | null;
};

const small = { fontSize: type.small.size, lineHeight: type.small.line } as const;

/** The session's Swarm Workers: a list, or the open Worker's read-only thread under a row that goes back to the list. */
export function WorkersPanel(props: WorkersPanelProps) {
  const agentOf = (w: Worker, model: typeof modelName) => {
    const info = props.agents().find((a) => a.decl.id === w.role.agent);
    return [info?.decl.name ?? w.role.agent, ...(w.role.model ? [model(info?.catalog, w.role.model)] : [])].join(" · ");
  };
  const state = (w: Worker) => workerState(w, props.online());
  return (
    <View testID="workers-panel" class="flex-1" style={{ minHeight: 0, gap: FILES_GAP }}>
      {props.open() !== null ? (
        <>
          <View testID="workers-bar" style={{ flexDirection: "row", alignItems: "center", gap: space(2) }}>
            <IconKey testID="workers-back" glyph="arrowLeft" label={t("workers.list")} onPress={props.onBack} />
            <Text testID="workers-role" class="text-foreground" style={{ ...small, flex: 1, minWidth: 0, numberOfLines: 1, fontWeight: type.smallStrong.weight }}>
              {props.open()!}
            </Text>
          </View>
          <View class="flex-1" style={{ minHeight: 0, marginHorizontal: -space(3) }}>
            {props.flow()}
          </View>
        </>
      ) : (
        <List testID="workers-list" class="flex-1" each={props.workers()} keyExtractor={(w) => w.role.name} contentStyle={{ gap: space(1) }}>
          {(w) => (
            <View
              testID={`worker-open:${w().role.name}`}
              role="button"
              focusable={props.online()}
              disabled={!props.online()}
              accessibilityLabel={state(w()) ? `${w().role.name}, ${t(`panel.worker.${state(w())!}`)}` : w().role.name}
              accessibilityHint={agentOf(w(), modelSpoken)}
              onPress={() => props.onOpen(w().role.name)}
              hoverStyle={props.online() ? { backgroundColor: rowHover() } : undefined}
              activeStyle={props.online() ? press() : undefined}
              focusVisibleStyle={{ backgroundColor: rowFocus() }}
              style={{
                minHeight: row.control,
                flexDirection: "row",
                alignItems: "center",
                gap: space(2),
                paddingHorizontal: space(2),
                borderRadius: radius.control,
                opacity: props.online() ? 1 : dim,
                ...tactile("background-color, opacity, transform"),
              }}
            >
              <Text class="text-foreground" style={{ ...small, flexShrink: 1, minWidth: 0, maxWidth: "60%", numberOfLines: 1, fontWeight: type.smallStrong.weight }}>
                {w().role.name}
              </Text>
              <Text class="text-muted-foreground" style={{ ...small, flex: 1, minWidth: 0, numberOfLines: 1 }}>
                {agentOf(w(), modelName)}
              </Text>
              {state(w()) ? (
                <View testID={`worker-state:${w().role.name}`} style={{ flexDirection: "row", alignItems: "center", gap: space(1), flexShrink: 0 }}>
                  {state(w()) === "running" ? <Breath /> : null}
                  <Text class="text-muted-foreground" style={{ ...small, numberOfLines: 1 }}>
                    {t(`panel.worker.${state(w())!}`)}
                  </Text>
                </View>
              ) : null}
              <View style={{ width: icon.box, height: icon.box, flexShrink: 0, alignItems: "center", justifyContent: "center" }}>
                <Icon glyph="arrowRight" variant="muted" size="small" label={null} />
              </View>
            </View>
          )}
        </List>
      )}
    </View>
  );
}
