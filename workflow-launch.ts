import { getAgentDir, type AgentToolUpdateCallback } from "@earendil-works/pi-coding-agent";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ModelThinkingLevel } from "@earendil-works/pi-ai";
import { replaceControlCharacters } from "@earendil-works/pi-tui";
import { dirname, join } from "node:path";
import { createWorktree } from "@minhtri2710/pi-durable-shared/worktree";
import { resolveModel } from "@minhtri2710/pi-durable-shared/model";
import { readLevels, resolveLevel } from "@minhtri2710/pi-durable-shared/levels";
import { guards, type ParkedCall } from "@minhtri2710/pi-durable-shared/guards-host";
import { plain, preview } from "@minhtri2710/pi-durable-shared/status";
import { JUDGMENT, NO_WEAKENING, orderWorkerInstructions, projectRulesBlock } from "@minhtri2710/pi-durable-shared/worker-prompts";
import { selectWorkerTools } from "@minhtri2710/pi-durable-shared/worker-tools";
import { type DurableRuntime } from "@minhtri2710/pi-durable-shared/durable-runtime";
import { builtInTools, capOutput, peerInstructions, peerNames, pickModel, worktreeTasks } from "./workflow-utils.ts";
import { activeTaskSlots, prunable } from "./workflow-state.ts";
import { normalizeOwned, ownershipConflicts, porcelainPaths } from "./ownership.ts";
import { gitFolder, refuseLinks, refuseRefLinks, refuseSnapshotLinks, snapshotTree, MAX_TASKS, type GateTag, type Project } from "./project-runner.ts";
import { DEFAULT_ROLES, type DrivableRuntime, MAX_CONCURRENCY, MAX_WORKFLOWS, SCRATCH_ONLY, type Task, type WorkParams, type Workflow, type WorkflowEnv, Workflows, type WorkflowsState, peered } from "./workflow-doc.ts";
import { drive, run } from "./workflow-drive.ts";

/** Builds a workflow from a tool call, launches it, and waits for and reports its result. */
/**
 * A task's instructions: the project's AGENTS.md rules and the rules every worker of the workflow shares first, then its
 * role's text; the caller appends the per-task details. Workers of one workflow then share the longest prompt-cache prefix.
 */
function withRules(instructions: string, cwd: string, extraStatic?: string) {
  return orderWorkerInstructions({ rules: projectRulesBlock(cwd, getAgentDir()), shared: [JUDGMENT, extraStatic].filter(Boolean).join("\n\n"), specific: instructions });
}
/** Each worker's parked calls, oldest first: a worker with parallel tool calls can park several at once. */
export function groupParked(calls: readonly ParkedCall[]) {
  const grouped = new Map<number, ParkedCall[]>();
  for (const call of [...calls].sort((a, b) => a.taskId - b.taskId)) grouped.set(call.conversationId, [...(grouped.get(call.conversationId) ?? []), call]);
  return grouped;
}
export const parkedByConversation = () => groupParked(guards()?.pending("teamwork") ?? []);
/** Calls `listener` whenever the guards' parked calls for teamwork change; a no-op without pi-guards. */
export const onParkedChange = (listener: () => void) => guards()?.subscribe("teamwork", listener) ?? (() => {});
export const queueLine = (state: Readonly<WorkflowsState>) => {
  const running = state.jobs.filter((job) => job.status === "running").length;
  const queued = state.workflows
    .filter((workflow) => workflow.status === "running")
    .reduce((
      count, workflow) =>
        count +
        (workflow.mode === "chain"
          ? Number(workflow.tasks.some((task) => task.status === "pending"))
          : workflow.tasks.filter((task) => task.status === "pending").length),
      0);
  return `${running} running, ${queued} queued (at most ${MAX_CONCURRENCY} at once)`;
};
const files = (count: number) => `${count} file${count === 1 ? "" : "s"}`;
const named = (paths: readonly string[]) => `${paths.slice(0, 5).join(", ")}${paths.length > 5 ? `, … ${paths.length - 5} more` : ""}`;
/** A snapshot tree of `cwd` and its commit to compare a workflow's end with, or none outside a git repository or when git fails. */
export async function launchBaseline(cwd: string, signal?: AbortSignal): Promise<Pick<Workflow, "baseline" | "head">> {
  const taken = await snapshotTree(cwd, undefined, signal);
  if ("error" in taken) return {};
  const git = async (...args: string[]) => (await run("git", ["-C", cwd, ...args], { signal })).stdout.trim();
  // Exit 1 says there is no commit yet: the empty tree stands for it. Any other failure leaves head unknown.
  const head = await git("rev-parse", "--verify", "--quiet", "HEAD").catch((error) => error?.code === 1 ? git("hash-object", "-t", "tree", "/dev/null") : undefined).catch(() => undefined);
  return { baseline: taken.tree, ...(head ? { head } : {}) };
}
/**
 * What a workflow that did not finish left uncommitted, so a stopped worker's partial work is not lost: in its directory,
 * each still-dirty file that changed since its launch snapshot (pre-existing dirt counts only if it changed again), and
 * each file uncommitted at launch that changed and is clean now, since the user's own edits may be lost; in each of its
 * tasks' own worktrees, made clean at launch, every uncommitted file.
 */
export async function uncommittedWork(workflow: Readonly<Pick<Workflow, "cwd" | "baseline" | "head">> & { tasks: readonly { cwd?: string; branch?: string }[] }, signal?: AbortSignal): Promise<string[]> {
  const git = async (path: string, args: string[]) => (await run("git", ["--no-optional-locks", "-C", path, ...args], { signal, maxBuffer: 64 * 1024 * 1024 })).stdout;
  const dirtyPaths = async (path: string) => porcelainPaths(await git(path, ["status", "--porcelain", "--no-renames", "-uall", "-z"]));
  const main = async () => {
    if (!workflow.baseline) {
      const dirty = (await dirtyPaths(workflow.cwd).catch(() => [])).length;
      const link = dirty ? await refuseSnapshotLinks(workflow.cwd, undefined, signal).then(() => "", (error: Error) => `: ${error.message}`) : "";
      return dirty ? `${workflow.cwd}: ${files(dirty)} uncommitted (no launch snapshot${link}, so changes made before the workflow may be among them)` : undefined;
    }
    const now = await snapshotTree(workflow.cwd, undefined, signal);
    if ("error" in now) return `${workflow.cwd}: uncommitted changes not checked: ${now.error}`;
    try {
      const base = workflow.baseline, differing = ["diff", "--name-only", "--no-renames", "--no-relative", "-z"];
      const [difference, dirty, before] = await Promise.all([
        git(workflow.cwd, [...differing, base, now.tree]),
        dirtyPaths(workflow.cwd),
        // Without a known launch commit, no file is claimed to have been uncommitted.
        workflow.head ? git(workflow.cwd, [...differing, workflow.head, base]) : "",
      ]);
      const changed = difference.split("\0").filter(Boolean), pending = new Set(dirty), own = new Set(before.split("\0"));
      const left = changed.filter((path) => pending.has(path)), gone = changed.filter((path) => !pending.has(path) && own.has(path));
      return [
        ...(left.length ? [`${workflow.cwd}: ${files(left.length)} changed since the workflow started, uncommitted: ${named(left)}`] : []),
        ...(gone.length ? [`${workflow.cwd}: ${files(gone.length)} uncommitted before the workflow started, changed since and no longer uncommitted (committed, reverted or stashed): ${named(gone)}`] : []),
      ];
    } catch {
      return `${workflow.cwd}: uncommitted changes not checked: Git could not compare the launch snapshot and current status`;
    }
  };
  const trees = [...new Set(workflow.tasks.flatMap((task) => task.branch && task.cwd ? [task.cwd] : []))];
  const lines = await Promise.all([main(), ...trees.map(async (path) => {
    const dirty = (await dirtyPaths(path).catch(() => [])).length;
    return dirty ? `${path}: ${files(dirty)} uncommitted in the task's worktree` : undefined;
  })]);
  return lines.flat().filter((line) => line !== undefined);
}
export async function waitForWorkflow(runtime: DurableRuntime, id: string, signal: AbortSignal | undefined, onUpdate?: AgentToolUpdateCallback<Workflow>) {
  const stopped = `Stopped waiting; durable workflow ${id} continues in the background. Check it with teamwork_status, or cancel it with /teamwork cancel.`;
  const watch = await runtime.harness.watchDoc(Workflows, BACKGROUND_CONTEXT);
  if (!watch) throw new Error("Workflow record disappeared");
  return await new Promise<Workflow>((resolve, reject) => {
    let done = false, last = "";
    const finish = (error?: Error, workflow?: Workflow) => { if (done) return; done = true; unsubscribe(); signal?.removeEventListener("abort", abort); void watch.stop(); if (error) reject(error); else resolve(workflow!); };
    const abort = () => finish(new Error(stopped));
    const check = (state: Readonly<WorkflowsState>) => {
      const parked = parkedByConversation();
      if (done) return;
      const workflow = state.workflows.find((item) => item.id === id);
      if (!workflow) return finish(new Error("Workflow record disappeared"));
      const tasks = workflow.tasks.map((task, index) => {
        const approvals = task.status === "running" ? parked.get(state.jobs.find((job) => job.id === task.jobId)?.conversationId ?? -1) ?? [] : [];
        return approvals.length
          ? [
              `${index + 1}. ${task.role} awaiting approval:`,
              ...approvals.map((
                approval) =>
                  `   teamwork:${approval.taskId} (${replaceControlCharacters(approval.reason)}): ${preview(approval.command, 100)}`
            )].join("\n")
          : `${index + 1}. ${task.role} ${task.status}`;
      });
      const progress = `${workflow.status}\n${tasks.join("\n")}`;
      if (progress !== last) { last = progress; onUpdate?.({ content: [{ type: "text", text: `Teamwork ${id}: ${workflow.status} · ${queueLine(state)}\n${tasks.join("\n")}` }], details: workflow }); }
      if (workflow.status !== "running" && workflow.status !== "cancelling" && !workflow.tasks.some((task) => task.status === "running")) finish(undefined, workflow as Workflow);
    };
    // A parked approval changes no workflow record; the guards say when their list changes.
    const unsubscribe = onParkedChange(() => check(watch.value));
    if (signal?.aborted) return abort();
    signal?.addEventListener("abort", abort, { once: true });
    void watch.closed.then(() => finish(new Error(stopped)));
    watch.start(async (call) => { if (call.kind === "value") check(call.value); });
    check(watch.value);
  });
}
/** A report followed by what a stopped worker left uncommitted (see uncommittedWork), when there is any. */
export const withDirty = (report: string, dirty: readonly string[]) => `${report}${dirty.length ? `\n\nUncommitted changes, possibly a stopped worker's partial work:\n${dirty.join("\n")}` : ""}`;
/** A workflow's tasks as the report the model reads: each one's state, branch, gate warning and output, capped to Pi's output budget. */
export function reportOf(workflow: Readonly<Workflow>) {
  const exchanged = workflow.messages?.length ? `\n\n${workflow.messages.length} peer message${workflow.messages.length === 1 ? "" : "s"} exchanged.` : "";
  const full =
    workflow.tasks
      .map((
        task, index) =>
          `### ${index + 1}. ${task.role} [${task.status}]${task.jobId ? ` job ${task.jobId}` : ""}${task.branch ? ` · branch ${
            task.branch} at ${task.cwd}` : ""}${task.error ? `\nError: ${task.error}` : ""}${task.gateNote ? `\n[gate warning: ${task.gateNote}]` : ""}\n${task.output ?? "(no output)"}`
      ).join("\n\n") + exchanged;
  return capOutput(full, "head").text;
}
/**
 * Stores `workflow`, starts it, and either waits for it or, for an async one, returns at once: its result then comes
 * as one follow-up message (see `deliverAsync`). The worktrees made for it go when it cannot be stored.
 */
export async function launch(
  runtime: DrivableRuntime,
  workflow: Workflow,
  trees: readonly { undo(): Promise<void> }[],
  signal: AbortSignal | undefined,
  onUpdate: AgentToolUpdateCallback<Workflow> | undefined,
  check?: (state: WorkflowsState) => void
) {
  try {
    await runtime.harness.commit(async (tx) => {
      const current = await tx.doc(Workflows);
      check?.(current);
      const active = activeTaskSlots(current.workflows);
      const requested = workflow.mode === "chain" ? 1 : workflow.tasks.length;
      if (active + requested > MAX_TASKS) throw new Error(`At most ${MAX_TASKS} active teamwork task slots are allowed`);
      // A follow-up takes a conversation only while nothing else runs or waits to run in it; checked here, in the commit that stores it, so two sends cannot both pass.
      for (const task of workflow.tasks) {
        if (task.resume === undefined) continue;
        const busy =
          current.jobs.some((job) => job.conversationId === task.resume && job.status === "running") ||
          current.workflows.some((
            other) =>
              other.status === "running" &&
              other.tasks.some((item) => item.resume === task.resume && (item.status === "pending" || item.status === "running")));
        if (busy) throw new Error("That worker is still running another message; wait for it, or read it with teamwork_transcript");
      }
      current.workflows.push(workflow);
      if (current.workflows.length > MAX_WORKFLOWS) {
        const removable = current.workflows.filter(prunable);
        const dropCount = Math.min(removable.length, current.workflows.length - MAX_WORKFLOWS);
        if (dropCount > 0) {
          const dropIds = new Set(removable.slice(0, dropCount).map((item) => item.id));
          current.workflows = current.workflows.filter((item) => !dropIds.has(item.id));
          current.jobs = current.jobs.filter((job) => !dropIds.has(job.workflowId));
        }
      }
    }, BACKGROUND_CONTEXT);
  } catch (error) { await Promise.all(trees.map((tree) => tree.undo())); throw error; }
  await drive(runtime);
  if (workflow.async) {
    // The update names the workflow, as a waiting call's do.
    onUpdate?.({ content: [{ type: "text", text: `Teamwork ${workflow.id}: started` }], details: workflow });
    const structured = { mode: workflow.mode, workflowId: workflow.id, status: "running" as const, async: true };
    return { content: [{ type: "text" as const, text: `Started workflow ${workflow.id} in the background. Its result arrives as a follow-up message; check it with teamwork_status.` }], details: structured, structuredContent: structured };
  }
  const result = await waitForWorkflow(runtime, workflow.id, signal, onUpdate);
  const dirty = result.status === "done" ? [] : await uncommittedWork(result, signal);
  const structured = {
    mode: result.mode,
    workflowId: result.id,
    status: result.status,
    ...(result.error ? { error: result.error } : {}),
    tasks: result.tasks.map((task) => ({
      role: task.role,
      status: task.status,
      ...(task.jobId ? { jobId: task.jobId } : {}),
      ...(task.output !== undefined ? { output: plain(task.output) } : {}),
      ...(task.error ? { error: plain(task.error) } : {}),
      ...(task.gateNote ? { gateNote: plain(task.gateNote) } : {}),
      ...(task.branch ? { branch: task.branch } : {}),
      ...(task.cwd ? { cwd: task.cwd } : {}),
    })),
    ...(dirty.length ? { uncommitted: dirty } : {}),
  };
  return {
    content: [{ type: "text" as const, text: capOutput(plain(withDirty(reportOf(result), dirty)), "head").text }],
    details: {
      mode: result.mode,
      workflowId: result.id,
      status: result.status,
      error: result.error,
      tasks: result.tasks,
      uncommitted: dirty
    },
    structuredContent: structured
  };
}
/** Checks `params`, resolves each task's role, model and owned paths, makes its worktrees and scratch directory, and builds the workflow `launch` stores. The runtime opens after the arguments pass their checks. */
export async function prepareWorkflow(open: () => Promise<DrivableRuntime>, env: WorkflowEnv, params: WorkParams, gate?: GateTag) {
  if (params.mode === "single" && params.tasks.length !== 1) throw new Error("Single mode requires exactly one task");
  if (params.reviewModel && !params.review) throw new Error("reviewModel needs review: true");
  if (params.reviewThinking && !params.review) throw new Error("reviewThinking needs review: true");
  const runtime = await open();
  const state = await runtime.harness.snapshot(Workflows, BACKGROUND_CONTEXT);
  const roles = new Map([...Object.entries(state?.roles ?? {}), ...DEFAULT_ROLES]);
  const session = env.model;
  if (!session) throw new Error("Select a Pi model before starting a Durable worker");
  // Checked like a task's model, so a typo or a model without credentials starts nothing.
  if (params.reviewModel) resolveModel(env.modelRegistry, params.reviewModel);
  const levels = readLevels();
  const hasChecks = Boolean(params.review || params.testCommand?.trim());
  const validated = params.tasks.map((task) => {
    const role = roles.get(task.role);
    if (!role) throw new Error(`Unknown role "${task.role}"; define it with teamwork_define_role first`);
    const owns = task.owns ? normalizeOwned(env.cwd, task.owns) : SCRATCH_ONLY.has(task.role) ? [] : undefined;
    return { task, role, owns };
  });
  if (params.mode === "parallel") {
    const names = peerNames(params.tasks), [conflict] = ownershipConflicts(env.cwd, validated.map((entry, index) => ({ name: names[index], owns: entry.owns })));
    if (conflict) throw new Error(`Tasks ${conflict.a} and ${conflict.b} own overlapping paths: ${conflict.pathA} and ${conflict.pathB}`);
  }
  const tasks: Task[] = await Promise.all(validated.map(async ({ task, role, owns }) => {
    // The task's tools replace the role's; the expanded names are what the worker gets. A custom role keeps its list as given.
    const tools = (await selectWorkerTools(task.tools ?? (DEFAULT_ROLES.has(task.role) ? builtInTools(role.tools) : role.tools), getAgentDir())).map((tool) => tool.name);
    // Task over role over session, each a named model over its level's least busy available one, checked here so a model that is
    // missing or has no credentials starts nothing; a level with no available model falls through to the next choice.
    const taskLevel = task.model ? undefined : resolveLevel(env.modelRegistry, task.level, levels);
    const roleLevel = task.model || taskLevel || role.model ? undefined : resolveLevel(env.modelRegistry, role.level, levels);
    const { provider, modelId } = resolveModel(env.modelRegistry, pickModel(`${session.provider}/${session.id}`, role.model ?? roleLevel?.spec, task.model ?? taskLevel?.spec));
    return {
      role: task.role,
      task: task.task,
      instructions: withRules(role.instructions, env.cwd, hasChecks ? NO_WEAKENING : undefined),
      tools,
      ...(owns ? { owns } : {}),
      provider,
      modelId,
      thinkingLevel: pickModel<ModelThinkingLevel>(
        env.thinkingLevel ?? "medium",
        role.thinking ?? roleLevel?.thinking,
        task.thinking ?? taskLevel?.thinking
      ), status: "pending" as const
    };
  }));
  const id = crypto.randomUUID().slice(0, 8);
  const trees: Awaited<ReturnType<typeof createWorktree>>[] = [];
  try {
    const separate = worktreeTasks(params.mode, params.worktree, tasks);
    // Outside a repository createWorktree says so.
    const folder = separate.length ? await gitFolder(env.cwd).catch(() => undefined) : undefined;
    if (folder) { refuseLinks(dirname(folder), join(folder, "worktrees")); refuseLinks(dirname(folder), join(folder, "config")); refuseRefLinks(folder, "refs/heads/teamwork"); }
    for (const index of separate) {
      const tree = await createWorktree(env.cwd, "teamwork", `${id}-${index}`, " (pass worktree: false to share the directory)");
      trees.push(tree);
      tasks[index].cwd = tree.cwd;
      tasks[index].branch = tree.branch;
      tasks[index].instructions += `\n\nYour working directory is an isolated git worktree on branch ${tree.branch}. Commit your changes there; the parent merges them.`;
    }
  } catch (error) { await Promise.all(trees.map((tree) => tree.undo())); throw error; }
  for (const [index, task] of tasks.entries()) {
    task.scratch = join(task.cwd ?? env.cwd, ".teamwork", "scratch", `${id}-${index + 1}`);
    // A challenger or verifier without owned paths owns none: it writes only to its scratch directory. Any other task without owns is unrestricted.
    const limit = !task.owns
      ? ""
      : `${task.owns.length ? `You own ${task.owns.join(", ")}: edit and write only there and in your scratch directory`
        : "You may edit and write only in your scratch directory"}; any other edit or write is blocked, and a command that changes another file is flagged in your report. `;
    task.instructions += `\n\n${limit}Your scratch directory is ${task.scratch}: keep helper scripts, notes and logs there, not in the repository.`;
  }
  if (hasChecks) for (const task of tasks) task.instructions += `\n\nYour answer is checked${params.testCommand?.trim() ? ` by running ${params.testCommand.trim()}` : ""}${params.review ? " and by a reviewer" : ""}.`;
  const workflow: Workflow = {
    id,
    mode: params.mode,
    cwd: env.cwd,
    ...await launchBaseline(env.cwd),
    ...(gate ? { gate } : {}),
    ...(params.async ? { async: true } : {}),
    ...(env.anchor !== undefined ? { anchor: env.anchor } : {}),
    ...env.settings,
    ...(params.review
      ? {
          review: true,
          ...(params.reviewModel ? { reviewModel: params.reviewModel } : {}),
          ...(params.reviewThinking ? { reviewThinking: params.reviewThinking } : {})
        }
      : {}),
    ...(params.testCommand?.trim() ? { testCommand: params.testCommand.trim() } : {}),
    tasks,
    status: "running",
    startedAt: Date.now()
  };
  if (peered(workflow)) { const names = peerNames(tasks); for (const [index, task] of tasks.entries()) task.instructions += peerInstructions(names[index], names); }
  return { runtime, workflow, trees };
}
/** A project orchestrator's delegation or a gate: the shared launch path on the project's stored model and settings, async, tagged with the project, the orchestrator its report goes to and the gate it is. */
export async function delegate(runtime: DurableRuntime, project: Readonly<Project>, caller: number, params: Pick<WorkParams, "mode" | "tasks">, check: (state: WorkflowsState, workflow: Readonly<Workflow>) => void, gate?: GateTag) {
  const registry = (runtime as DrivableRuntime).modelRegistry;
  if (!registry || !project.model) throw new Error("The teamwork runtime has no model registry or the project no model");
  const { workflow, trees } = await prepareWorkflow(
    async () => runtime,
    {
      cwd: project.cwd,
      modelRegistry: registry,
      model: { provider: project.model.provider, id: project.model.modelId },
      thinkingLevel: project.thinking,
      settings: project.settings ?? {}
    },
    { ...params, async: true },
    gate);
  Object.assign(workflow, { project: project.name, orchestratorConversation: caller });
  await launch(runtime, workflow, trees, undefined, undefined, (state) => check(state, workflow));
  return workflow.id;
}
