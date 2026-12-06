export type WorkflowTask = { status: "pending" | "running" | "done" | "failed" | "aborted"; output?: string; error?: string };
export type WorkflowState = { mode: "single" | "parallel" | "chain"; status: "running" | "done" | "failed" | "cancelling" | "cancelled"; tasks: WorkflowTask[]; error?: string };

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

const MARK: Record<WorkflowTask["status"] | "approval", string> = { pending: "○", running: "●", done: "✓", failed: "✗", aborted: "–", approval: "!" };
/**
 * The live checklist of running workflows, one task per line, at most `max` lines across them: a list cut short says how
 * many tasks it left out. `approval` marks a running task whose worker waits on a parked call. Empty once none runs.
 */
/** One line of a task: paths by their last segment, so the line says what the task does; the widget cuts it to the screen. */
// A path starts at a token boundary (the text's start, whitespace or an opening bracket or quote), so a URL is left whole.
export const brief = (task: string) => task.replace(/\s+/g, " ").replace(/(^|[\s("'\[{=])(?:~|\.{0,2})?(?:\/?[^\s/:("'\[\{=]+\/)+([^\s/]+)/g, (match, lead: string, name: string, offset: number, text: string) => /^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(text.slice(offset + lead.length)) ? match : lead + name);

export function checklist(workflows: readonly (Omit<WorkflowState, "tasks"> & { id: string; tasks: readonly (WorkflowTask & { role: string; task: string })[] })[], approval: (workflowId: string, index: number) => boolean = () => false, max = 7): string[] {
  const lines: string[] = [];
  for (const workflow of workflows.filter((item) => item.status === "running" || item.status === "cancelling")) {
    const done = workflow.tasks.filter((task) => task.status === "done").length;
    const failed = workflow.tasks.filter((task) => task.status === "failed" || task.status === "aborted").length;
    lines.push(`${workflow.id} · ${workflow.mode} · ${done}/${workflow.tasks.length} done${failed ? ` · ${failed} failed` : ""}${workflow.status === "cancelling" ? " · cancelling" : ""}`);
    workflow.tasks.forEach((task, index) => {
      const mark = task.status === "running" && approval(workflow.id, index) ? MARK.approval : MARK[task.status];
      lines.push(`  ${mark} ${task.role}: ${brief(task.task)}${mark === MARK.approval ? " (awaiting approval)" : ""}`);
    });
  }
  return lines.length > max ? [...lines.slice(0, max - 1), `  ⋮ ${lines.length - max + 1} more`] : lines;
}
