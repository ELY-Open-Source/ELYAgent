import { cleanup, computed, effect, platform, signal, Text, token, untracked, View } from "nsh";
import { t } from "nsh/i18n";
import type { AgentInfo } from "../protocol/AgentInfo";
import type { Agents } from "../protocol/Agents";
import type { Workflow } from "../protocol/Workflow";
import type { WorkflowSave } from "../protocol/WorkflowSave";
import { StatusDot } from "../ui/kit";
import { radius, row, space, type } from "../ui/tokens";
import { ActionKey, hairline, InlineInput, rowFocus, rowHover, SettingsGroup, SettingsSeam } from "./controls";
import { RoleColumnHeader, RoleEditorRow } from "./WorkflowRoleRow";
import {
  buildWorkflow,
  classifyWorkflowError,
  duplicateDraft,
  isDraftDirty,
  MAX_WORKERS,
  newWorkflowDraft,
  selectableAgents,
  toDraft,
  type RoleDraft,
  type WorkflowDraft,
  type WorkflowErrorKey,
} from "./workflows";

const SECTION_GAP = platform.desktop ? space(4) : space(6);
const CELL_H = platform.desktop ? row.control : space(10);
const PROMPT_MIN = platform.desktop ? 140 : 120;
const PROMPT_MAX = platform.desktop ? 320 : 200;

export type WorkflowMutationResult = {
  workflows: Workflow[] | null;
  listError?: unknown;
};

export type WorkflowsPageProps = {
  machineId: () => string | null;
  online: (machineId: string | null) => boolean;
  onListWorkflows: (machineId: string) => Promise<Workflow[]>;
  onListAgents: (machineId: string) => Promise<Agents>;
  /** Optional already-cached workflows/agents for instant first paint without waiting for network. */
  initialWorkflows?: (machineId: string) => readonly Workflow[];
  initialAgents?: (machineId: string) => readonly AgentInfo[];
  onSave: (machineId: string, req: WorkflowSave) => Promise<WorkflowMutationResult>;
  onDelete: (machineId: string, name: string) => Promise<WorkflowMutationResult>;
};

/** Settings -> Workflows page: single workflow selector strip, read-only `ely`, shared-header role editor, and prompt editor. */
export function WorkflowsPage(props: WorkflowsPageProps) {
  const workflows = signal<Workflow[]>([]);
  const agents = signal<AgentInfo[]>([]);
  const draft = signal<WorkflowDraft | null>(null);
  const roleKeys = signal<number[]>([]);
  const loading = signal(false);
  const loaded = signal(false);
  const busy = signal(false);
  const narrow = signal(!platform.desktop);
  const pageError = signal<WorkflowErrorKey | null>(null);
  const formError = signal<WorkflowErrorKey | null>(null);

  let nextKey = 1;
  const allocKey = () => nextKey++;
  let machineGen = 0;
  let wfLoadSeq = 0;
  let agentLoadSeq = 0;
  let agentRefreshInFlight: Promise<AgentInfo[]> | null = null;
  let workflowsReady = false;
  let agentsReady = false;
  let activeMachine: string | null = null;
  let wasOnline = false;

  const setDraft = (next: WorkflowDraft | null) => {
    draft.set(next);
    roleKeys.set(next ? next.roles.map((r) => r.key) : []);
    formError.set(null);
  };

  const applyWorkflowsList = (list: Workflow[], preferredName?: string | null) => {
    const oldList = workflows();
    workflows.set(list);
    const cur = draft();
    const targetName = preferredName ?? (cur?.mode === "saved" ? cur.previous : null);
    if (preferredName === undefined && cur && cur.mode === "new") return;
    const match =
      (targetName ? list.find((w) => w.name === targetName) : undefined) ??
      list.find((w) => w.default) ??
      list[0];
    if (!match) {
      setDraft(null);
      return;
    }
    if (preferredName === undefined && cur && cur.mode === "saved" && cur.previous === match.name) {
      const prevSaved = oldList.find((w) => w.name === cur.previous);
      if (isDraftDirty(cur, prevSaved)) return;
    }
    setDraft(toDraft(match, allocKey));
  };

  const fetchAgents = (id: string, gen: number, force: boolean): Promise<AgentInfo[]> => {
    if (!force && agentRefreshInFlight) return agentRefreshInFlight;
    const seq = ++agentLoadSeq;
    const req = props
      .onListAgents(id)
      .then((res) => {
        if (gen === machineGen && seq === agentLoadSeq) {
          agents.set(res.agents);
          agentsReady = true;
          if (workflowsReady) loaded.set(true);
        }
        return res.agents;
      })
      .finally(() => {
        if (agentRefreshInFlight === req) agentRefreshInFlight = null;
      });
    agentRefreshInFlight = req;
    return req;
  };

  const refreshAgentsLive = () => {
    const id = props.machineId();
    if (!id || !props.online(id) || busy()) return;
    const gen = machineGen;
    void fetchAgents(id, gen, false).catch((e) => {
      if (gen !== machineGen) return;
      console.error(`workflows: agents refresh failed for ${id}: ${e}`);
      pageError.set(classifyWorkflowError(e));
    });
  };

  const load = (id: string, gen: number) => {
    const wfSeq = ++wfLoadSeq;
    loading.set(true);
    pageError.set(null);
    let pending = 2;
    const done = () => {
      pending -= 1;
      if (pending === 0 && gen === machineGen && wfSeq === wfLoadSeq) loading.set(false);
    };

    void props
      .onListWorkflows(id)
      .then(
        (list) => {
          if (gen !== machineGen || wfSeq !== wfLoadSeq) return;
          applyWorkflowsList(list);
          workflowsReady = true;
          if (agentsReady) loaded.set(true);
        },
        (e) => {
          if (gen !== machineGen || wfSeq !== wfLoadSeq) return;
          console.error(`workflows: load workflows failed for ${id}: ${e}`);
          pageError.set(classifyWorkflowError(e));
        },
      )
      .finally(done);

    void fetchAgents(id, gen, true)
      .catch((e) => {
        if (gen !== machineGen) return;
        console.error(`workflows: load agents failed for ${id}: ${e}`);
        pageError.set(classifyWorkflowError(e));
      })
      .finally(done);
  };

  effect(() => {
    const id = props.machineId();
    const isOnline = props.online(id);
    const switched = id !== activeMachine;
    const reconnected = !switched && isOnline && !wasOnline;
    activeMachine = id;
    wasOnline = isOnline;

    if (switched) {
      const gen = ++machineGen;
      ++wfLoadSeq;
      ++agentLoadSeq;
      agentRefreshInFlight = null;
      workflowsReady = false;
      agentsReady = false;
      workflows.set([]);
      agents.set([]);
      setDraft(null);
      loaded.set(false);
      pageError.set(null);
      busy.set(false);
      if (!id || !isOnline) {
        loading.set(false);
        return;
      }
      const cachedWf = untracked(() => props.initialWorkflows?.(id) ?? []);
      const cachedAg = untracked(() => props.initialAgents?.(id) ?? []);
      if (cachedWf.length > 0 && cachedAg.length > 0) {
        agents.set([...cachedAg]);
        agentsReady = true;
        workflowsReady = true;
        applyWorkflowsList([...cachedWf]);
        loaded.set(true);
      }
      load(id, gen);
      return;
    }

    if (reconnected && id) {
      load(id, machineGen);
    }
  });

  cleanup(() => {
    ++machineGen;
  });

  const currentSaved = computed<Workflow | undefined>(() => {
    const d = draft();
    if (!d || d.mode !== "saved" || !d.previous) return undefined;
    return workflows().find((w) => w.name === d.previous);
  });

  const dirty = computed(() => {
    const d = draft();
    if (!d) return false;
    return isDraftDirty(d, currentSaved());
  });

  const workerCount = computed(() => {
    const d = draft();
    if (!d) return 0;
    return d.roles.filter((r) => !r.locked).length;
  });

  const selectWorkflow = (w: Workflow) => {
    if (busy()) return;
    setDraft(toDraft(w, allocKey));
  };

  const startNew = () => {
    if (busy() || !loaded()) return;
    setDraft(newWorkflowDraft(agents(), allocKey));
  };

  const startDuplicate = () => {
    const saved = currentSaved();
    if (busy() || !loaded() || !saved) return;
    setDraft(duplicateDraft(saved, workflows(), agents(), allocKey));
  };

  const cancelNew = () => {
    if (busy()) return;
    const list = workflows();
    const fallback = list.find((w) => w.default) ?? list[0];
    setDraft(fallback ? toDraft(fallback, allocKey) : null);
  };

  const updateDraft = (patch: Partial<WorkflowDraft>) => {
    const cur = draft();
    if (!cur || cur.builtin) return;
    draft.set({ ...cur, ...patch });
    formError.set(null);
  };

  const updateRole = (key: number, patch: Partial<Omit<RoleDraft, "key">>) => {
    const cur = draft();
    if (!cur || cur.builtin) return;
    draft.set({
      ...cur,
      roles: cur.roles.map((r) => (r.key === key ? { ...r, ...patch } : r)),
    });
    formError.set(null);
  };

  const addRole = () => {
    const cur = draft();
    if (!cur || cur.builtin || busy()) return;
    if (workerCount() >= MAX_WORKERS) {
      formError.set("workflows.error.max_workers");
      return;
    }
    const firstWorker = selectableAgents(agents(), false)[0]?.decl.id ?? "";
    const key = allocKey();
    draft.set({
      ...cur,
      roles: [...cur.roles, { key, locked: false, name: "", agent: firstWorker, model: "", level: "" }],
    });
    roleKeys.set([...roleKeys(), key]);
    formError.set(null);
    refreshAgentsLive();
  };

  const removeRole = (key: number) => {
    const cur = draft();
    if (!cur || cur.builtin || busy()) return;
    const target = cur.roles.find((r) => r.key === key);
    if (!target || target.locked) return;
    draft.set({ ...cur, roles: cur.roles.filter((r) => r.key !== key) });
    roleKeys.set(roleKeys().filter((k) => k !== key));
    formError.set(null);
  };

  const saveDraft = async () => {
    const id = props.machineId();
    const cur = draft();
    if (!id || !props.online(id) || !cur || cur.builtin || busy()) return;
    const gen = machineGen;
    busy.set(true);
    formError.set(null);
    pageError.set(null);
    try {
      // Refresh agents before validating so models/agents disabled by another client cannot pass stale validation.
      const freshAgents = await fetchAgents(id, gen, true);
      if (gen !== machineGen) return;
      const built = buildWorkflow(cur, freshAgents);
      if (!built.ok) {
        formError.set(built.error);
        return;
      }
      // Invalidate any earlier workflows.list load so it cannot overwrite the post-save list.
      ++wfLoadSeq;
      const res = await props.onSave(id, {
        previous: cur.mode === "saved" ? cur.previous : null,
        workflow: built.workflow,
      });
      if (gen !== machineGen) return;
      ++wfLoadSeq;
      if (res.workflows) {
        pageError.set(null);
        applyWorkflowsList(res.workflows, built.workflow.name);
      } else {
        const nextList = [
          ...workflows().filter((w) => w.name !== (cur.mode === "saved" ? cur.previous : null) && w.name !== built.workflow.name),
          built.workflow,
        ].sort((a, b) => (a.builtin ? -1 : b.builtin ? 1 : a.name.localeCompare(b.name)));
        applyWorkflowsList(nextList, built.workflow.name);
        if (res.listError) pageError.set(classifyWorkflowError(res.listError));
      }
    } catch (e) {
      if (gen !== machineGen) return;
      console.error(`workflows: save failed for ${id}/${cur.name}: ${e}`);
      formError.set(classifyWorkflowError(e));
    } finally {
      if (gen === machineGen) busy.set(false);
    }
  };

  const setDefault = async () => {
    const id = props.machineId();
    const saved = currentSaved();
    if (!id || !props.online(id) || !saved || saved.default || busy()) return;
    const gen = machineGen;
    busy.set(true);
    formError.set(null);
    pageError.set(null);
    ++wfLoadSeq;
    try {
      const res = await props.onSave(id, {
        previous: saved.name,
        workflow: { ...saved, default: true },
        default_only: true,
      });
      if (gen !== machineGen) return;
      ++wfLoadSeq;
      if (res.workflows) {
        pageError.set(null);
        applyWorkflowsList(res.workflows, saved.name);
      } else {
        const nextList = workflows().map((w) => ({ ...w, default: w.name === saved.name }));
        applyWorkflowsList(nextList, saved.name);
        if (res.listError) pageError.set(classifyWorkflowError(res.listError));
      }
    } catch (e) {
      if (gen !== machineGen) return;
      console.error(`workflows: set default failed for ${id}/${saved.name}: ${e}`);
      formError.set(classifyWorkflowError(e));
    } finally {
      if (gen === machineGen) busy.set(false);
    }
  };

  const deleteSelected = async () => {
    const id = props.machineId();
    const saved = currentSaved();
    if (!id || !props.online(id) || !saved || saved.builtin || busy()) return;
    const gen = machineGen;
    busy.set(true);
    formError.set(null);
    pageError.set(null);
    ++wfLoadSeq;
    try {
      const res = await props.onDelete(id, saved.name);
      if (gen !== machineGen) return;
      ++wfLoadSeq;
      if (res.workflows) {
        pageError.set(null);
        applyWorkflowsList(res.workflows, null);
      } else {
        const remaining = workflows()
          .filter((w) => w.name !== saved.name)
          .map((w) => (saved.default && w.builtin ? { ...w, default: true } : w));
        applyWorkflowsList(remaining, null);
        if (res.listError) pageError.set(classifyWorkflowError(res.listError));
      }
    } catch (e) {
      if (gen !== machineGen) return;
      console.error(`workflows: delete failed for ${id}/${saved.name}: ${e}`);
      formError.set(classifyWorkflowError(e));
    } finally {
      if (gen === machineGen) busy.set(false);
    }
  };

  const isOnline = computed(() => props.online(props.machineId()));
  const controlsDisabled = () => busy() || !isOnline();
  const showEmptyLoading = computed(() => isOnline() && loading() && workflows().length === 0);
  const hasWorkflows = computed(() => workflows().length > 0);
  const editorMode = computed<"none" | "readonly" | "editable">(() => {
    const d = draft();
    if (!d) return "none";
    return d.builtin ? "readonly" : "editable";
  });
  const isSavedDraft = computed(() => draft()?.mode === "saved");
  const isDefaultDraft = computed(() => draft()?.default ?? false);

  return (
    <View
      testID="settings-workflows"
      onLayout={(e) => {
        if (e.bounds.size.width > 0) narrow.set(e.bounds.size.width < 520);
      }}
      style={{ gap: SECTION_GAP }}
    >
      <View
        style={
          narrow()
            ? { flexDirection: "column", alignItems: "stretch", gap: space(2) }
            : { flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: space(3) }
        }
      >
        {!isOnline() ? (
          <Text testID="workflows-offline" class="text-muted-foreground" style={{ fontSize: type.body.size, lineHeight: type.body.line }}>
            {t("workflows.offline")}
          </Text>
        ) : showEmptyLoading() ? (
          <StatusDot testID="workflows-loading" label={t("workflows.loading")} variant="busy" size="small" />
        ) : hasWorkflows() ? (
          <View
            testID="workflows-list"
            style={{
              ...(narrow() ? { width: "100%" } : { flex: 1, minWidth: 0 }),
              flexDirection: "row",
              alignItems: "center",
              flexWrap: "wrap",
              gap: space(2),
            }}
          >
            <Each of={workflows()} key={(w) => w.name}>
              {(wf) => {
                const name = untracked(wf).name;
                const selected = () => draft()?.mode === "saved" && draft()?.previous === name;
                return (
                  <View
                    testID={`workflow-item-${name}`}
                    focusable={!busy()}
                    disabled={busy()}
                    role="button"
                    accessibilityLabel={name}
                    accessibilityState={{ selected: selected(), disabled: busy() }}
                    hoverStyle={selected() || busy() ? undefined : { backgroundColor: rowHover() }}
                    activeStyle={busy() ? undefined : { opacity: 0.72 }}
                    focusVisibleStyle={{ backgroundColor: rowFocus() }}
                    class="bg-card"
                    style={{
                      flexDirection: "row",
                      alignItems: "center",
                      gap: space(2),
                      minHeight: CELL_H,
                      maxWidth: "100%",
                      overflow: "hidden",
                      paddingHorizontal: space(3),
                      borderRadius: radius.control,
                      borderWidth: 1,
                      borderColor: selected() ? token("accent") : hairline(),
                    }}
                    onPress={() => selectWorkflow(wf())}
                  >
                    <Text
                      class={selected() ? "text-foreground" : "text-muted-foreground"}
                      style={{
                        flexShrink: 1,
                        minWidth: 0,
                        fontFamily: token("font-mono"),
                        fontSize: type.smallStrong.size,
                        lineHeight: type.smallStrong.line,
                        fontWeight: selected() ? type.smallStrong.weight : type.small.weight,
                        numberOfLines: 1,
                      }}
                    >
                      {name}
                    </Text>
                    {wf().builtin ? (
                      <Text
                        testID={`workflow-builtin-${name}`}
                        class="text-muted-foreground"
                        style={{ flexShrink: 0, fontSize: type.small.size, lineHeight: type.small.line, fontWeight: type.small.weight }}
                      >
                        {t("workflows.builtin")}
                      </Text>
                    ) : null}
                    {wf().default ? (
                      <Text
                        testID={`workflow-default-${name}`}
                        class="text-accent"
                        style={{ flexShrink: 0, fontSize: type.small.size, lineHeight: type.small.line, fontWeight: type.smallStrong.weight }}
                      >
                        {t("workflows.default")}
                      </Text>
                    ) : null}
                  </View>
                );
              }}
            </Each>
          </View>
        ) : (
          <View />
        )}
        <View style={{ flexShrink: 0, ...(narrow() ? { alignSelf: "flex-start" } : null) }}>
          <ActionKey
            testID="workflows-new"
            label={t("workflows.new")}
            variant="primary"
            icon="plus"
            disabled={controlsDisabled() || !loaded()}
            onPress={startNew}
          />
        </View>
      </View>

      {pageError() !== null ? (
        <Text testID="workflows-page-error" class="text-destructive" style={{ fontSize: type.small.size, lineHeight: type.small.line }}>
          {t(pageError()!)}
        </Text>
      ) : null}

      {editorMode() === "readonly" ? (
        <View testID="workflow-readonly" style={{ gap: SECTION_GAP }}>
          <SettingsGroup>
            <View
              style={{
                paddingHorizontal: space(4),
                paddingVertical: space(3),
                flexDirection: "row",
                alignItems: "center",
                justifyContent: "space-between",
                flexWrap: "wrap",
                gap: space(3),
              }}
            >
              <Text
                testID="workflow-readonly-name"
                class="text-foreground"
                style={{ flexShrink: 1, minWidth: 0, fontSize: type.title.size, lineHeight: type.title.line, fontWeight: type.title.weight, numberOfLines: 1 }}
              >
                {draft()?.name ?? ""}
              </Text>
              <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: space(2) }}>
                {!isDefaultDraft() ? (
                  <ActionKey
                    testID="workflow-set-default"
                    label={t("workflows.set_default")}
                    variant="subtle"
                    insideCard
                    disabled={controlsDisabled()}
                    onPress={() => void setDefault()}
                  />
                ) : null}
                <ActionKey
                  testID="workflow-duplicate"
                  label={t("workflows.duplicate")}
                  variant="subtle"
                  insideCard
                  disabled={controlsDisabled() || !loaded()}
                  onPress={startDuplicate}
                />
              </View>
            </View>

            {narrow() ? null : <RoleColumnHeader withActionSpacer={false} />}

            {(draft()?.roles ?? []).map((r) => (
              <View>
                <SettingsSeam />
                {narrow() ? (
                  <View testID={`workflow-readonly-role-${r.name}`} style={{ paddingHorizontal: space(4), paddingVertical: space(3), gap: space(1) }}>
                    <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: space(2) }}>
                      <Text class="text-foreground font-mono" style={{ flex: 1, minWidth: 0, fontSize: type.smallStrong.size, lineHeight: type.smallStrong.line, fontWeight: type.smallStrong.weight, numberOfLines: 1 }}>
                        {r.name}
                      </Text>
                      {r.level ? (
                        <Text class="text-muted-foreground font-mono" style={{ fontSize: type.small.size, lineHeight: type.small.line }}>
                          {r.level}
                        </Text>
                      ) : null}
                    </View>
                    <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: space(2) }}>
                      <Text class="text-muted-foreground font-mono" style={{ fontSize: type.small.size, lineHeight: type.small.line }}>
                        {r.agent}
                      </Text>
                      <Text class="text-muted-foreground font-mono" style={{ fontSize: type.small.size, lineHeight: type.small.line }}>
                        {r.model || t("workflows.role.model.default")}
                      </Text>
                    </View>
                  </View>
                ) : (
                  <View
                    testID={`workflow-readonly-role-${r.name}`}
                    style={{ flexDirection: "row", alignItems: "center", gap: space(2), paddingHorizontal: space(4), paddingVertical: space(3) }}
                  >
                    <Text class="text-foreground font-mono" style={{ flex: 1.1, minWidth: 0, fontSize: type.small.size, lineHeight: type.small.line, fontWeight: type.smallStrong.weight, numberOfLines: 1 }}>
                      {r.name}
                    </Text>
                    <Text class="text-muted-foreground font-mono" style={{ flex: 1.2, minWidth: 0, fontSize: type.small.size, lineHeight: type.small.line, numberOfLines: 1 }}>
                      {r.agent}
                    </Text>
                    <Text class="text-muted-foreground font-mono" style={{ flex: 1.5, minWidth: 0, fontSize: type.small.size, lineHeight: type.small.line, numberOfLines: 1 }}>
                      {r.model || t("workflows.role.model.default")}
                    </Text>
                    <Text class="text-muted-foreground font-mono" style={{ flex: 0.85, minWidth: 0, fontSize: type.small.size, lineHeight: type.small.line, numberOfLines: 1 }}>
                      {r.level}
                    </Text>
                  </View>
                )}
              </View>
            ))}
          </SettingsGroup>

          <SettingsGroup>
            <View style={{ paddingHorizontal: space(4), paddingVertical: space(3) }}>
              <Text class="text-foreground" style={{ fontSize: type.bodyStrong.size, lineHeight: type.bodyStrong.line, fontWeight: type.bodyStrong.weight }}>
                {t("workflows.prompt")}
              </Text>
            </View>
            <SettingsSeam />
            <View selectable style={{ padding: space(4) }}>
              <Text
                testID="workflow-readonly-prompt"
                class="text-muted-foreground font-mono"
                style={{ fontSize: type.small.size, lineHeight: type.small.line }}
              >
                {draft()?.prompt ?? ""}
              </Text>
            </View>
          </SettingsGroup>

          {formError() !== null ? (
            <Text testID="workflow-form-error" class="text-destructive" style={{ fontSize: type.small.size, lineHeight: type.small.line }}>
              {t(formError()!)}
            </Text>
          ) : null}
        </View>
      ) : null}

      {editorMode() === "editable" ? (
        <View testID="workflow-editor" style={{ gap: SECTION_GAP }}>
          <SettingsGroup style={{ padding: space(4), gap: space(3) }}>
            <View style={{ flexDirection: "row", alignItems: "flex-end", justifyContent: "space-between", flexWrap: "wrap", gap: space(3) }}>
              <View style={{ flexGrow: 1, flexShrink: 1, flexBasis: 180, minWidth: 140, gap: space(1) }}>
                <Text
                  class="text-muted-foreground"
                  style={{ fontSize: type.smallStrong.size, lineHeight: type.smallStrong.line, fontWeight: type.smallStrong.weight }}
                >
                  {t("workflows.name")}
                </Text>
                <InlineInput
                  testID="workflow-name"
                  insideCard
                  mono
                  accessibilityLabel={t("workflows.name")}
                  placeholder={t("workflows.name.placeholder")}
                  value={() => draft()?.name ?? ""}
                  disabled={controlsDisabled()}
                  onChange={(name) => updateDraft({ name })}
                />
              </View>
              <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space(2) }}>
                <ActionKey
                  testID="workflow-save"
                  label={t("workflows.save")}
                  variant="primary"
                  disabled={controlsDisabled() || (isSavedDraft() && !dirty())}
                  onPress={() => void saveDraft()}
                />
                {isSavedDraft() && !isDefaultDraft() ? (
                  <ActionKey
                    testID="workflow-set-default"
                    label={t("workflows.set_default")}
                    variant="subtle"
                    insideCard
                    disabled={controlsDisabled() || dirty()}
                    onPress={() => void setDefault()}
                  />
                ) : null}
                {isSavedDraft() ? (
                  <ActionKey
                    testID="workflow-duplicate"
                    label={t("workflows.duplicate")}
                    variant="subtle"
                    insideCard
                    disabled={controlsDisabled() || !loaded()}
                    onPress={startDuplicate}
                  />
                ) : null}
                {isSavedDraft() ? (
                  <ActionKey
                    testID="workflow-delete"
                    label={t("workflows.delete")}
                    variant="danger"
                    disabled={controlsDisabled()}
                    onPress={() => void deleteSelected()}
                  />
                ) : (
                  <ActionKey
                    testID="workflow-cancel"
                    label={t("workflows.cancel")}
                    variant="subtle"
                    insideCard
                    disabled={busy()}
                    onPress={cancelNew}
                  />
                )}
              </View>
            </View>
          </SettingsGroup>

          <SettingsGroup>
            <View
              style={{
                paddingHorizontal: space(4),
                paddingVertical: space(3),
                flexDirection: "row",
                alignItems: "center",
                justifyContent: "space-between",
                gap: space(3),
              }}
            >
              <Text class="text-foreground" style={{ fontSize: type.bodyStrong.size, lineHeight: type.bodyStrong.line, fontWeight: type.bodyStrong.weight }}>
                {t("workflows.roles")}
              </Text>
              <ActionKey
                testID="workflow-role-add"
                label={t("workflows.role.add")}
                variant="subtle"
                icon="plus"
                insideCard
                disabled={controlsDisabled() || workerCount() >= MAX_WORKERS}
                onPress={addRole}
              />
            </View>
            {narrow() ? null : <RoleColumnHeader withActionSpacer={true} />}
            <Each of={roleKeys()} key={(k) => k}>
              {(keyRef) => {
                const key = untracked(keyRef);
                return (
                  <RoleEditorRow
                    rowKey={key}
                    narrow={narrow}
                    row={() => draft()?.roles.find((r) => r.key === key)}
                    agents={agents}
                    busy={controlsDisabled}
                    onRefreshAgents={refreshAgentsLive}
                    onChange={(patch) => updateRole(key, patch)}
                    onRemove={() => removeRole(key)}
                  />
                );
              }}
            </Each>
          </SettingsGroup>

          <SettingsGroup>
            <View style={{ paddingHorizontal: space(4), paddingVertical: space(3) }}>
              <Text class="text-foreground" style={{ fontSize: type.bodyStrong.size, lineHeight: type.bodyStrong.line, fontWeight: type.bodyStrong.weight }}>
                {t("workflows.prompt")}
              </Text>
            </View>
            <SettingsSeam />
            <View style={{ padding: space(4) }}>
              <InlineInput
                testID="workflow-prompt"
                insideCard
                multiline
                mono
                minHeight={PROMPT_MIN}
                maxHeight={PROMPT_MAX}
                accessibilityLabel={t("workflows.prompt")}
                placeholder={t("workflows.prompt.placeholder")}
                value={() => draft()?.prompt ?? ""}
                disabled={controlsDisabled()}
                onChange={(prompt) => updateDraft({ prompt })}
              />
            </View>
          </SettingsGroup>

          {formError() !== null ? (
            <Text testID="workflow-form-error" class="text-destructive" style={{ fontSize: type.small.size, lineHeight: type.small.line }}>
              {t(formError()!)}
            </Text>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}
