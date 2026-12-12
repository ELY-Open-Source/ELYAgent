import { Text, View } from "nsh";
import { t } from "nsh/i18n";
import { Picker } from "../composer/Picker";
import type { Dirs } from "../protocol/Dirs";
import type { MachineSessions } from "../tree/model";
import { space, type } from "../ui/tokens";
import { FolderPicker } from "./FolderPicker";
import { onlineMachines, pickMachine, usedDirectories } from "./model";

export type NewSessionError = {
  field: "dir" | "form";
  message: string;
};

export type NewSessionProps = {
  machines: () => readonly MachineSessions[];
  machine: () => string | null;
  dir: () => string;
  error: () => NewSessionError | null;
  online: () => boolean;
  busy: () => boolean;
  onMachine: (id: string) => void;
  onDir: (dir: string) => void;
  /** `dirs.list` on the chosen machine. */
  list: (path: string | null) => Promise<Dirs>;
  onRefreshMachines?: () => void;
};

const FORM_MAX_WIDTH = 560;

/** New session form: online machine picker, folder picker, and inline error state. */
export function NewSession(props: NewSessionProps) {
  const online = () => onlineMachines(props.machines());
  const resolved = () => pickMachine(props.machines(), props.machine());
  const used = () => usedDirectories(props.machines(), resolved()?.id ?? null);
  const canEdit = () => props.online() && !props.busy() && resolved() !== null;
  const dirError = () => (props.error()?.field === "dir" ? props.error()!.message : null);
  const formError = () => (props.error()?.field === "form" ? props.error()!.message : null);

  const selectMachine = (id: string) => {
    if (id !== resolved()?.id) props.onMachine(id);
  };

  return (
    <View
      testID="new-session-form"
      class="flex-1 bg-background"
      style={{ paddingHorizontal: space(6), paddingTop: space(5), paddingBottom: space(4), gap: space(5) }}
    >
      <View style={{ minHeight: space(8), justifyContent: "center" }}>
        <Text
          testID="new-title"
          role="header"
          focusable
          class="text-foreground"
          style={{ fontSize: type.title.size, fontWeight: type.title.weight, numberOfLines: 1 }}
        >
          {t("session.new")}
        </Text>
      </View>
      <View style={{ gap: space(5), maxWidth: FORM_MAX_WIDTH }}>
        <View style={{ gap: space(1), alignItems: "flex-start" }}>
          <Text class="text-muted-foreground" style={{ fontSize: type.small.size, fontWeight: type.smallStrong.weight }}>
            {t("new.machine")}
          </Text>
          <Picker
            testID="new-machine"
            sharedId="new-machine"
            placement="bottom"
            label={() => t("new.machine")}
            display={() => resolved()?.name ?? ""}
            empty={() => t("new.machine.none")}
            items={() => online().map((m) => ({ value: m.id, label: m.name }))}
            value={() => resolved()?.id ?? null}
            disabled={() => !props.online() || props.busy() || online().length === 0}
            onSelect={selectMachine}
            onOpen={props.onRefreshMachines}
          />
        </View>
        <View style={{ gap: space(1), alignItems: "flex-start" }}>
          <Text class="text-muted-foreground" style={{ fontSize: type.small.size, fontWeight: type.smallStrong.weight }}>
            {t("new.dir")}
          </Text>
          <FolderPicker
            testID="new-dir"
            placement="bottom"
            machine={() => resolved()?.id ?? null}
            used={used}
            value={props.dir}
            disabled={() => !canEdit()}
            list={props.list}
            onSelect={props.onDir}
          />
          {dirError() !== null ? (
            <Text testID="new-dir-error" role="alert" class="text-destructive" style={{ fontSize: type.small.size, fontWeight: type.small.weight }}>
              {dirError()!}
            </Text>
          ) : null}
        </View>
        {formError() !== null ? (
          <Text testID="new-error" role="alert" class="text-destructive" style={{ fontSize: type.small.size, fontWeight: type.small.weight }}>
            {formError()!}
          </Text>
        ) : null}
      </View>
    </View>
  );
}
