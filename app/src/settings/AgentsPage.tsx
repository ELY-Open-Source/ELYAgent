import { cleanup, computed, effect, platform, signal, Text, View } from "nsh";
import { t } from "nsh/i18n";
import type { AgentChange } from "../protocol/AgentChange";
import type { AgentInfo } from "../protocol/AgentInfo";
import type { Agents } from "../protocol/Agents";
import type { Catalog } from "../protocol/Catalog";
import { Button, Checkbox, StatusDot, TextField } from "../ui/kit";
import { dim, row, space, type } from "../ui/tokens";
import {
  agentModels,
  buildCustomDecl,
  canEnableAgent,
  classifyAgentError,
  EMPTY_CUSTOM_DRAFT,
  fitKey,
  formatVersion,
  isValidModelId,
  type AgentErrorDisplay,
  type CustomAgentDraft,
} from "./agents";

const CHECK_POLL_MS = 2000;

/** Space between the page's sections and between a form's fields. */
const SECTION_GAP = platform.desktop ? space(4) : space(6);
const FIELD_GAP = platform.desktop ? space(3) : space(4);

function renderAgentError(err: AgentErrorDisplay): string {
  return err.raw ? `${t(err.key)}: ${err.raw}` : t(err.key);
}

export type AgentsPageProps = {
  machineId: () => string | null;
  online: (machineId: string | null) => boolean;
  onList: (machineId: string, catalog?: string) => Promise<Agents>;
  onUpdate: (machineId: string, change: AgentChange) => Promise<void>;
  /** Override poll interval for self-check and retry updates (tests use a short interval). */
  pollMs?: number;
};

type AgentRowProps = {
  id: string;
  info: () => AgentInfo | undefined;
  catalog: () => Catalog | undefined;
  loadingCatalog: () => boolean;
  catalogError: () => AgentErrorDisplay | null;
  busy: () => boolean;
  onEnable: (on: boolean) => void;
  onRemove: () => void;
  onLoadCatalog: () => void;
  onModel: (model: string, on: boolean) => void;
  onAddModel: (model: string) => Promise<boolean>;
};

function AgentRow(props: AgentRowProps) {
  const expanded = signal(false);
  const manualInput = signal("");
  const localError = signal<AgentErrorDisplay | null>(null);

  const installed = () => (props.info()?.found ?? null) !== null;
  const enabledOn = () => props.info()?.enabled.on ?? false;
  const checking = () => props.info()?.checking ?? false;
  const fit = () => props.info()?.fit ?? "unusable";
  const enableAllowed = () => {
    const cur = props.info();
    return cur ? canEnableAgent(cur) : false;
  };
  const versionText = () => {
    const cur = props.info();
    if (!cur) return "";
    const ver = formatVersion(cur);
    return ver.text ?? t(ver.key!);
  };
  const isExpanded = computed(() => enabledOn() && expanded());
  const models = computed(() => {
    const cur = props.info();
    if (!cur || !isExpanded()) return [];
    return agentModels(cur, props.catalog());
  });
  const modelError = () => localError() ?? props.catalogError();

  const submitManual = async () => {
    const raw = manualInput().trim();
    if (!isValidModelId(raw)) {
      localError.set({ key: "agents.error.invalid", raw: null });
      return;
    }
    localError.set(null);
    const ok = await props.onAddModel(raw);
    if (ok) manualInput.set("");
  };

  return (
    <View testID={`agent-row-${props.id}`} style={{ gap: platform.desktop ? space(2) : space(3), opacity: installed() ? 1 : dim }}>
      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: space(4), minHeight: platform.desktop ? row.control : 0 }}>
        <View style={{ flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center", gap: space(3), flexWrap: "wrap" }}>
          <Checkbox
            testID={`agent-enable-${props.id}`}
            label={props.info()?.decl.name ?? props.id}
            accessibilityHint={t("agents.enable")}
            checked={enabledOn()}
            disabled={props.busy() || (!enabledOn() && !enableAllowed())}
            onChange={(e) => props.onEnable(e.value)}
          />
          <Text
            testID={`agent-version-${props.id}`}
            class="text-muted-foreground"
            style={{ fontSize: type.small.size, lineHeight: type.small.line, fontWeight: type.small.weight }}
          >
            {versionText()}
          </Text>
          {checking() ? (
            <StatusDot testID={`agent-checking-${props.id}`} label={t("agents.checking")} variant="busy" size="small" />
          ) : (
            <Text
              testID={`agent-fit-${props.id}`}
              class={fit() === "unusable" ? "text-destructive" : "text-muted-foreground"}
              style={{ fontSize: type.small.size, lineHeight: type.small.line, fontWeight: type.small.weight }}
            >
              {t(fitKey(fit()))}
            </Text>
          )}
        </View>

        <View style={{ flexDirection: "row", alignItems: "center", gap: space(3), flexShrink: 0 }}>
          {enabledOn() ? (
            <Button
              testID={`agent-models-btn-${props.id}`}
              label={t("agents.models")}
              variant={isExpanded() ? "primary" : "outline"}
              size="small"
              onPress={() => expanded.set(!expanded())}
            />
          ) : null}
          {props.info() && !props.info()!.builtin ? (
            <Button
              testID={`agent-remove-${props.id}`}
              label={t("agents.remove")}
              variant="outline"
              size="small"
              disabled={props.busy()}
              onPress={props.onRemove}
            />
          ) : null}
        </View>
      </View>

      {isExpanded() ? (
        <View testID={`agent-models-${props.id}`} style={{ paddingLeft: space(6), gap: platform.desktop ? space(2) : space(3) }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: space(3) }}>
            <Button
              testID={`agent-load-models-${props.id}`}
              label={t(props.loadingCatalog() ? "agents.models.loading" : "agents.models.load")}
              variant="outline"
              size="small"
              disabled={props.loadingCatalog()}
              onPress={props.onLoadCatalog}
            />
          </View>

          {modelError() !== null ? (
            <Text
              testID={`agent-models-error-${props.id}`}
              class="text-destructive"
              style={{ fontSize: type.small.size, lineHeight: type.small.line, fontWeight: type.smallStrong.weight }}
            >
              {renderAgentError(modelError()!)}
            </Text>
          ) : null}

          {models().length === 0 ? (
            <Text class="text-muted-foreground" style={{ fontSize: type.small.size, lineHeight: type.small.line, fontWeight: type.small.weight }}>
              {t("agents.models.empty")}
            </Text>
          ) : (
            <View style={{ gap: space(2) }}>
              {models().map((model) => (
                <View testID={`agent-model-${props.id}-${model.id}`} style={{ alignSelf: "flex-start" }}>
                  <Checkbox
                    label={model.name}
                    checked={model.enabled}
                    disabled={props.busy()}
                    onChange={(e) => props.onModel(model.id, e.value)}
                  />
                </View>
              ))}
            </View>
          )}

          <View style={{ flexDirection: "row", alignItems: "flex-end", gap: space(3), maxWidth: space(100) }}>
            <View style={{ flex: 1 }}>
              <TextField
                testID={`agent-manual-model-${props.id}`}
                label=""
                accessibilityLabel={t("agents.models.add_placeholder")}
                placeholder={t("agents.models.add_placeholder")}
                value={manualInput()}
                onChange={(e) => {
                  manualInput.set(e.value);
                  if (localError() !== null) localError.set(null);
                }}
              />
            </View>
            <Button
              testID={`agent-add-model-${props.id}`}
              label={t("agents.models.add")}
              variant="outline"
              size="small"
              disabled={props.busy()}
              onPress={() => void submitManual()}
            />
          </View>
        </View>
      ) : null}
    </View>
  );
}

/** Settings Agents page: PATH-detected agents & versions, per-agent/model toggles, manual models, and custom ACP agents with auto self-check. */
export function AgentsPage(props: AgentsPageProps) {
  const agents = signal<AgentInfo[]>([]);
  const agentIds = signal<string[]>([]);
  const loading = signal(false);
  const pageError = signal<AgentErrorDisplay | null>(null);
  const catalogs = signal<ReadonlyMap<string, Catalog>>(new Map());
  const catalogLoading = signal<ReadonlySet<string>>(new Set());
  const catalogErrors = signal<ReadonlyMap<string, AgentErrorDisplay>>(new Map());
  const busyAgents = signal<ReadonlySet<string>>(new Set());

  const customOpen = signal(false);
  const customDraft = signal<CustomAgentDraft>({ ...EMPTY_CUSTOM_DRAFT });
  const customError = signal<AgentErrorDisplay | null>(null);
  const customBusy = signal(false);

  let loadSeq = 0;
  let machineGen = 0;
  let lastMachine: string | null = null;
  let lastOnline = false;
  let pollTimer: ReturnType<typeof setTimeout> | undefined;
  const catalogSeqs = new Map<string, number>();
  const declKeys = new Map<string, string>();

  const invalidateCatalog = (id: string) => {
    catalogSeqs.set(id, (catalogSeqs.get(id) ?? 0) + 1);
    if (catalogs().has(id)) {
      const next = new Map(catalogs());
      next.delete(id);
      catalogs.set(next);
    }
    if (catalogErrors().has(id)) {
      const next = new Map(catalogErrors());
      next.delete(id);
      catalogErrors.set(next);
    }
    if (catalogLoading().has(id)) {
      const next = new Set(catalogLoading());
      next.delete(id);
      catalogLoading.set(next);
    }
  };

  const setAgentsList = (list: AgentInfo[]) => {
    const nextDecls = new Map<string, string>();
    for (const item of list) {
      nextDecls.set(item.decl.id, JSON.stringify(item.decl));
    }
    for (const [id, prevKey] of declKeys) {
      const nextKey = nextDecls.get(id);
      if (nextKey === undefined || nextKey !== prevKey) {
        invalidateCatalog(id);
      }
    }
    declKeys.clear();
    for (const [id, key] of nextDecls) declKeys.set(id, key);

    agents.set(list);
    const nextIds = list.map((a) => a.decl.id);
    const prevIds = agentIds();
    if (prevIds.length !== nextIds.length || prevIds.some((v, i) => v !== nextIds[i])) {
      agentIds.set(nextIds);
    }
  };

  const clearPoll = () => {
    if (pollTimer !== undefined) {
      clearTimeout(pollTimer);
      pollTimer = undefined;
    }
  };

  const schedulePoll = (machine: string, seq: number, gen: number, active: boolean) => {
    clearPoll();
    if (!active) return;
    pollTimer = setTimeout(() => {
      if (seq !== loadSeq || gen !== machineGen || props.machineId() !== machine || !props.online(machine)) return;
      void fetchAgents(machine, false);
    }, props.pollMs ?? CHECK_POLL_MS);
  };

  const fetchAgents = async (machine: string, showLoading: boolean) => {
    const seq = ++loadSeq;
    const gen = machineGen;
    clearPoll();
    if (showLoading) {
      loading.set(true);
      pageError.set(null);
    }
    try {
      const res = await props.onList(machine);
      if (seq !== loadSeq || gen !== machineGen || props.machineId() !== machine) return;
      setAgentsList(res.agents);
      pageError.set(null);
      schedulePoll(machine, seq, gen, res.agents.some((a) => a.checking));
    } catch (e) {
      console.error(`settings.agents: agents.list failed for ${machine}: ${e}`);
      if (seq !== loadSeq || gen !== machineGen || props.machineId() !== machine) return;
      pageError.set(classifyAgentError(e));
      // Retry while online and mounted so transient failures (including right after adding a custom agent) recover automatically.
      schedulePoll(machine, seq, gen, true);
    } finally {
      if (seq === loadSeq && gen === machineGen) loading.set(false);
    }
  };

  effect(() => {
    const machine = props.machineId();
    const isOnline = props.online(machine);
    const machineChanged = machine !== lastMachine;
    const cameOnline = isOnline && !lastOnline;
    lastMachine = machine;
    lastOnline = isOnline;

    if (machineChanged) {
      ++machineGen;
      ++loadSeq;
      clearPoll();
      setAgentsList([]);
      pageError.set(null);
      catalogs.set(new Map());
      catalogLoading.set(new Set());
      catalogErrors.set(new Map());
      busyAgents.set(new Set());
      customOpen.set(false);
      customDraft.set({ ...EMPTY_CUSTOM_DRAFT });
      customError.set(null);
      customBusy.set(false);
    }

    if (!machine || !isOnline) {
      ++loadSeq;
      clearPoll();
      loading.set(false);
      return;
    }

    if (machineChanged || cameOnline) {
      void fetchAgents(machine, true);
    }
  });

  cleanup(() => {
    ++machineGen;
    ++loadSeq;
    clearPoll();
  });

  const withAgentBusy = async (agentId: string, gen: number, fn: () => Promise<void>) => {
    if (busyAgents().has(agentId)) return;
    const next = new Set(busyAgents());
    next.add(agentId);
    busyAgents.set(next);
    try {
      await fn();
    } finally {
      if (gen === machineGen) {
        const done = new Set(busyAgents());
        done.delete(agentId);
        busyAgents.set(done);
      }
    }
  };

  const mutate = async (machine: string, agentId: string, change: AgentChange) => {
    const gen = machineGen;
    pageError.set(null);
    await withAgentBusy(agentId, gen, async () => {
      try {
        await props.onUpdate(machine, change);
      } catch (e) {
        console.error(`settings.agents: agents.update(${change.op}) failed for ${machine}/${agentId}: ${e}`);
        if (gen === machineGen && props.machineId() === machine) {
          pageError.set(classifyAgentError(e));
          // Re-emit list so native Checkbox restores server truth after a rejected toggle.
          agents.set([...agents()]);
        }
        return;
      }
      if (gen !== machineGen || props.machineId() !== machine) return;
      if (change.op === "remove") invalidateCatalog(agentId);
      await fetchAgents(machine, false);
    });
  };

  const loadCatalog = async (machine: string, agentId: string) => {
    if (catalogLoading().has(agentId)) return;
    const gen = machineGen;
    const cseq = (catalogSeqs.get(agentId) ?? 0) + 1;
    catalogSeqs.set(agentId, cseq);
    const nextLoading = new Set(catalogLoading());
    nextLoading.add(agentId);
    catalogLoading.set(nextLoading);
    const clearedErr = new Map(catalogErrors());
    clearedErr.delete(agentId);
    catalogErrors.set(clearedErr);

    try {
      const res = await props.onList(machine, agentId);
      if (gen !== machineGen || catalogSeqs.get(agentId) !== cseq || props.machineId() !== machine) return;
      // Only read `res.catalog`; `res.agents` was snapshotted before the slow ACP probe and must not clobber newer state.
      if (res.catalog) {
        const nextCats = new Map(catalogs());
        nextCats.set(agentId, res.catalog);
        catalogs.set(nextCats);
      }
    } catch (e) {
      console.error(`settings.agents: catalog load failed for ${machine}/${agentId}: ${e}`);
      if (gen !== machineGen || catalogSeqs.get(agentId) !== cseq || props.machineId() !== machine) return;
      const nextErr = new Map(catalogErrors());
      nextErr.set(agentId, classifyAgentError(e));
      catalogErrors.set(nextErr);
    } finally {
      if (gen === machineGen && catalogSeqs.get(agentId) === cseq) {
        const done = new Set(catalogLoading());
        done.delete(agentId);
        catalogLoading.set(done);
      }
    }
  };

  const addManualModel = async (machine: string, agentId: string, model: string): Promise<boolean> => {
    const gen = machineGen;
    let ok = false;
    const clearedErr = new Map(catalogErrors());
    clearedErr.delete(agentId);
    catalogErrors.set(clearedErr);

    await withAgentBusy(agentId, gen, async () => {
      try {
        await props.onUpdate(machine, { op: "add_model", agent: agentId, model });
      } catch (e) {
        console.error(`settings.agents: add_model(${model}) failed for ${machine}/${agentId}: ${e}`);
        if (gen === machineGen && props.machineId() === machine) {
          const nextErr = new Map(catalogErrors());
          nextErr.set(agentId, classifyAgentError(e));
          catalogErrors.set(nextErr);
        }
        return;
      }
      ok = true;
      if (gen !== machineGen || props.machineId() !== machine) return;
      await fetchAgents(machine, false);
    });
    return ok;
  };

  const submitCustom = async () => {
    const machine = props.machineId();
    if (!machine || !props.online(machine) || customBusy()) return;
    const gen = machineGen;
    const decl = buildCustomDecl(customDraft());
    if (!decl) {
      customError.set({ key: "agents.error.invalid", raw: null });
      return;
    }
    customBusy.set(true);
    customError.set(null);
    try {
      await props.onUpdate(machine, { op: "add", decl });
      if (gen !== machineGen || props.machineId() !== machine) return;
      invalidateCatalog(decl.id);
      customOpen.set(false);
      customDraft.set({ ...EMPTY_CUSTOM_DRAFT });
      await fetchAgents(machine, false);
    } catch (e) {
      console.error(`settings.agents: add custom agent ${decl.id} failed for ${machine}: ${e}`);
      if (gen === machineGen && props.machineId() === machine) customError.set(classifyAgentError(e));
    } finally {
      if (gen === machineGen) customBusy.set(false);
    }
  };

  const updateDraft = (patch: Partial<CustomAgentDraft>) => {
    customDraft.set({ ...customDraft(), ...patch });
    if (customError() !== null) customError.set(null);
  };

  const machine = () => props.machineId();
  const isOnline = () => props.online(machine());

  return (
    <View testID="settings-agents-root" style={{ gap: SECTION_GAP }}>
      {!machine() || !isOnline() ? (
        <View testID="agents-offline" style={{ paddingVertical: space(2) }}>
          <Text class="text-muted-foreground" style={{ fontSize: type.body.size, lineHeight: type.body.line, fontWeight: type.body.weight }}>
            {t("agents.offline")}
          </Text>
        </View>
      ) : (
        <View testID="settings-agents" style={{ gap: SECTION_GAP }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: space(3) }}>
            <Button
              testID="agents-refresh"
              label={t("agents.refresh")}
              variant="outline"
              size="small"
              disabled={loading()}
              onPress={() => {
                const m = machine();
                if (m) void fetchAgents(m, true);
              }}
            />
            <Button
              testID="agents-custom-toggle"
              label={t(customOpen() ? "agents.custom.cancel" : "agents.custom.open")}
              variant={customOpen() ? "outline" : "primary"}
              size="small"
              onPress={() => {
                customOpen.set(!customOpen());
                customError.set(null);
              }}
            />
          </View>

          {customOpen() ? (
            <View testID="agents-custom-form" style={{ gap: FIELD_GAP, maxWidth: space(140) }}>
              <View style={{ flexDirection: "row", gap: FIELD_GAP }}>
                <View style={{ flex: 1 }}>
                  <TextField
                    testID="custom-agent-id"
                    label={t("agents.custom.id")}
                    value={customDraft().id}
                    onChange={(e) => updateDraft({ id: e.value })}
                  />
                </View>
                <View style={{ flex: 1 }}>
                  <TextField
                    testID="custom-agent-name"
                    label={t("agents.custom.name")}
                    value={customDraft().name}
                    onChange={(e) => updateDraft({ name: e.value })}
                  />
                </View>
              </View>
              <View style={{ flexDirection: "row", gap: FIELD_GAP }}>
                <View style={{ flex: 1 }}>
                  <TextField
                    testID="custom-agent-detect"
                    label={t("agents.custom.detect")}
                    value={customDraft().detect}
                    onChange={(e) => updateDraft({ detect: e.value })}
                  />
                </View>
                <View style={{ flex: 2 }}>
                  <TextField
                    testID="custom-agent-command"
                    label={t("agents.custom.command")}
                    value={customDraft().command}
                    onChange={(e) => updateDraft({ command: e.value })}
                  />
                </View>
              </View>
              <View style={{ flexDirection: "row", gap: FIELD_GAP }}>
                <View style={{ flex: 1 }}>
                  <TextField
                    testID="custom-agent-main-mode"
                    label={t("agents.custom.main_mode")}
                    value={customDraft().mainMode}
                    onChange={(e) => updateDraft({ mainMode: e.value })}
                  />
                </View>
                <View style={{ flex: 1 }}>
                  <TextField
                    testID="custom-agent-main-args"
                    label={t("agents.custom.main_args")}
                    value={customDraft().mainArgs}
                    onChange={(e) => updateDraft({ mainArgs: e.value })}
                  />
                </View>
              </View>
              <View style={{ flexDirection: "row", gap: FIELD_GAP }}>
                <View style={{ flex: 1 }}>
                  <TextField
                    testID="custom-agent-worker-mode"
                    label={t("agents.custom.worker_mode")}
                    value={customDraft().workerMode}
                    onChange={(e) => updateDraft({ workerMode: e.value })}
                  />
                </View>
                <View style={{ flex: 1 }}>
                  <TextField
                    testID="custom-agent-worker-args"
                    label={t("agents.custom.worker_args")}
                    value={customDraft().workerArgs}
                    onChange={(e) => updateDraft({ workerArgs: e.value })}
                  />
                </View>
              </View>
              {customError() !== null ? (
                <Text
                  testID="agents-custom-error"
                  class="text-destructive"
                  style={{ fontSize: type.small.size, lineHeight: type.small.line, fontWeight: type.smallStrong.weight }}
                >
                  {renderAgentError(customError()!)}
                </Text>
              ) : null}
              <View style={{ flexDirection: "row", gap: space(3) }}>
                <Button
                  testID="custom-agent-submit"
                  label={t("agents.custom.submit")}
                  variant="primary"
                  size="small"
                  disabled={customBusy()}
                  onPress={() => void submitCustom()}
                />
              </View>
            </View>
          ) : null}

          {pageError() !== null ? (
            <Text
              testID="agents-error"
              class="text-destructive"
              style={{ fontSize: type.small.size, lineHeight: type.small.line, fontWeight: type.smallStrong.weight }}
            >
              {renderAgentError(pageError()!)}
            </Text>
          ) : null}

          {loading() && agentIds().length === 0 ? (
            <View testID="agents-loading">
              <StatusDot label={t("agents.loading")} variant="busy" size="small" />
            </View>
          ) : (
            <View testID="agents-list" style={{ gap: platform.desktop ? space(1) : space(5) }}>
              {agentIds().map((id) => (
                <AgentRow
                  id={id}
                  info={() => agents().find((a) => a.decl.id === id)}
                  catalog={() => catalogs().get(id)}
                  loadingCatalog={() => catalogLoading().has(id)}
                  catalogError={() => catalogErrors().get(id) ?? null}
                  busy={() => busyAgents().has(id)}
                  onEnable={(on) => {
                    const m = machine();
                    if (m) void mutate(m, id, { op: "enable", id, on });
                  }}
                  onRemove={() => {
                    const m = machine();
                    if (m) void mutate(m, id, { op: "remove", id });
                  }}
                  onLoadCatalog={() => {
                    const m = machine();
                    if (m) void loadCatalog(m, id);
                  }}
                  onModel={(model, on) => {
                    const m = machine();
                    if (m) void mutate(m, id, { op: "model", agent: id, model, on });
                  }}
                  onAddModel={(model) => {
                    const m = machine();
                    return m ? addManualModel(m, id, model) : Promise.resolve(false);
                  }}
                />
              ))}
            </View>
          )}
        </View>
      )}
    </View>
  );
}
