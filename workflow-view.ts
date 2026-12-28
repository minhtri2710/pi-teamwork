import { type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { replaceControlCharacters, truncateToWidth } from "@earendil-works/pi-tui";
import { type ConversationId } from "@earendil-works/pi-durable";
import { guards, type ParkedCall } from "@minhtri2710/pi-durable-shared/guards-host";
import { processState } from "@minhtri2710/pi-durable-shared/process-state";
import { formatElapsed, preview, stopStatus, type StatusHolder } from "@minhtri2710/pi-durable-shared/status";
import { type DurableRuntime } from "@minhtri2710/pi-durable-shared/durable-runtime";
import { onBranch } from "@minhtri2710/pi-durable-shared/on-branch";
import { callSummary, capOutput } from "./workflow-utils.ts";
import { brief, checklist, MARK, rolesSummary, taskNames, type ChecklistKind } from "./workflow-state.ts";
import { plainDetail, PROJECT_ROW, type DetailLine, type PaneWorkflow } from "./pane.ts";
import { currentWorkflow, projectHead, projectLine, projectLines, shownInFull, workflowKind } from "./project-view.ts";
import { projectProgress, type Project } from "./project-runner.ts";
import { type DrivableRuntime, type Workflow, Workflows, type WorkflowsState } from "./workflow-doc.ts";
import { onParkedChange, parkedByConversation, queueLine, uncommittedWork } from "./workflow-launch.ts";
import { cancelWorkflows } from "./workflow-drive.ts";

/** What the user sees of workflows: per-session status and checklist widget, status text, and the /teamwork pane. */
type SessionUiState = StatusHolder & {
  runtime?: DrivableRuntime;
  sessionManager?: ExtensionContext["sessionManager"];
  isIdle?: () => boolean;
  ui?: Ui;
  /** The waiting results the user was told of. */
  told?: Set<string>;
  sendingResults?: Set<string>;
  /** Why the session start failed, until a later open succeeds. */
  startError?: string;
  /** The workflows document as last rendered, and the checklist widget that shows it. */
  state?: Readonly<WorkflowsState>;
  widget?: { sync(): void };
  /** Whether the checklist is installed: pi builds its component after setWidget returns, so `widget` lags. */
  widgetShown?: boolean;
  busy: boolean;
  delivering: Promise<void>;
  recovery?: Promise<void>;
};
export const sessionStates = processState("pi-teamwork.sessions", () => new Map<string, SessionUiState>());
export const stateForSession = (sessionId: string): SessionUiState => {
  let state = sessionStates.get(sessionId);
  if (!state) { state = { busy: false, delivering: Promise.resolve() }; sessionStates.set(sessionId, state); }
  return state;
};
const STATUS = { status: "pi-teamwork", widget: "pi-teamwork-steps" };
type Ui = ExtensionContext["ui"];
type Mode = ExtensionContext["mode"];
// trackStatus clears STATUS.widget on every render that returns no lines, so the checklist has a widget of its own.
const WIDGET_KEY = "pi-teamwork-checklist";
/** The checklist's lines, painted by kind: a worker's text is data, so its control characters go before any colour. */
function checklistLines(state: Readonly<WorkflowsState> | undefined, now: number, paint: (kind: ChecklistKind, text: string) => string) {
  if (!state) return [];
  const parked = parkedByConversation();
  const running = state.jobs.filter((job) => job.status === "running");
  const command = (workflowId: string, index: number) => {
    const job = running.find((item) => item.workflowId === workflowId && item.taskIndex === index);
    return job ? parked.get(job.conversationId)?.[0]?.command : undefined;
  };
  const projects = (state.projects ?? []).filter((project) => project.status === "running").map((project) => ({ name: project.name, head: projectHead(project, state.workflows) }));
  return checklist(state.workflows, { now, paint: (kind, text) => paint(kind, replaceControlCharacters(text)), approval: command, projects });
}
/** Installs, redraws or removes the checklist above the editor: it shows while a project or a workflow runs, and for a failed session start. Passes a component factory only in TUI mode; RPC and non-TUI modes receive plain string arrays. */
export function syncWidget(s: SessionUiState, ui: Ui, mode: Mode) {
  const active = s.state?.workflows.some((workflow) => workflow.status === "running" || workflow.status === "cancelling") === true || s.state?.projects?.some((project) => project.status === "running") === true;
  if (!active && !s.startError) { if (s.widgetShown) { s.widgetShown = false; s.widget = undefined; ui.setWidget(WIDGET_KEY, undefined); } return; }
  if (mode !== "tui") {
    s.widgetShown = true;
    s.widget = undefined;
    const error = s.startError ? [replaceControlCharacters(`pi-teamwork: ${s.startError}`)] : [];
    const lines = [...error, ...checklistLines(s.state, Date.now(), (_kind, text) => text)];
    ui.setWidget(WIDGET_KEY, lines.length ? lines : undefined, { placement: "aboveEditor" });
    if (!lines.length) s.widgetShown = false;
    return;
  }
  if (s.widgetShown) { s.widget?.sync(); return; }
  s.widgetShown = true;
  ui.setWidget(WIDGET_KEY, (tui, theme) => {
    const paints: Record<ChecklistKind, (text: string) => string> = {
      header: (text) => theme.bold(theme.fg("accent", text)), running: (text) => theme.fg("accent", text), done: (text) => theme.fg("success", text),
      failed: (text) => theme.fg("error", text), aborted: (text) => theme.fg("muted", text), pending: (text) => theme.fg("muted", text),
      approval: (text) => theme.fg("warning", text), detail: (text) => theme.fg("dim", text), more: (text) => theme.fg("dim", text),
    };
    let timer: ReturnType<typeof setInterval> | undefined;
    // The elapsed times tick only while a task runs.
    const tick = () => {
      const running = s.state?.workflows.some((workflow) => workflow.tasks.some((task) => task.status === "running")) === true;
      if (running && !timer) { timer = setInterval(() => tui.requestRender(), 1000); timer.unref?.(); }
      else if (!running && timer) { clearInterval(timer); timer = undefined; }
    };
    const handle = { sync() { tick(); tui.requestRender(); } };
    s.widget = handle;
    tick();
    return {
      render(width: number) {
        const error = s.startError ? [theme.fg("error", replaceControlCharacters(`pi-teamwork: ${s.startError}`))] : [];
        return [...error, ...checklistLines(s.state, Date.now(), (kind, text) => paints[kind](text))].map((line) => truncateToWidth(line, width, "…"));
      },
      invalidate() {},
      dispose() { if (timer) clearInterval(timer); timer = undefined; if (s.widget === handle) s.widget = undefined; },
    };
  }, { placement: "aboveEditor" });
}
/** Stops the status watch and removes the checklist. */
export function stopStatusOf(sessionId: string, ui?: Ui) {
  const s = sessionStates.get(sessionId);
  stopStatus(s, STATUS, ui);
  if (s) { s.widget = undefined; s.widgetShown = false; s.state = undefined; }
  ui?.setWidget(WIDGET_KEY, undefined);
}
type SessionManager = ExtensionContext["sessionManager"];
/** Whether a workflow's result is still to enter the conversation. */
export const undelivered = (workflow: Readonly<Workflow>) =>
  workflow.async === true && !workflow.project && !workflow.notified && workflow.status !== "running" && workflow.status !== "cancelling" && workflow.tasks.every((task) => task.status !== "running");
/** Whether a project's end, or its question to the user, is still to enter the conversation. */
export const unreported = (project: Readonly<Project>) => (project.status === "done" || project.status === "failed" || project.status === "blocked") && !project.notified;
/** What has ended but waits, as the user left the branch it was started on: a key and the notice that tells the user of it. */
export function waitingResults(state: Readonly<WorkflowsState> | undefined, manager: SessionManager | undefined) {
  if (!state || !manager) return [];
  const away = (item: { anchor?: string | null }) => !onBranch(manager, item.anchor ?? null);
  // A user message is selected by going before it, so the way back is a point after the prompt, not the prompt.
  const place = (anchor: string | null | undefined) => {
    const entry = manager.getBranch(anchor ?? undefined).findLast((item) => item.type === "message" && item.message.role === "user");
    const content = entry?.type === "message" && entry.message.role === "user" ? entry.message.content : "";
    const text = typeof content === "string" ? content : content.flatMap((part) => part.type === "text" ? [part.text] : []).join(" ");
    return text.trim() ? `a point after "${preview(text)}"` : "the branch it was started on";
  };
  return [
    ...state.workflows.filter((workflow) => undelivered(workflow) && away(workflow)).map((workflow) => ({
      key: workflow.id,
      notice: `Teamwork workflow ${workflow.id} ${workflow.status} on another branch. Its result waits: go back with /tree to ${place(workflow.anchor)}, or ask me to read it.`
    })),
    ...(state.projects as Project[] | undefined ?? []).filter((project) => unreported(project) && away(project)).map((project) => ({
      key: `project ${project.name} ${project.endedAt}`,
      notice: project.status === "blocked"
        ? `Teamwork project ${project.name}, started on another branch, is blocked and waits for you: ${project.blocker?.reason ?? "no reason given"}. It needs: ${project.blocker?.needs ?? "not stated"}. Go back with /tree to ${place(project.anchor)} to answer, or run /teamwork resume ${project.name} [note].`
        : `Teamwork project ${project.name} ${project.status} on another branch. Its report waits: go back with /tree to ${place(project.anchor)}.`
    }))
  ];
}
/** The status-bar text while results wait. The checklist above the editor says all else. */
const waitingStatus = (count: number) => count ? `teamwork ${count} result${count === 1 ? "" : "s"} on another branch · /tree` : undefined;
/** Tells the user once of each result that waits, and shows how many do. */
export function showWaiting(s: SessionUiState, state: Readonly<WorkflowsState> | undefined) {
  const waiting = waitingResults(state, s.sessionManager), told = s.told ?? new Set();
  for (const item of waiting) if (!told.has(item.key)) s.ui?.notify(replaceControlCharacters(item.notice), "info");
  s.told = new Set(waiting.map((item) => item.key));
  s.ui?.setStatus(STATUS.status, waitingStatus(waiting.length));
}
/** Redraws on every workflow or parked-call change. */
export const statusView = (s: SessionUiState, ui: Ui, mode: Mode) => ({
  ...STATUS,
  doc: Workflows,
  onChange: (redraw: () => void) => onParkedChange(redraw),
  render(state: Readonly<WorkflowsState>) {
    s.state = state;
    syncWidget(s, ui, mode);
    return { status: waitingStatus(waitingResults(state, s.sessionManager).length), lines: [] };
  },
});
const waitLine = (call: ParkedCall): DetailLine => ({ kind: "approval", text: `   teamwork:${call.taskId} waits: ${preview(call.command)} (${call.reason}) · answer it in its prompt` });
/** The parked calls of a running project's orchestrator, which no workflow of it holds. */
const orchestratorParked = (project: Readonly<Project>, parked: Map<number, readonly ParkedCall[]>) => project.status === "running" && project.orchestrator ? parked.get(project.orchestrator.conversationId) ?? [] : [];
/** What a workflow's tasks are doing: status, time, a parked approval, the last tool call and when the worker last wrote. */
export async function describeWorkflow(runtime: DurableRuntime, workflow: Readonly<Workflow>, state: Readonly<WorkflowsState>, parked: Map<number, readonly ParkedCall[]>): Promise<DetailLine[]> {
  const now = Date.now();
  const lines: DetailLine[] = [
    {
      kind: "header",
      text: [
        `Workflow ${workflow.id}`,
        workflow.mode,
        workflow.status,
        ...(workflow.project ? [`${workflow.project} ${workflowKind(workflow)}`] : []),
        ...(workflow.messages?.length ? [`${workflow.messages.length} peer message${workflow.messages.length === 1 ? "" : "s"}`] : [])
      ].join(" · ")
    },
    { kind: "detail", text: `Queue    ${queueLine(state)}` },
    ...(workflow.review && workflow.reviewModel ? [{ kind: "detail" as const, text: `Review   ${workflow.reviewModel}${workflow.reviewThinking ? ` (${workflow.reviewThinking})` : ""}` }] : []),
  ];
  if (workflow.error) lines.push({ kind: "error", text: `Error    ${workflow.error}` });
  lines.push({ kind: "detail", text: "" });
  const names = taskNames(workflow.tasks);
  for (const [index, task] of workflow.tasks.entries()) {
    const job = state.jobs.find((item) => item.id === task.jobId);
    const approvals = job && task.status === "running" ? parked.get(job.conversationId) ?? [] : [];
    const time = task.startedAt === undefined ? "" : formatElapsed((task.status === "running" ? now : task.endedAt ?? now) - task.startedAt);
    lines.push({
      kind: approvals.length ? "approval" : task.status,
      text: `${MARK[approvals.length ? "approval" : task.status]} ${names[index]}  ${approvals.length ? "awaiting approval"
        : task.status}${time ? `  ${time}` : ""}  ${task.provider}/${task.modelId}${task.thinkingLevel ? ` (${task.thinkingLevel})` : ""}`,
      ...(job ? { dim: `job ${job.id}` } : {})
    });
    if (task.status === "pending") lines.push({ kind: "detail", text: `   ${brief(task.task)}` });
    if (task.error) lines.push({ kind: "failed", text: `   ${task.error}` });
    if (task.attemptedModels?.length) lines.push({ kind: "detail", text: `   on ${task.provider}/${task.modelId} after a temporary error on ${task.attemptedModels.join(", ")}` });
    // The command first, so a narrow pane cuts the commands' names rather than what waits.
    if (task.gateNote) lines.push({ kind: "warning", text: `   [gate warning: ${task.gateNote}]` });
    lines.push(...approvals.map(waitLine));
    if (!job || task.status !== "running") continue;
    const conversation = await runtime.harness.conversation(job.conversationId as ConversationId, BACKGROUND_CONTEXT);
    const recent = conversation ? (await conversation.entries({ order: "descending" }, 20, undefined, BACKGROUND_CONTEXT)).items : [];
    // Newest first: an entry's messages are oldest first, so they are turned too.
    const newest = recent.flatMap((entry) => [...entry.model ?? []].reverse());
    const stamped = newest.find((message) => typeof (message as { timestamp?: unknown }).timestamp === "number") as { timestamp: number } | undefined;
    const call = newest.flatMap((message) => message.role === "assistant" ? message.content.filter((part) => part.type === "toolCall").reverse() : []).at(0);
    if (stamped) lines.push({ kind: "detail", text: `   active ${formatElapsed(now - stamped.timestamp)} ago` });
    if (call) lines.push({ kind: "detail", text: `   call   ${call.name} ${callSummary(call.name, call.arguments)}` });
  }
  if (workflow.tasks.some((task) => task.status === "failed" || task.status === "aborted")) {
    const dirty = await uncommittedWork(workflow);
    if (dirty.length) lines.push({ kind: "detail", text: "" }, { kind: "section", text: "Uncommitted changes, possibly a stopped worker's partial work:" }, ...dirty.map((line) => ({ kind: "detail" as const, text: `  ${line}` })));
  }
  // Worker text (errors, tool calls) reaches the terminal through these lines: no escape sequence of it may run there.
  return lines.map((line) => ({ ...line, text: replaceControlCharacters(line.text), ...(line.dim ? { dim: replaceControlCharacters(line.dim) } : {}) }));
}
const RECENT_PROJECTS = 10;
/** The latest ten projects not archived and any older one still running, newest first. */
const recentProjects = (state: Readonly<WorkflowsState>) => [...state.projects ?? []].reverse().filter((project) => !project.archived).filter((project, index) => project.status === "running" || index < RECENT_PROJECTS);
const orchestratorLines = (project: Readonly<Project>, parked: Map<number, readonly ParkedCall[]>): DetailLine[] => {
  const own = orchestratorParked(project, parked);
  return own.length ? [{ kind: "section", text: "Orchestrator" }, ...own.map(waitLine)] : [];
};
/** Unless one workflow was asked for, each recent project by its milestones; then every workflow asked for, or the active ones, else the latest. */
export async function workflowStatus(runtime: DurableRuntime, id?: string) {
  const state = await runtime.harness.snapshot(Workflows, BACKGROUND_CONTEXT), now = Date.now();
  const recent = id || !state ? [] : recentProjects(state);
  // An ended project other than the newest is one line; those lines come together after the projects shown in full.
  const full = recent.filter((project, index) => shownInFull(project, index === 0)), ended = recent.filter((project) => !full.includes(project));
  const parked = parkedByConversation();
  const projects = [
    ...full.map((project) => plainDetail(projectLines(project, state!.workflows, now, orchestratorLines(project as Project, parked)))),
    ...(ended.length
      ? [
          plainDetail([
            { kind: "section", text: "Ended projects (/teamwork archive <name> hides one)" },
            ...ended.map((project) => projectLine(project, now))
          ])
        ]
      : [])
  ];
  if (!state?.workflows.length) return capOutput(projects.length ? projects.join("\n\n") : "No teamwork workflows.", "head").text;
  const active = state.workflows.filter((workflow) => workflow.status === "running" || workflow.status === "cancelling");
  const chosen = id ? state.workflows.filter((workflow) => workflow.id === id) : active.length ? active : state.workflows.slice(-1);
  if (!chosen.length) throw new Error(`Unknown workflow ${id}`);
  return capOutput([...projects, ...(await Promise.all(chosen.map(async (workflow) => plainDetail(await describeWorkflow(runtime, workflow, state, parked)))))].join("\n\n"), "head").text;
}
const PANE_WORKFLOWS = 10;
const PROJECT_MARK: Record<Project["status"], string> = { draft: MARK.pending, approved: MARK.pending, running: MARK.running, blocked: MARK.approval, done: MARK.done, failed: MARK.failed, stopped: MARK.aborted };
/** The pane's view, newest first: each recent project with its shown workflows indented under it, then the shown
 * workflows of no listed project. Shown are the latest ten workflows and any older one still active. A project row
 * stops the project; its workflows keep their own rows. */
export function paneSource(runtime: DrivableRuntime) {
  const host = guards();
  return {
    async load(): Promise<PaneWorkflow[]> {
      const state = await runtime.harness.snapshot(Workflows, BACKGROUND_CONTEXT);
      if (!state) return [];
      const parked = parkedByConversation();
      const isActive = (workflow: Readonly<Workflow>) => workflow.status === "running" || workflow.status === "cancelling";
      const shown = [...state.workflows].reverse().filter((workflow, index) => isActive(workflow) || index < PANE_WORKFLOWS);
      const projects = recentProjects(state), names = new Set(projects.map((project) => project.name));
      const row = (workflow: Readonly<Workflow>): PaneWorkflow => {
        const elapsed = workflow.startedAt === undefined ? [] : [formatElapsed((isActive(workflow) ? Date.now() : Math.max(workflow.startedAt, ...workflow.tasks.map((task) => task.endedAt ?? 0))) - workflow.startedAt)];
        const child = workflow.project !== undefined && names.has(workflow.project);
        return {
          id: workflow.id,
          active: isActive(workflow),
          mark: workflow.status === "done" ? MARK.done : workflow.status === "failed" ? MARK.failed : workflow.status === "cancelled" ? MARK.aborted : MARK.running,
          // Under its project a workflow is named by what it does there; the roles are in its detail.
          title: child
            ? [`${workflow.id}  ${workflowKind(workflow)}`, ...elapsed].join(" · ")
            : [
                `${workflow.id} ${workflow.mode} ${workflow.tasks.filter((task) => task.status === "done").length}/${workflow.tasks.length}`,
                rolesSummary(workflow.tasks),
                ...elapsed
              ].join(" · "),
          cwd: workflow.cwd,
          parked: workflow.tasks
            .flatMap((task) => {
              const job = state.jobs.find((item) => item.id === task.jobId);
              return (job && task.status === "running" ? parked.get(job.conversationId) ?? [] : []).map((call) => ({
                taskId: call.taskId,
                command: call.command
              }));
            })
            .sort((a, b) => a.taskId - b.taskId),
          ...(child ? { project: workflow.project } : {}),
        };
      };
      const rows = shown.map(row);
      // Each project, then its own workflows indented under it; the parked calls of its orchestrator and its running workflow are answered on the project row.
      return [...projects.flatMap((project) => {
        const children = rows.filter((item) => item.project === project.name), running = currentWorkflow(project, state.workflows);
        const own = orchestratorParked(project as Project, parked).map((call) => ({ taskId: call.taskId, command: call.command }));
        return [
          {
            id: PROJECT_ROW + project.name,
            active: project.status === "running",
            mark: PROJECT_MARK[project.status],
            title: `${project.name}  ${projectProgress(project)}`,
            cwd: project.cwd,
            parked: [...own, ...children.find((item) => item.id === running?.id)?.parked ?? []].sort((a, b) => a.taskId - b.taskId)
          },
          ...children
        ];
      }), ...rows.filter((item) => item.project === undefined)];
    },
    subscribe: (listener: () => void) => {
      // Workflow records and parked calls are both pushed: the document watch and the guards' task-graph listener.
      // The pane opens only when a workflow exists, so the document is already written.
      let stopped = false, watch: Awaited<ReturnType<typeof runtime.harness.watchDoc<WorkflowsState>>>;
      void runtime.harness.watchDoc(Workflows, BACKGROUND_CONTEXT).then((opened) => {
        watch = opened;
        if (stopped) return void opened?.stop();
        opened?.start(async (call) => { if (call.kind === "value") listener(); });
      }).catch(() => {});
      const unsubscribe = onParkedChange(listener);
      // Held as long as the pane is open: it answers teamwork's calls with a/d, and a guards prompt would take its keys.
      const release = host?.watch("teamwork") ?? (() => {});
      return () => { stopped = true; unsubscribe(); release(); void watch?.stop(); };
    },
    // Only the selected workflow reads worker transcripts and git, so a refresh stays cheap with many workflows.
    async detail(id: string): Promise<DetailLine[]> {
      const state = await runtime.harness.snapshot(Workflows, BACKGROUND_CONTEXT);
      if (!state) return [];
      if (id.startsWith(PROJECT_ROW)) {
        const project = state.projects?.find((item) => item.name === id.slice(PROJECT_ROW.length));
        if (!project) return [];
        const workflow = currentWorkflow(project, state.workflows) as Workflow | undefined, parked = parkedByConversation();
        return projectLines(project, state.workflows, Date.now(), [
          ...orchestratorLines(project as Project, parked),
          ...(workflow ? [{ kind: "section" as const, text: "Current workflow" }, ...await describeWorkflow(runtime, workflow, state, parked)] : [])
        ]);
      }
      const workflow = state.workflows.find((item) => item.id === id);
      return workflow ? await describeWorkflow(runtime, workflow, state, parkedByConversation()) : [];
    },
    ...(host ? { decide: (taskId: number, allow: boolean) => host.decide("teamwork", taskId, allow) } : {}),
    cancel: async (id: string) => { if (id.startsWith(PROJECT_ROW)) await runtime.projects!.stop(runtime, id.slice(PROJECT_ROW.length)); else await cancelWorkflows(runtime, new Set([id])); },
  };
}
