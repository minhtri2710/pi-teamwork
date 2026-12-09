/** `startedAt` and `endedAt` are epoch milliseconds; a task that never started has neither, and an unfinished one has no `endedAt`. */
export type WorkflowTask = { status: "pending" | "running" | "done" | "failed" | "aborted"; startedAt?: number; endedAt?: number; output?: string; error?: string };
export type WorkflowState = { mode: "single" | "parallel" | "chain"; status: "running" | "done" | "failed" | "cancelling" | "cancelled"; tasks: WorkflowTask[]; startedAt?: number; error?: string };

/**
 * Whether a workflow may be dropped from the stored list when it grows past its cap: only one that is over and, when it
 * runs in the background, already reported to the model. A running or cancelling workflow still has jobs to settle, and an
 * async one not yet `notified` would lose its result if dropped, since the follow-up reads it from the list.
 */
export function prunable(workflow: Pick<WorkflowState, "status"> & { tasks?: readonly Pick<WorkflowTask, "status">[]; async?: boolean; notified?: boolean }) {
  if (workflow.status === "running" || workflow.status === "cancelling") return false;
  // A failed or cancelled workflow can still have a task whose job has not settled.
  if (workflow.tasks?.some((task) => task.status === "running")) return false;
  return !workflow.async || workflow.notified === true;
}

export function activeTaskSlots(workflows: readonly WorkflowState[]) {
  return workflows.reduce((count, workflow) => count + (workflow.mode === "chain"
    ? Number(workflow.status === "running" || workflow.tasks.some((task) => task.status === "running"))
    : workflow.tasks.filter((task) => task.status === "running" || (workflow.status === "running" && task.status === "pending")).length), 0);
}

export function nextPendingTask(workflows: readonly (WorkflowState & { id: string })[]) {
  for (const workflow of workflows) {
    if (workflow.status !== "running" || (workflow.mode === "chain" && workflow.tasks.some((task) => task.status === "running"))) continue;
    const index = workflow.tasks.findIndex((task) => task.status === "pending");
    if (index >= 0) return { workflowId: workflow.id, index };
  }
}

/** A cancelling workflow is cancelled once nothing of it runs; `running` is the caller's view of that (its tasks or its jobs). */
export function finishCancelling(workflow: Pick<WorkflowState, "status">, running: boolean) {
  if (workflow.status === "cancelling" && !running) workflow.status = "cancelled";
}

/** Settles a task that runs, or one that failed to start (pending): the workflow's own state decides what the outcome means. */
export function settleWorkflowTask(workflow: WorkflowState, index: number, status: "done" | "failed" | "aborted", output?: string, error?: string) {
  const task = workflow.tasks[index];
  if (!task || (task.status !== "running" && task.status !== "pending")) return false;
  if (task.startedAt !== undefined) task.endedAt = Date.now();
  if (workflow.status === "cancelling" || workflow.status === "cancelled") {
    task.status = "aborted";
    delete task.output;
    delete task.error;
    finishCancelling(workflow, workflow.tasks.some((entry) => entry.status === "running"));
    return false;
  }
  if (workflow.status === "failed") {
    // A sibling of the failure stopped; one that failed on its own says so, as its job record does.
    task.status = status === "failed" ? "failed" : "aborted";
    delete task.output;
    if (status === "failed" && error !== undefined) task.error = error;
    else delete task.error;
    return false;
  }
  if (workflow.status !== "running") return false;
  task.status = status;
  if (output === undefined) delete task.output;
  else task.output = output;
  if (error === undefined) delete task.error;
  else task.error = error;
  if (status === "failed" || status === "aborted") {
    workflow.status = "failed";
    if (error !== undefined) workflow.error = error;
    else if (status === "aborted") workflow.error = "Worker aborted";
    for (const pending of workflow.tasks) if (pending.status === "pending") pending.status = "aborted";
  } else if (workflow.tasks.every((entry) => entry.status === "done")) workflow.status = "done";
  return status === "failed" || status === "aborted";
}

export function cancelWorkflow(workflow: WorkflowState) {
  if (workflow.status !== "running") return false;
  workflow.status = "cancelling";
  for (const task of workflow.tasks) if (task.status === "pending") task.status = "aborted";
  finishCancelling(workflow, workflow.tasks.some((task) => task.status === "running"));
  return true;
}

export const MARK: Record<WorkflowTask["status"] | "approval", string> = { pending: "○", running: "●", done: "✓", failed: "✗", aborted: "–", approval: "!" };
/** One line of a task: paths by their last segment, so the line says what the task does; the widget cuts it to the screen. */
// A path starts at a token boundary (the text's start, whitespace or an opening bracket or quote), so a URL is left whole.
export const brief = (task: string) => task.replace(/\s+/g, " ").replace(/(^|[\s("'\[{=])(?:~|\.{0,2})?(?:\/?[^\s/:("'\[\{=]+\/)+([^\s/]+)/g, (match, lead: string, name: string, offset: number, text: string) => /^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(text.slice(offset + lead.length)) ? match : lead + name);

/** Each task's role, numbered `#k` (its order among that role) only when the role repeats in the workflow. */
export const taskNames = (tasks: readonly { role: string }[]) => tasks.map((task, index) => tasks.filter((other) => other.role === task.role).length > 1 ? `${task.role} #${tasks.slice(0, index).filter((other) => other.role === task.role).length + 1}` : task.role);
/** A workflow's roles, each once in the order they first appear, with a `×n` when a role has several tasks: `explorer, worker ×2`. */
export const rolesSummary = (tasks: readonly { role: string }[]) => [...new Set(tasks.map((task) => task.role))].map((role) => { const count = tasks.filter((task) => task.role === role).length; return count > 1 ? `${role} ×${count}` : role; }).join(", ");
/** A duration for a status line: `45s`, `3m12s`, `1h05m`. */
export function formatElapsed(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000)), h = Math.floor(total / 3600), m = Math.floor((total % 3600) / 60), s = total % 60;
  if (h) return `${h}h${String(m).padStart(2, "0")}m`;
  return m ? `${m}m${String(s).padStart(2, "0")}s` : `${s}s`;
}
/** The parts of the checklist that take their own colour; `paint` wraps one whole segment of a line. */
export type ChecklistKind = "header" | "running" | "done" | "failed" | "aborted" | "pending" | "approval" | "detail" | "more";
export type ChecklistWorkflow = Omit<WorkflowState, "tasks"> & { id: string; project?: string; tasks: readonly (WorkflowTask & { role: string; task: string })[] };

/**
 * The live checklist of running workflows, at most `max` lines across them; a cut list says how many lines it left out.
 * Each running project in `projects` comes first, as its `head` line with its running workflows indented under it; the
 * workflows of no such project follow. Each workflow has a header (progress, time since it started, queue) and a line per
 * task: its mark, role, time and what it does, or why it failed. `approval` gives the command a running task's worker
 * waits on, when pi-guards parked one. The first line ends in `· /teamwork`. Empty once no project or workflow runs.
 */
export function checklist(workflows: readonly ChecklistWorkflow[], options: { now: number; paint?: (kind: ChecklistKind, text: string) => string; approval?: (workflowId: string, index: number) => string | undefined; max?: number; projects?: readonly { name: string; head: string }[] }): string[] {
  const { now, paint = (_kind, text) => text, approval = () => undefined, max = 7, projects = [] } = options;
  const lines: string[] = [], active = workflows.filter((item) => item.status === "running" || item.status === "cancelling");
  for (const project of projects) {
    lines.push(paint("header", project.head));
    for (const workflow of active.filter((item) => item.project === project.name)) lines.push(...workflowLines(workflow, "  "));
  }
  for (const workflow of active.filter((item) => !projects.some((project) => project.name === item.project))) lines.push(...workflowLines(workflow, ""));
  if (lines.length) lines[0] += paint("header", " · /teamwork");
  return lines.length > max ? [...lines.slice(0, max - 1), paint("more", `  ⋮ ${lines.length - max + 1} more`)] : lines;
  function workflowLines(workflow: ChecklistWorkflow, indent: string) {
    const lines: string[] = [];
    const count = (...statuses: WorkflowTask["status"][]) => workflow.tasks.filter((task) => statuses.includes(task.status)).length;
    const parked = workflow.tasks.map((task, index) => task.status === "running" ? approval(workflow.id, index) : undefined);
    const waiting = parked.filter((command) => command !== undefined).length;
    const failed = count("failed", "aborted"), queued = count("pending");
    const head = [`${MARK.running} ${workflow.id}`, workflow.mode, `${count("done")}/${workflow.tasks.length} done`, ...(failed ? [`${failed} failed`] : []), ...(workflow.startedAt === undefined ? [] : [formatElapsed(now - workflow.startedAt)]), ...(queued ? [`${queued} queued`] : []), ...(workflow.status === "cancelling" ? ["cancelling"] : [])].join(" · ");
    lines.push(paint("header", indent + head) + (waiting ? paint("approval", ` · ${waiting} awaiting approval`) : ""));
    const labels = taskNames(workflow.tasks), nameWidth = Math.max(0, ...labels.map((label) => label.length)), names = labels.map((label) => label.padEnd(nameWidth));
    const time = (task: ChecklistWorkflow["tasks"][number]) => task.status === "pending" ? "queued" : task.startedAt === undefined ? "" : formatElapsed((task.status === "running" ? now : task.endedAt ?? now) - task.startedAt);
    const times = workflow.tasks.map((task, index) => parked[index] === undefined ? time(task) : "awaiting approval");
    const width = Math.max(0, ...times.filter((_, index) => parked[index] === undefined).map((text) => text.length));
    workflow.tasks.forEach((task, index) => {
      const awaiting = parked[index] !== undefined;
      const detail = awaiting ? parked[index]!.replace(/\s+/g, " ") : task.status === "failed" && task.error ? task.error.split("\n")[0] : brief(task.task).split(/\.\s/)[0];
      const lead = `${indent}  ${MARK[awaiting ? "approval" : task.status]} ${names[index]}${width ? `  ${times[index].padEnd(width)}` : ""}`;
      lines.push(paint(awaiting ? "approval" : task.status, detail ? lead : lead.trimEnd()) + (detail ? paint("detail", `  ${detail}`) : ""));
    });
    return lines;
  }
}
