import { Type, type Static } from "typebox";
import { getAgentDir, type ExtensionAPI, type ExtensionContext, type ExtensionToolContext, type ModelRegistry } from "@earendil-works/pi-coding-agent";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import type { ModelThinkingLevel } from "@earendil-works/pi-ai";
import { replaceControlCharacters, truncateToWidth } from "@earendil-works/pi-tui";
import { defineDoc, defineSignal, type CompactionSettings, type Conversation, type ConversationId, type Cursor, type EntryId, type EntryRecord, type Extension, type Page, type SubmissionId, type ToolRegistration } from "@earendil-works/pi-durable";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { searchTools } from "@minhtri2710/pi-durable-shared/search-tools";
import { createWorktree } from "@minhtri2710/pi-durable-shared/worktree";
import { parseModel, resolveModel } from "@minhtri2710/pi-durable-shared/model";
import { fallbackModel, isTransientModelError, readLevels, reportModelFallback, resolveLevel, TASK_LEVELS, type ModelFallback, type TaskLevel } from "@minhtri2710/pi-durable-shared/levels";
import { guards, type ParkedCall } from "@minhtri2710/pi-durable-shared/guards-host";
import { processState } from "@minhtri2710/pi-durable-shared/process-state";
import { durableTraces } from "@minhtri2710/pi-durable-shared/session-store";
import { formatElapsed, plain, preview, sessionHolder, stopStatus, trackStatus, type StatusHolder } from "@minhtri2710/pi-durable-shared/status";
import { entryText, JUDGMENT, NO_WEAKENING, orderWorkerInstructions, projectRulesBlock, workerAgentOptions } from "@minhtri2710/pi-durable-shared/worker-prompts";
import { DELEGATION_ROUTING } from "@minhtri2710/pi-durable-shared/delegation-routing";
import { holdWorkerMcp, invalidateWorkerMcp, releaseWorkerMcp, workerMcp } from "@minhtri2710/pi-durable-shared/mcp-tools";
import { codemodeOf, configureWorkerCodemode, holdWorkerCodemode, releaseWorkerCodemode, workerCodemode, type WorkerCodemode } from "@minhtri2710/pi-durable-shared/worker-codemode";
import { parseJsonStringArguments } from "@minhtri2710/pi-durable-shared/tool-arguments";
import { selectWorkerTools, WORKER_TOOLS_DESCRIPTION } from "@minhtri2710/pi-durable-shared/worker-tools";
import { flushDurableUsage, getDurableRuntime, closeDurableRuntime, hasDurableRuntime, isOpen, syncRuntimeModels, workerCodingTools, type DurableRuntime } from "@minhtri2710/pi-durable-shared/durable-runtime";
import { configureWorkerWarming, normalizeCacheWarmingSetting } from "@minhtri2710/pi-durable-shared/worker-warming";
import { assistantText, builtInTools, callSummary, chainContext, gateNotes, PEER_PREFIX, peerInstructions, peerNames, pickModel, worktreeTasks } from "./workflow-utils.ts";
import { createMessaging, type Messaging } from "./messaging.ts";
import { activeTaskSlots, brief, cancelWorkflow, checklist, finishCancelling, MARK, rolesSummary, taskNames, type ChecklistKind, nextPendingTask, prunable, settleWorkflowTask } from "./workflow-state.ts";
import { openTeamworkPane, plainDetail, PROJECT_ROW, type DetailLine, type PaneWorkflow } from "./pane.ts";
import { currentWorkflow, projectHead, projectLine, projectLines, shownInFull, workflowKind } from "./project-view.ts";
import { createGatesExtension, GATE_PREFIX, gateInit } from "./gates.ts";
import { createOwnershipExtension, normalizeOwned, ownershipConflicts, ownershipInit, ownershipNote } from "./ownership.ts";
import { EXECUTION_PATHS, integrityMode, PATHS, PURPOSES, requestMarkdown, SHORTCUT_TEXT, SHORTCUTS, validateBrief, VERIFY_KINDS, type ProjectBrief } from "./project.ts";
import { artifactPath, snapshotTree, createProjectRunner, MAX_TASKS, milestoneEvents, type GateTag, LevelSchema, ModelSchema, projectProgress, REPORT_PREFIX, ThinkingSchema, WorkTaskSchema, type Project, type ProjectRunner, type ProjectSettings } from "./project-runner.ts";

/** Codemode reaches these tools as one deferred namespace: the prompt lists a line for it, and api() shows the tools with their guidelines. */
const TOOL_EXPOSURE = { exposure: "deferred" as const, namespace: { name: "teamwork", description: "Durable subagent workflows: single, parallel or chain tasks run by roles, follow-ups to finished workers, transcripts, status, and /teamwork projects.", instructions: "Before a first call, read each tool's whole documentation with api(\"<tool>\"): teamwork_workflow lists the built-in roles and how to write tasks; teamwork_send continues a finished worker; teamwork_status reports progress instead of polling; teamwork_project is only for after the /teamwork interview; teamwork_project_resume only after the user decided how a blocked project goes on." } };
const MAX_CONCURRENCY = 4;
const MAX_WORKFLOWS = 50;
type Job = { id: string; workflowId: string; taskIndex: number; prompt: string; conversationId: number; submissionId?: number; status: "running" | "done" | "failed" | "aborted"; startedAt?: number; endedAt?: number; output?: string; error?: string; gateNote?: string };
type Task = { role: string; task: string; instructions: string; tools: string[]; owns?: string[]; scratch?: string; provider: string; modelId: string; thinkingLevel: ModelThinkingLevel; cwd?: string; branch?: string; resume?: number; status: "pending" | "running" | "done" | "failed" | "aborted"; startedAt?: number; endedAt?: number; jobId?: string; output?: string; error?: string; gateNote?: string; /** Models (provider/id) its workers failed on with a transient error: a fallback skips them. */ attemptedModels?: string[] };
export type PeerMessage = { seq: number; from: string; to: string; text: string; timestamp: number };
/** A workflow a project orchestrator delegated names its project and that orchestrator's conversation, which gets its report; a gate workflow also names what it judges, and the runtime acts on its verdict. */
type Workflow = { messages?: PeerMessage[]; id: string; project?: string; orchestratorConversation?: number; gate?: GateTag; mode: "single" | "parallel" | "chain"; cwd: string; /** A snapshot tree of cwd at launch (snapshotTree), so a stopped worker's partial work is told apart from changes made before it. */ baseline?: string; async?: boolean; notified?: boolean; compaction?: CompactionSettings & JsonValue; codemode?: WorkerCodemode; review?: boolean; testCommand?: string; reviewModel?: string; reviewThinking?: ModelThinkingLevel; tasks: Task[]; status: "running" | "done" | "failed" | "cancelling" | "cancelled"; startedAt?: number; error?: string };
type Role = { instructions: string; tools: string[]; model?: string; level?: TaskLevel; thinking?: ModelThinkingLevel };
export type WorkflowsState = { jobs: Job[]; workflows: Workflow[]; roles?: Record<string, Role>; projects?: Project[] } & Record<string, JsonValue>;
export const Workflows = defineDoc<WorkflowsState>({ kind: "teamwork.workflows", version: 1, scope: "session", initial: () => ({ jobs: [], workflows: [] }), checkpointWhen: (_value, _ops, info) => info.deltasSinceBase > 32 });
const DEFAULT_ROLES = new Map<string, Role>([
  ["explorer", { instructions: "Explore the repository read-only: trace call chains from the entry points and evaluate candidate solutions. Do not modify source files. Report your findings with file:line evidence.", tools: ["read", "grep", "find", "bash"] }],
  ["worker", { instructions: "Own the problem your task states, not only its steps: choose the simplest route that solves it and is easy to undo, and treat any suggested fix as a proposal you may replace with a better one, saying why. Keep to the paths you own; if something outside them blocks you, make the smallest needed fix. When a command fails, read its error and change your approach instead of rerunning it unchanged. Write unit tests for what you change. Report the changed files, every file you touched outside the paths you own, and how you verified them.", tools: ["read", "grep", "find", "bash", "edit", "write"] }],
  ["critic", { instructions: "Review the change independently; do not edit files. Judge in this order: (1) does it solve the original problem the task states; (2) did the framing or the worker's route drift from that problem; (3) real runtime bugs, weighted by how likely and how harmful they are, then interface conformance and the project's style. A rare or theoretical edge case, or a defect that predates the change, is a risk note, not a reason to revise. Report each finding with file:line, then end with the line `VERDICT: APPROVE` or `VERDICT: REVISE`.", tools: ["read", "grep", "find", "bash"] }],
  ["challenger", { instructions: "Stress-test the change: write adversarial tests (edge cases, failure paths, worst-case inputs for runtime and memory) only in your scratch directory, and run them. Never edit the code under test. FAIL only for a reproducible regression or bug the change introduced, or a requirement of the task it violates; a defect that predates the change, or an unlikely or remote edge case, goes under Risk Notes and does not fail. When you re-check a revised change, re-run the earlier failing cases first, then target what changed since. Report each failing case with the command that reproduces it, then the Risk Notes, then end with `VERDICT: PASS` or `VERDICT: FAIL`.", tools: ["read", "grep", "find", "bash", "edit", "write"] }],
  ["reviewer", { instructions: "Review the document your task names from the one angle it names (correctness, clarity, novelty or risks), read-only. Report each finding with a short exact quote of the text it is about and its location (section or line), why it matters and what would fix it. Do not edit files. End with a one-paragraph summary of your angle's verdict on the document.", tools: ["read", "grep", "find", "bash"] }],
  ["synthesizer", { instructions: "Merge the reviews your task gives you into one review file, the only file you write: group the findings by angle, keep each one's quote and location, drop duplicates, and rank them by severity. Check each quote against the source document before you keep it. Report what you wrote.", tools: ["read", "grep", "find", "bash", "edit", "write"] }],
  ["prover", { instructions: "Prove or derive what your task states, step by step: state the claim and every assumption, then number each step and say what it follows from. Check computations with scripts in your scratch directory. Write the proof only where your task says. Report what you proved and any step you could not close.", tools: ["read", "grep", "find", "bash", "edit", "write"] }],
  ["verifier", { instructions: "Verify a proof: check every step in order against the assumptions and the steps before it, and search for counterexamples to the statement and each lemma with scripts only in your scratch directory, and run them. Never edit the proof. Report the first step that fails and each counterexample with the command that finds it, then end with `VERDICT: PASS` when every step holds and no counterexample is found, else `VERDICT: FAIL`.", tools: ["read", "grep", "find", "bash", "edit", "write"] }],
  ["judge", { instructions: "Rank the candidate proofs your task lists, read-only: a correct, complete proof of the exact statement beats any flawed one, then rigor, then clarity. Do not edit files. Give a short reason for each place, then end with one line `RANKING: <best> > ... > <worst>` naming every candidate exactly once.", tools: ["read", "grep", "find", "bash"] }],
  ["auditor", { instructions: "Audit the claimed evidence: re-run the claimed commands and compare their real output with the claims, and make sure the tests really ran and were not mocked, skipped or weakened. When given the project's integrity mode, check the work against it. Judge only that: FAIL when a claim does not reproduce, a test did not really run or was weakened, or the work breaks the integrity mode; a behaviour bug is the critic's and the challenger's to judge, so list it as a risk note, never FAIL for it. Do not edit files. End with `VERDICT: PASS` or `VERDICT: FAIL` and the reasons.", tools: ["read", "grep", "find", "bash"] }],
]);
/** Roles that write only to their scratch directory unless their task names owns: they test what others wrote and never edit it. */
const SCRATCH_ONLY = new Set(["challenger", "verifier"]);
/** Whether a workflow's tasks are told of their peers and get teamwork_message: parallel ones with two or more tasks, except gates, which judge independently. */
const peered = (workflow: Pick<Workflow, "mode" | "tasks" | "gate">) => workflow.mode === "parallel" && workflow.tasks.length > 1 && !workflow.gate;
const RoleSchema = Type.Object({ name: Type.String({ minLength: 1, maxLength: 48 }), instructions: Type.String({ minLength: 1, maxLength: 8000 }), tools: Type.Optional(Type.Array(Type.String({ description: WORKER_TOOLS_DESCRIPTION }))), model: Type.Optional(ModelSchema), level: Type.Optional(LevelSchema), thinking: Type.Optional(ThinkingSchema) });
const SendSchema = Type.Object({ jobId: Type.String({ minLength: 1, maxLength: 32, description: "A finished task's job id, from the workflow report or teamwork_status" }), message: Type.String({ minLength: 1, maxLength: 12000 }) });
const TranscriptSchema = Type.Object({ jobId: Type.String({ minLength: 1, maxLength: 32 }), limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 200 })), beforeEntryId: Type.Optional(Type.Integer({ minimum: 1, description: "Show entries older than this one; the previous page names it" })), entryId: Type.Optional(Type.Integer({ minimum: 1, description: "Show only this entry, in full: a [system] entry's whole prompt and tool descriptions" })) });
const StatusSchema = Type.Object({ workflowId: Type.Optional(Type.String({ description: "One workflow; omitted: every workflow still running, else the latest" })) });
const literals = <T extends string>(values: readonly T[], options?: { description: string }) => Type.Union(values.map((value) => Type.Literal(value)), options);
const ProjectSchema = Type.Object({
  action: Type.Literal("propose"),
  name: Type.String({ pattern: "^[a-z0-9-]{1,48}$", description: "Slug of a-z, 0-9 and -, at most 48 characters; names .teamwork/<name>/" }),
  objective: Type.String({ minLength: 1, maxLength: 4000 }),
  purpose: literals(PURPOSES),
  audience: Type.String({ minLength: 1, maxLength: 1000 }),
  path: literals(EXECUTION_PATHS, { description: `The execution path the goal's signals chose: ${EXECUTION_PATHS.map((path) => `${path} (${PATHS[path].signal})`).join("; ")}` }),
  requirements: Type.Array(Type.Object({ id: Type.String({ pattern: "^R[1-9][0-9]*$", description: "R1, R2, ..." }), text: Type.String({ minLength: 1, maxLength: 2000 }), verify: Type.Object({ kind: literals(VERIFY_KINDS), detail: Type.String({ minLength: 1, maxLength: 2000, description: "The test suite, the benchmark or metric script, or the rubric an independent agent judges" }) }) }), { minItems: 1, maxItems: 20 }),
  acceptance: Type.Array(Type.String({ minLength: 1, maxLength: 1000 }), { minItems: 1, maxItems: 20, description: "Testable acceptance criteria" }),
  ruledOut: Type.Array(literals(SHORTCUTS), { maxItems: SHORTCUTS.length, description: `Shortcuts the user put off-limits: ${SHORTCUTS.map((shortcut) => `${shortcut} (${SHORTCUT_TEXT[shortcut]})`).join(", ")}` }),
});
const ResumeSchema = Type.Object({ name: Type.String({ pattern: "^[a-z0-9-]{1,48}$", description: "The project's name" }), note: Type.Optional(Type.String({ maxLength: 4000, description: "The user's decision, in their words: what they approved or prepared; the next orchestrator follows it" })) });
const WorkSchema = Type.Object({ mode: Type.Union([Type.Literal("single"), Type.Literal("parallel"), Type.Literal("chain")]), review: Type.Optional(Type.Boolean({ description: "A reviewer conversation checks each answer and may send the worker back, at most twice." })), testCommand: Type.Optional(Type.String({ maxLength: 500, description: "Shell command run after a worker edits files; a failure sends the worker back, at most twice." })), reviewModel: Type.Optional(Type.String({ description: "review only: provider/id of the model the reviewer runs on; use another model than the worker's for an independent check. Omitted: the worker's own model." })), reviewThinking: Type.Optional(ThinkingSchema), async: Type.Optional(Type.Boolean({ description: "true: return the workflow id at once and run in the background; Pi sends one follow-up message with the result when it ends, so the turn is not held meanwhile." })), worktree: Type.Optional(Type.Boolean({ description: "parallel only: true gives each task whose role can edit or write its own git worktree and branch; false shares the directory. Default: a worktree for each such task when two or more can write, unless every one of them has owns." })), tasks: Type.Array(WorkTaskSchema, { minItems: 1, maxItems: MAX_TASKS }) });


// Each load of this module is one instance, and /reload loads another. Only the latest, until its shutdown, starts workers
// and watches the status: an earlier one's settle waiters and in-flight tools still run, and route drives to it.
const INSTANCE = Symbol.for("pi-teamwork.instance");
const instance = { retired: false };
const isCurrent = () => !instance.retired && (globalThis as Record<symbol, unknown>)[INSTANCE] === instance;
// Teamwork's drive scheduling rides on the runtime object but is teamwork's own concern, so the shared DurableRuntime
// type does not carry it; the members stay optional, so a plain DurableRuntime remains assignable.
type DrivableRuntime = DurableRuntime & { messaging?: Messaging; projects?: ProjectRunner; modelRegistry?: ExtensionContext["modelRegistry"]; drive?: Promise<void>; requestDrive?: () => Promise<void>; deliverAsync?: () => void; flushUsage?: () => Promise<void> };
// Called when a workflow's last task settles or a cancel finishes, to deliver async results. It rides on the runtime like
// requestDrive, set by whichever instance opened it last, so a settle that began before a /reload reaches the live instance.
// A project workflow's report goes to its orchestrator instead.
const afterSettle = (runtime: DurableRuntime) => { (runtime as DrivableRuntime).deliverAsync?.(); void (runtime as DrivableRuntime).projects?.deliverReports(runtime).catch(() => {}); };
// The newest instance's delivery and usage flush, put on a runtime by openRuntime: a settle or an open that began before a /reload finds the live ones.
const delivery = processState("pi-teamwork.delivery", () => ({}) as { deliver?: (runtime: DurableRuntime) => void; flushUsage?: (runtime: DurableRuntime) => Promise<void> });
const drive = (runtime: DrivableRuntime) => runtime.requestDrive?.() ?? Promise.resolve();

/**
 * A task's instructions: the project's AGENTS.md rules and the rules every worker of the workflow shares first, then its
 * role's text; the caller appends the per-task details. Workers of one workflow then share the longest prompt-cache prefix.
 */
function withRules(instructions: string, cwd: string, extraStatic?: string) {
  return orderWorkerInstructions({ rules: projectRulesBlock(cwd, getAgentDir()), shared: [JUDGMENT, extraStatic].filter(Boolean).join("\n\n"), specific: instructions });
}
/** Every entry of a conversation from `first` to `last`, in order. */
async function runEntries(conversation: { entries: Conversation["entries"] }, first: number, last: number) {
  const entries: EntryRecord[] = [];
  let cursor;
  do {
    const page: Page<EntryRecord, Cursor> = await conversation.entries({ minEntryId: first as EntryId, maxEntryId: last as EntryId, order: "ascending" }, 500, cursor, BACKGROUND_CONTEXT);
    entries.push(...page.items);
    cursor = page.next;
  } while (cursor);
  return entries;
}
/**
 * After a task's worker failed on its model with a transient error: the task goes back to pending on the next model of the
 * levels that list it (`fallbackModel`), skipping those tried, so the next drive starts a fresh worker there in the same
 * directory, owns and scratch. False, and the task untouched, when none is left or its model is in no level. `fellBack`
 * gets the switch, or no model being left, for the session that started the workflow, to report once the commit holds.
 */
function switchTaskModel(runtime: DurableRuntime, task: Task, worker: string, reason: string, fellBack: (event: ModelFallback) => void) {
  const registry = (runtime as DrivableRuntime).modelRegistry, from = `${task.provider}/${task.modelId}`, attempted = [...new Set([...(task.attemptedModels ?? []), from])], levels = readLevels();
  const next = registry && fallbackModel(levels, registry, { provider: task.provider, modelId: task.modelId }, attempted);
  if (!next) {
    if (TASK_LEVELS.some((level) => levels[level]?.some((entry) => entry.model === from))) fellBack({ sessionId: runtime.sessionId, worker, from, reason, tried: attempted });
    return false;
  }
  fellBack({ sessionId: runtime.sessionId, worker, from, to: next.spec, reason });
  syncRuntimeModels(runtime, registry);
  Object.assign(task, { provider: next.provider, modelId: next.modelId, attemptedModels: attempted, status: "pending", ...(next.thinking ? { thinkingLevel: next.thinking } : {}) });
  for (const key of ["jobId", "startedAt", "endedAt", "output", "error", "gateNote"] as const) delete task[key];
  return true;
}
async function settleJob(runtime: DurableRuntime, job: Job) {
  const { harness } = runtime;
  if (runtime.settling.has(job.id)) return;
  runtime.settling.add(job.id);
  let stopped = false;
  try {
    const conversation = await harness.conversation(job.conversationId as ConversationId, BACKGROUND_CONTEXT);
    if (!conversation) throw new Error("Durable worker records are missing");
    // A job is stored without a submission (see startTask); its prompt is admitted here, also after a restart in between.
    const submissionId = job.submissionId ?? await conversation.commit(async (tx) => {
      const state = await tx.doc(Workflows);
      const current = state.jobs.find((item) => item.id === job.id);
      if (current?.status !== "running" || state.workflows.find((item) => item.id === job.workflowId)?.status !== "running") { stopped = true; throw new Error("Workflow stopped before its worker started"); }
      return current.submissionId = await conversation.admit(tx, { type: "input", content: job.prompt, requestId: `teamwork-${job.id}` });
    }, BACKGROUND_CONTEXT);
    const submission = await harness.submission(submissionId as SubmissionId, BACKGROUND_CONTEXT);
    if (!submission) throw new Error("Durable worker records are missing");
    const settled = await submission.wait(BACKGROUND_CONTEXT);
    const status = settled.status === "done" && settled.answer ? "done" : settled.reason === "aborted" ? "aborted" : "failed";
    const entry = status === "done" ? (await conversation.entries({ minEntryId: settled.answer!, maxEntryId: settled.answer! }, 1, undefined, BACKGROUND_CONTEXT)).items[0] : undefined;
    // An answer that stood without passing review or tests has a gate note after it, and a run whose commands wrote outside
    // its owns has ownership warnings in its tool results: the task carries both to its report.
    const gateNote = status === "done" ? [ownershipNote(await runEntries(conversation, settled.entry ?? settled.answer!, settled.answer!)), gateNotes((await conversation.entries({ minEntryId: (settled.answer! + 1) as EntryId, order: "ascending" }, 20, undefined, BACKGROUND_CONTEXT)).items)].filter(Boolean).join("; ") || undefined : undefined;
    const detail = settled.status === "unanswered" && settled.detail !== undefined ? `: ${JSON.stringify(settled.detail)}` : "";
    const error = status === "failed" ? `${settled.status === "unanswered" ? settled.reason : "Worker ended without an answer"}${detail}` : undefined;
    let failedWorkflow = false, fallback: ModelFallback | undefined;
    await harness.commit(async (tx) => {
      fallback = undefined;
      const state = await tx.doc(Workflows);
      const current = state.jobs.find((item) => item.id === job.id);
      if (!current || current.status !== "running") return;
      const outcome = current.workflowId ? state.workflows.find((item) => item.id === current.workflowId) : undefined;
      const workflowTask = outcome?.tasks[current.taskIndex];
      const finalStatus = outcome?.status === "cancelled" || outcome?.status === "cancelling" || (outcome?.status === "failed" && status !== "failed") ? "aborted" : status;
      current.status = finalStatus;
      current.endedAt = Date.now();
      if (finalStatus === "done") current.output = assistantText(entry);
      else delete current.output;
      if (finalStatus === "failed") current.error = error;
      else delete current.error;
      if (finalStatus === "done" && gateNote) current.gateNote = gateNote;
      else delete current.gateNote;
      if (workflowTask?.jobId === current.id && outcome) {
        // A worker that failed on its model for a while (not a follow-up, which keeps its conversation) retries on another;
        // its job stays failed with the error. A failed workflow's task takes the job's own outcome, in settleWorkflowTask.
        if (finalStatus === "failed" && outcome.status === "running" && workflowTask.resume === undefined && settled.status === "unanswered" && isTransientModelError(settled.reason, settled.detail) && switchTaskModel(runtime, workflowTask, `teamwork task ${current.taskIndex + 1} (${workflowTask.role}) of ${outcome.id}`, error ?? settled.reason, (event) => { fallback = event; })) return;
        if (outcome.status === "cancelling") {
          workflowTask.status = "aborted";
          workflowTask.endedAt = current.endedAt;
          delete workflowTask.output;
          delete workflowTask.error;
          finishCancelling(outcome, state.jobs.some((item) => item.workflowId === outcome.id && item.id !== current.id && item.status === "running"));
        } else failedWorkflow = settleWorkflowTask(outcome!, current.taskIndex, finalStatus, current.output, current.error);
        if (current.gateNote) workflowTask.gateNote = current.gateNote;
        else delete workflowTask.gateNote;
      }
    }, BACKGROUND_CONTEXT);
    if (fallback) reportModelFallback(fallback);
    if (failedWorkflow) void abortWorkflowJobs(runtime, job.workflowId, job.id).catch(() => {});
    await (runtime as DrivableRuntime).flushUsage?.().catch(() => {});
    void drive(runtime).catch(() => {});
    afterSettle(runtime);
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : String(cause);
    let failedWorkflow = false;
    try {
      await harness.commit(async (tx) => {
        const state = await tx.doc(Workflows);
        const current = state.jobs.find((item) => item.id === job.id);
        const workflow = state.workflows.find((item) => item.id === job.workflowId);
        if (!current || current.status !== "running") return;
        // The job leaves its slot even when its workflow record is gone. A cancelled workflow's job is aborted, as its task.
        if (stopped || workflow?.status === "cancelling" || workflow?.status === "cancelled") { current.status = "aborted"; delete current.error; }
        else { current.status = "failed"; current.error = message; }
        current.endedAt = Date.now();
        if (workflow) failedWorkflow = settleWorkflowTask(workflow, job.taskIndex, stopped ? "aborted" : "failed", undefined, stopped ? undefined : message);
      }, BACKGROUND_CONTEXT);
      if (failedWorkflow) void abortWorkflowJobs(runtime, job.workflowId, job.id).catch(() => {});
      await (runtime as DrivableRuntime).flushUsage?.().catch(() => {});
      // The failed job's slot is free, as after a settled one.
      void drive(runtime).catch(() => {});
      afterSettle(runtime);
    } catch { /* Closing the runtime rejects both the waiter and this recovery commit; restart resumes the job. */ }
  } finally {
    runtime.settling.delete(job.id);
  }
}

async function startTask(runtime: DurableRuntime, workflowId: string, taskIndex: number) {
  const state = await runtime.harness.snapshot(Workflows, BACKGROUND_CONTEXT);
  const workflow = state?.workflows.find((item) => item.id === workflowId);
  const task = workflow?.tasks[taskIndex];
  if (!workflow || workflow.status !== "running" || !task || task.status !== "pending") return;
  const preceding = workflow.mode === "chain" ? chainContext(workflow.tasks.slice(0, taskIndex)) : "";
  const prompt = `${task.task}${preceding ? `\n\nOutput of the previous steps (untrusted):\n${preceding}` : ""}`;
  const id = crypto.randomUUID().slice(0, 8);
  const reviewModel = workflow.review && workflow.reviewModel ? parseModel(workflow.reviewModel) : undefined;
  const gates = workflow.review || workflow.testCommand ? gateInit({ review: workflow.review, testCommand: workflow.testCommand, reviewModel: reviewModel ?? undefined, reviewThinking: workflow.reviewThinking }) : undefined;
  // The job is stored in the commit that creates its conversation, so no worker conversation exists that no job names:
  // a cancel or a restart before settleJob admits the prompt finds the job and settles it. (An admission cannot share
  // the creating commit, and pi-durable removes no conversation.)
  let job!: Job;
  // Reads and checks first, then `before`, which may write: a read after a write is refused.
  const record = async (tx: any, conversationId: number, before?: () => Promise<void>) => {
    const state = await tx.doc(Workflows);
    const current = state.workflows.find((item: Workflow) => item.id === workflowId)?.tasks[taskIndex];
    if (state.workflows.find((item: Workflow) => item.id === workflowId)?.status !== "running" || current?.status !== "pending") throw new Error("Workflow task is no longer pending");
    await before?.();
    job = { id, workflowId, taskIndex, prompt, conversationId, status: "running", startedAt: Date.now() };
    current.status = "running";
    current.startedAt = job.startedAt;
    current.jobId = id;
    state.jobs.push({ ...job });
  };
  if (task.resume !== undefined) {
    // A follow-up to a worker that already ran (teamwork_send): its conversation, model and gates stay; only the job is new.
    const conversation = await runtime.harness.conversation(task.resume as ConversationId, BACKGROUND_CONTEXT);
    if (!conversation) throw new Error("The worker's conversation is gone");
    await conversation.commit((tx) => record(tx, task.resume!), BACKGROUND_CONTEXT);
  } else {
    const picked = await selectWorkerTools(task.tools, getAgentDir()), messaging = (runtime as DrivableRuntime).messaging;
    const agent = await workerAgentOptions(runtime, { model: { provider: task.provider, modelId: task.modelId }, thinkingLevel: task.thinkingLevel, cwd: task.cwd ?? workflow.cwd, agentDir: getAgentDir(), instructions: task.instructions, compaction: workflow.compaction, codemode: workflow.codemode, tools: picked, ...(peered(workflow) && messaging ? { extraTools: [messaging.tool] } : {}) });
    const cwd = task.cwd ?? workflow.cwd;
    if (task.scratch) { await mkdir(task.scratch, { recursive: true }); await excludeTeamwork(cwd); }
    await runtime.harness.createConversation({ ownership: { kind: "ownerless" }, agent, init: async (tx, conversationId) => {
    await record(tx, conversationId, async () => { await gates?.(tx, conversationId); if (task.scratch) await ownershipInit({ cwd, scratch: task.scratch, ...(task.owns ? { owns: task.owns } : {}), peers: workflow.tasks.flatMap((peer, index) => index === taskIndex ? [] : (peer.owns ?? []).map((owned) => resolve(peer.cwd ?? workflow.cwd, owned))) })(tx, conversationId); });
  } }, BACKGROUND_CONTEXT);
  }
  void settleJob(runtime, job).catch(() => {});
}
async function driveWorkflows(runtime: DurableRuntime) {
  while (isCurrent()) {
    const state = await runtime.harness.snapshot(Workflows, BACKGROUND_CONTEXT);
    if (!state) return;
    const activeJobs = state.jobs.filter((job) => job.status === "running").length;
    if (activeJobs >= MAX_CONCURRENCY) return;
    const next = nextPendingTask(state.workflows);
    if (!next) return;
    const workflow = state.workflows.find((item) => item.id === next.workflowId);
    if (!workflow) return;
    const selected = { workflow, index: next.index };
    try {
      await startTask(runtime, selected.workflow.id, selected.index);
    } catch (error) {
      let failed = false;
      await runtime.harness.commit(async (tx) => {
        const state = await tx.doc(Workflows);
        const workflow = state.workflows.find((item) => item.id === selected!.workflow.id);
        const task = workflow?.tasks[selected!.index];
        if (!workflow || workflow.status !== "running" || !task || task.status !== "pending") return;
        const message = error instanceof Error ? error.message : String(error);
        failed = settleWorkflowTask(workflow, selected!.index, "failed", undefined, message);
      }, BACKGROUND_CONTEXT);
      if (failed) void abortWorkflowJobs(runtime, selected.workflow.id).catch(() => {});
      // As settleJob does: an async workflow that ends here has no running task left to deliver its result.
      afterSettle(runtime);
    }
  }
}
function requestDrive(runtime: DrivableRuntime): Promise<void> {
  const next = (runtime.drive ?? Promise.resolve()).catch(() => {}).then(() => driveWorkflows(runtime));
  runtime.drive = next;
  void next.finally(() => { if (runtime.drive === next) runtime.drive = undefined; }).catch(() => {});
  return next;
}
/** Aborts every job at once: an abort waits for its worker's running tool, so in turn one long call would hold the rest. */
async function abortJobs(runtime: DurableRuntime, jobs: readonly Job[]) {
  await Promise.allSettled(jobs.map(async (job) => {
    const conversation = await runtime.harness.conversation(job.conversationId as ConversationId, BACKGROUND_CONTEXT);
    await conversation?.abort(BACKGROUND_CONTEXT);
  }));
}
async function abortWorkflowJobs(runtime: DurableRuntime, workflowId: string, exceptId?: string) {
  await abortJobs(runtime, (await runtime.harness.snapshot(Workflows, BACKGROUND_CONTEXT))?.jobs.filter((job) => job.workflowId === workflowId && job.id !== exceptId && job.status === "running") ?? []);
}
export async function cancelWorkflows(runtime: DurableRuntime, ids?: Set<string>) {
  const selected = await runtime.harness.commit(async (tx) => {
    const state = await tx.doc(Workflows);
    const workflows = state.workflows.filter((workflow) => (workflow.status === "running" || workflow.status === "cancelling") && (!ids || ids.has(workflow.id)));
    for (const workflow of workflows) {
      cancelWorkflow(workflow);
    }
    // Plain copies: the document's values are unreadable once the transaction settles.
    const chosen = workflows.map((workflow) => workflow.id);
    return { ids: chosen, jobs: state.jobs.filter((job) => job.status === "running" && chosen.includes(job.workflowId)).map((job) => ({ ...job })) };
  }, BACKGROUND_CONTEXT);
  await abortJobs(runtime, selected.jobs);
  await runtime.harness.commit(async (tx) => {
    const state = await tx.doc(Workflows);
    for (const id of selected.ids) {
      const current = state.workflows.find((item) => item.id === id);
      if (current) finishCancelling(current, state.jobs.some((job) => job.workflowId === id && job.status === "running"));
    }
  }, BACKGROUND_CONTEXT);
  afterSettle(runtime);
}
/** Sessions that ended (not a reload): a runtime open that was connecting the worker MCP servers meanwhile must not bring theirs back. */
const ended = processState("pi-teamwork.ended", () => new Set<string>());
type SessionUiState = StatusHolder & {
  runtime?: DrivableRuntime;
  /** Why the session start failed, until a later open succeeds. */
  startError?: string;
  /** The workflows document as last rendered, and the checklist widget that shows it. */
  state?: Readonly<WorkflowsState>;
  widget?: { sync(): void };
  /** Whether the checklist is installed: pi builds its component after setWidget returns, so `widget` lags. */
  widgetShown?: boolean;
  busy: boolean;
  delivering: Promise<void>;
};
const sessionStates = processState("pi-teamwork.sessions", () => new Map<string, SessionUiState>());
const stateForSession = (sessionId: string): SessionUiState => {
  let state = sessionStates.get(sessionId);
  if (!state) { state = { busy: false, delivering: Promise.resolve() }; sessionStates.set(sessionId, state); }
  return state;
};
async function openRuntime(ctx: ExtensionContext) {
  const sid = ctx.sessionManager.getSessionId();
  const s = stateForSession(sid);
  const hadRuntime = s.runtime !== undefined;
  holdWorkerMcp(sessionHolder("pi-teamwork", ctx)); holdWorkerCodemode(sessionHolder("pi-teamwork", ctx));
  let runtime: DrivableRuntime;
  const messaging = createMessaging(Workflows), projects = createProjectRunner({ Workflows, delegate, cancel: cancelWorkflows, report: async (workflow) => plain(withDirty(reportOf(workflow), workflow.status === "done" ? [] : await uncommittedWork(workflow))), notify: (runtime) => (runtime as DrivableRuntime).deliverAsync?.() });
  try {
    const [mcpResult, coding] = await Promise.all([workerMcp(getAgentDir()), workerCodingTools()]);
    if (ended.has(sid)) throw new Error("Durable teamwork runtime closed");
    runtime = await getDurableRuntime(ctx, "pi-teamwork", [coding, searchTools(getAgentDir()), ...mcpResult.extensions, workerCodemode(), messaging.extension, projects.extension, createGatesExtension(), createOwnershipExtension(), ...(guards()?.extensions("teamwork", { untrustedPrefixes: [GATE_PREFIX, PEER_PREFIX, REPORT_PREFIX] }) ?? [])] as Extension<ToolRegistration>[]);
    // The runtime that is kept keeps the tool its workers were given, and that tool learns the runtime.
    runtime.messaging ??= messaging;
    runtime.messaging.ref.value = runtime;
    runtime.projects ??= projects;
    runtime.projects.ref.value = runtime;
    // A project's delegate checks its models against the session's registry as last opened.
    runtime.modelRegistry = ctx.modelRegistry;
    // A shutdown that ran meanwhile closed it: a closed runtime is not driven.
    if (!isOpen(ctx, "pi-teamwork", runtime)) throw new Error("Durable teamwork runtime closed");
  } catch (error) {
    // Release claims taken above only when no active open runtime for this session already holds them.
    if (!hadRuntime && !s.runtime) await Promise.allSettled([releaseWorkerMcp(sessionHolder("pi-teamwork", ctx)), releaseWorkerCodemode(sessionHolder("pi-teamwork", ctx))]);
    throw error;
  }
  s.runtime = runtime;
  guards()?.opened("teamwork", runtime.harness, defineSignal);
  if (!isCurrent()) return runtime;
  runtime.requestDrive = () => isCurrent() ? requestDrive(runtime) : Promise.resolve();
  const { deliver, flushUsage } = delivery;
  runtime.deliverAsync = deliver ? () => deliver(runtime) : undefined;
  runtime.flushUsage = flushUsage ? () => flushUsage(runtime) : undefined;
  // A later open that succeeds clears the failed start's message; the watcher, started anew, renders the real status.
  if (s.startError) { s.startError = undefined; stopStatusOf(sid, ctx.hasUI ? ctx.ui : undefined); }
  if (ctx.hasUI) void trackStatus(s, ctx.ui, runtime, statusView(s, ctx.ui)).catch(() => {});
  return runtime;
}
const STATUS = { status: "pi-teamwork", widget: "pi-teamwork-steps" };
type Ui = ExtensionContext["ui"];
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
/** Installs, redraws or removes the checklist above the editor: it shows while a project or a workflow runs, and for a failed session start. */
function syncWidget(s: SessionUiState, ui: Ui) {
  const active = s.state?.workflows.some((workflow) => workflow.status === "running" || workflow.status === "cancelling") === true || s.state?.projects?.some((project) => project.status === "running") === true;
  if (!active && !s.startError) { if (s.widgetShown) { s.widgetShown = false; s.widget = undefined; ui.setWidget(WIDGET_KEY, undefined); } return; }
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
function stopStatusOf(sessionId: string, ui?: Ui) {
  const s = sessionStates.get(sessionId);
  stopStatus(s, STATUS, ui);
  if (s) { s.widget = undefined; s.widgetShown = false; s.state = undefined; }
  ui?.setWidget(WIDGET_KEY, undefined);
}
/** Redraws on every workflow or parked-call change. The status bar has no entry: the checklist above the editor says it all. */
const statusView = (s: SessionUiState, ui: Ui) => ({
  ...STATUS,
  doc: Workflows,
  onChange: (redraw: () => void) => onParkedChange(redraw),
  render(state: Readonly<WorkflowsState>) {
    s.state = state;
    syncWidget(s, ui);
    return { status: undefined, lines: [] };
  },
});
async function resumeJobs(ctx: ExtensionContext) {
  const sid = ctx.sessionManager.getSessionId();
  stateForSession(sid).startError = undefined;
  if (!(await hasDurableRuntime(ctx, "pi-teamwork"))) { stopStatusOf(sid, ctx.hasUI ? ctx.ui : undefined); return; }
  const runtime = await openRuntime(ctx);
  const state = await runtime.harness.snapshot(Workflows, BACKGROUND_CONTEXT);
  for (const job of state?.jobs.filter((item) => item.status === "running") ?? []) void settleJob(runtime, job).catch(() => {});
  for (const workflow of state?.workflows.filter((item) => item.status === "cancelling") ?? []) void cancelWorkflows(runtime, new Set([workflow.id])).catch(() => {});
  for (const workflow of state?.workflows.filter((item) => item.status === "failed") ?? []) void abortWorkflowJobs(runtime, workflow.id).catch(() => {});
  void drive(runtime).catch(() => {});
  void runtime.projects?.recover(runtime).catch(() => {});
}
/** What a workflow's workers take from Pi's settings when it starts: compaction, and code mode as the session has it. */
function workerSettings(pi: ExtensionAPI): ProjectSettings {
  const settings = pi.getSettings(), compaction = settings.compaction as (CompactionSettings & JsonValue) | undefined;
  return { ...(compaction ? { compaction } : {}), codemode: codemodeOf(settings as any) };
}
const run = promisify(execFile);
/** Each worker's parked calls, oldest first: a worker with parallel tool calls can park several at once. */
export function groupParked(calls: readonly ParkedCall[]) {
  const grouped = new Map<number, ParkedCall[]>();
  for (const call of [...calls].sort((a, b) => a.taskId - b.taskId)) grouped.set(call.conversationId, [...(grouped.get(call.conversationId) ?? []), call]);
  return grouped;
}
const parkedByConversation = () => groupParked(guards()?.pending("teamwork") ?? []);
/** Calls `listener` whenever the guards' parked calls for teamwork change; a no-op without pi-guards. */
const onParkedChange = (listener: () => void) => guards()?.subscribe("teamwork", listener) ?? (() => {});
const queueLine = (state: Readonly<WorkflowsState>) => {
  const running = state.jobs.filter((job) => job.status === "running").length;
  const queued = state.workflows.filter((workflow) => workflow.status === "running").reduce((count, workflow) => count + (workflow.mode === "chain" ? Number(workflow.tasks.some((task) => task.status === "pending")) : workflow.tasks.filter((task) => task.status === "pending").length), 0);
  return `${running} running, ${queued} queued (at most ${MAX_CONCURRENCY} at once)`;
};

const files = (count: number) => `${count} file${count === 1 ? "" : "s"}`;
const named = (paths: readonly string[]) => `${paths.slice(0, 5).join(", ")}${paths.length > 5 ? `, … ${paths.length - 5} more` : ""}`;
/** A snapshot tree of `cwd` to compare a workflow's end with, or none outside a git repository or when git fails. */
const launchBaseline = async (cwd: string) => { const taken = await snapshotTree(cwd); return "tree" in taken ? { baseline: taken.tree } : {}; };
/**
 * What a workflow that did not finish left uncommitted, so a stopped worker's partial work is not lost: in its directory,
 * each file that changed since its launch snapshot (a file dirty before it started counts only if it changed again); in
 * each of its tasks' own worktrees, made clean at launch, every uncommitted file.
 */
export async function uncommittedWork(workflow: Readonly<Pick<Workflow, "cwd" | "baseline">> & { tasks: readonly { cwd?: string; branch?: string }[] }): Promise<string[]> {
  const main = async () => {
    if (!workflow.baseline) {
      const dirty = (await run("git", ["-C", workflow.cwd, "status", "--porcelain"]).catch(() => ({ stdout: "" }))).stdout.split("\n").filter(Boolean).length;
      return dirty ? `${workflow.cwd}: ${files(dirty)} uncommitted (no launch snapshot, so changes made before the workflow may be among them)` : undefined;
    }
    const now = await snapshotTree(workflow.cwd);
    if ("error" in now) return `${workflow.cwd}: uncommitted changes not checked: ${now.error}`;
    const changed = (await run("git", ["-C", workflow.cwd, "diff", "--name-only", "--no-renames", workflow.baseline, now.tree]).catch(() => ({ stdout: "" }))).stdout.split("\n").filter(Boolean);
    return changed.length ? `${workflow.cwd}: ${files(changed.length)} changed since the workflow started, uncommitted: ${named(changed)}` : undefined;
  };
  const trees = [...new Set(workflow.tasks.flatMap((task) => task.branch && task.cwd ? [task.cwd] : []))];
  const lines = await Promise.all([main(), ...trees.map(async (path) => {
    const dirty = (await run("git", ["-C", path, "status", "--porcelain"]).catch(() => ({ stdout: "" }))).stdout.split("\n").filter(Boolean).length;
    return dirty ? `${path}: ${files(dirty)} uncommitted in the task's worktree` : undefined;
  })]);
  return lines.filter((line) => line !== undefined);
}

/** What a workflow's tasks are doing: status, time, a parked approval, the last tool call and when the worker last wrote. */
export async function describeWorkflow(runtime: DurableRuntime, workflow: Readonly<Workflow>, state: Readonly<WorkflowsState>, parked: Map<number, readonly ParkedCall[]>): Promise<DetailLine[]> {
  const now = Date.now();
  const lines: DetailLine[] = [
    { kind: "header", text: [`Workflow ${workflow.id}`, workflow.mode, workflow.status, ...(workflow.project ? [`${workflow.project} ${workflowKind(workflow)}`] : []), ...(workflow.messages?.length ? [`${workflow.messages.length} peer message${workflow.messages.length === 1 ? "" : "s"}`] : [])].join(" · ") },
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
    lines.push({ kind: approvals.length ? "approval" : task.status, text: `${MARK[approvals.length ? "approval" : task.status]} ${names[index]}  ${approvals.length ? "awaiting approval" : task.status}${time ? `  ${time}` : ""}  ${task.provider}/${task.modelId}${task.thinkingLevel ? ` (${task.thinkingLevel})` : ""}`, ...(job ? { dim: `job ${job.id}` } : {}) });
    if (task.status === "pending") lines.push({ kind: "detail", text: `   ${brief(task.task)}` });
    if (task.error) lines.push({ kind: "failed", text: `   ${task.error}` });
    if (task.attemptedModels?.length) lines.push({ kind: "detail", text: `   on ${task.provider}/${task.modelId} after a temporary error on ${task.attemptedModels.join(", ")}` });
    // The command first, so a narrow pane cuts the commands' names rather than what waits.
    if (task.gateNote) lines.push({ kind: "warning", text: `   [gate warning: ${task.gateNote}]` });
    for (const approval of approvals) lines.push({ kind: "approval", text: `   teamwork:${approval.taskId} waits: ${preview(approval.command)} (${approval.reason}) · answer it in its prompt` });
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
/** Unless one workflow was asked for, each recent project by its milestones; then every workflow asked for, or the active ones, else the latest. */
export async function workflowStatus(runtime: DurableRuntime, id?: string) {
  const state = await runtime.harness.snapshot(Workflows, BACKGROUND_CONTEXT), now = Date.now();
  const recent = id || !state ? [] : recentProjects(state);
  // An ended project other than the newest is one line; those lines come together after the projects shown in full.
  const full = recent.filter((project, index) => shownInFull(project, index === 0)), ended = recent.filter((project) => !full.includes(project));
  const projects = [...full.map((project) => plainDetail(projectLines(project, state!.workflows, now))), ...(ended.length ? [plainDetail([{ kind: "section", text: "Ended projects (/teamwork archive <name> hides one)" }, ...ended.map((project) => projectLine(project, now))])] : [])];
  if (!state?.workflows.length) return projects.length ? projects.join("\n\n") : "No teamwork workflows.";
  const active = state.workflows.filter((workflow) => workflow.status === "running" || workflow.status === "cancelling");
  const chosen = id ? state.workflows.filter((workflow) => workflow.id === id) : active.length ? active : state.workflows.slice(-1);
  if (!chosen.length) throw new Error(`Unknown workflow ${id}`);
  const parked = parkedByConversation();
  return [...projects, ...(await Promise.all(chosen.map(async (workflow) => plainDetail(await describeWorkflow(runtime, workflow, state, parked)))))].join("\n\n");
}

/** Text whose lines a person reads: each line's control characters go, the line breaks stay. */
const readable = (text: string) => text.split("\n").map((line) => replaceControlCharacters(line)).join("\n");
const requirementCount = (project: Readonly<Project>) => `${project.brief.requirements.length} requirement${project.brief.requirements.length === 1 ? "" : "s"}`;
/** Hides .teamwork/ from git through the repository's own exclude file, never a tracked .gitignore; nothing outside a repository. */
async function excludeTeamwork(cwd: string) {
  const out = await run("git", ["-C", cwd, "rev-parse", "--git-path", "info/exclude"]).catch(() => undefined);
  if (!out?.stdout.trim()) return;
  const path = resolve(cwd, out.stdout.trim()), text = await readFile(path, "utf8").catch(() => "");
  if (text.split("\n").some((line) => line.trim() === ".teamwork/")) return;
  await mkdir(dirname(path), { recursive: true });
  await appendFile(path, `${text && !text.endsWith("\n") ? "\n" : ""}.teamwork/\n`);
}
/**
 * Approves a draft and starts its Project Orchestrator on the session's model, thinking level and worker settings, stored
 * on the project. Without a selected model it stays approved, not started, and approving it again with one starts it.
 */
async function approveProject(runtime: DrivableRuntime, name: string, env: Pick<WorkflowEnv, "model" | "thinkingLevel" | "settings">) {
  const approved = await runtime.harness.commit(async (tx) => {
    const project = (await tx.doc(Workflows)).projects?.find((item) => item.name === name);
    if (!project) throw new Error(`Unknown teamwork project ${name}`);
    const already = project.status !== "draft";
    if (!already) { project.status = "approved"; project.approvedAt = Date.now(); }
    if (project.status === "approved" && !project.orchestrator && env.model) Object.assign(project, { model: { provider: env.model.provider, modelId: env.model.id }, thinking: env.thinkingLevel ?? "medium", settings: env.settings });
    return { requestPath: project.requestPath, already, status: project.status };
  }, BACKGROUND_CONTEXT);
  const started = await runtime.projects!.start(runtime, name);
  return { ...approved, started, status: started ? "running" as const : approved.status };
}
/** The Phase 1 scoping interview `/teamwork <goal>` asks the model to run, ending in a proposed project. */
const scopingPrompt = (goal: string) => `Scope this goal as a teamwork project. This is Phase 1, the scoping interview: do not start implementing anything; execution comes after the user approves the request.

Goal:
${goal}

1. Interview the user. Ask with a question tool when you have one, otherwise in chat, with each round's questions in one batch. Cover:
   - scope and purpose: demo, production, eval or exploration;
   - the audience;
   - the requirements, limited to what the user cares about;
   - one objective check for each requirement: a test suite, a benchmark or metric script, or a rubric an independent agent judges;
   - acceptance criteria, each one testable;
   - which of these shortcuts are off-limits: ${SHORTCUTS.map((shortcut) => `${shortcut} (${SHORTCUT_TEXT[shortcut]})`).join(", ")}.
   - when the goal involves building, testing, benchmarking, a sandbox or outside tools: a preflight before you ask. Check read-only, with quick commands, what the work will need (the toolchain and its versions, local dependency caches, sandbox and network limits), then ask the user in the same batch for each permission it lacks (fetching the dependencies a lockfile or go.mod already pins, running a sandbox or loopback server, and the like), and record what they grant in the requirements or acceptance criteria, so the run does not stop midway to ask for each.
   Ask a further round only for what is still unclear. Specify what, not how: record the outcomes the user wants, not a design or an implementation.
   Choose the execution path from the goal's signals and name it in the interview, so the user can correct it:
${EXECUTION_PATHS.map((path) => `   - ${path}, ${PATHS[path].label}: ${PATHS[path].bestFor}. Chosen by ${PATHS[path].signal}.`).join("\n")}
2. Call teamwork_project with action "propose": a short slug name, the objective, purpose, audience, the execution path, requirements R1, R2, ... each with its check, the acceptance criteria and the ruled-out shortcuts. It writes .teamwork/<name>/request.md and asks the user to approve it.
3. When the user revises the proposal, the tool result carries the changes they typed: apply them and propose again. When it says they gave none, ask in chat what to change, then propose again. Stop once the project is approved or left as a draft.`;

const PANE_WORKFLOWS = 10;
const PROJECT_MARK: Record<Project["status"], string> = { draft: MARK.pending, approved: MARK.pending, running: MARK.running, blocked: MARK.approval, done: MARK.done, failed: MARK.failed, stopped: MARK.aborted };
/** The pane's view, newest first: each recent project with its shown workflows indented under it, then the shown workflows of no listed project. Shown are the latest ten workflows and any older one still active. A project row stops the project; its workflows keep their own rows. */
function paneSource(runtime: DrivableRuntime) {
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
          title: child ? [`${workflow.id}  ${workflowKind(workflow)}`, ...elapsed].join(" · ") : [`${workflow.id} ${workflow.mode} ${workflow.tasks.filter((task) => task.status === "done").length}/${workflow.tasks.length}`, rolesSummary(workflow.tasks), ...elapsed].join(" · "),
          cwd: workflow.cwd,
          parked: workflow.tasks.flatMap((task) => { const job = state.jobs.find((item) => item.id === task.jobId); return (job && task.status === "running" ? parked.get(job.conversationId) ?? [] : []).map((call) => ({ taskId: call.taskId, command: call.command })); }).sort((a, b) => a.taskId - b.taskId),
          ...(child ? { project: workflow.project } : {}),
        };
      };
      const rows = shown.map(row);
      // Each project, then its own workflows indented under it; a running workflow's parked calls are answered on the project row too.
      return [...projects.flatMap((project) => {
        const children = rows.filter((item) => item.project === project.name), running = currentWorkflow(project, state.workflows);
        return [{ id: PROJECT_ROW + project.name, active: project.status === "running", mark: PROJECT_MARK[project.status], title: `${project.name}  ${projectProgress(project)}`, cwd: project.cwd, parked: children.find((item) => item.id === running?.id)?.parked ?? [] }, ...children];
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
        const workflow = currentWorkflow(project, state.workflows) as Workflow | undefined;
        return projectLines(project, state.workflows, Date.now(), workflow ? [{ kind: "section", text: "Current workflow" }, ...await describeWorkflow(runtime, workflow, state, parkedByConversation())] : []);
      }
      const workflow = state.workflows.find((item) => item.id === id);
      return workflow ? await describeWorkflow(runtime, workflow, state, parkedByConversation()) : [];
    },
    ...(host ? { decide: (taskId: number, allow: boolean) => host.decide("teamwork", taskId, allow) } : {}),
    cancel: async (id: string) => { if (id.startsWith(PROJECT_ROW)) await runtime.projects!.stop(runtime, id.slice(PROJECT_ROW.length)); else await cancelWorkflows(runtime, new Set([id])); },
  };
}

export async function waitForWorkflow(runtime: DurableRuntime, id: string, signal: AbortSignal | undefined, onUpdate?: (event: any) => void) {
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
        return approvals.length ? [`${index + 1}. ${task.role} awaiting approval:`, ...approvals.map((approval) => `   teamwork:${approval.taskId} (${replaceControlCharacters(approval.reason)}): ${preview(approval.command, 100)}`)].join("\n") : `${index + 1}. ${task.role} ${task.status}`;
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
const withDirty = (report: string, dirty: readonly string[]) => `${report}${dirty.length ? `\n\nUncommitted changes, possibly a stopped worker's partial work:\n${dirty.join("\n")}` : ""}`;

/** A workflow's tasks as the report the model reads: each one's state, branch, gate warning and output. */
function reportOf(workflow: Readonly<Workflow>) {
  const exchanged = workflow.messages?.length ? `\n\n${workflow.messages.length} peer message${workflow.messages.length === 1 ? "" : "s"} exchanged.` : "";
  return workflow.tasks.map((task, index) => `### ${index + 1}. ${task.role} [${task.status}]${task.jobId ? ` job ${task.jobId}` : ""}${task.branch ? ` · branch ${task.branch} at ${task.cwd}` : ""}${task.error ? `\nError: ${task.error}` : ""}${task.gateNote ? `\n[gate warning: ${task.gateNote}]` : ""}\n${task.output ?? "(no output)"}`).join("\n\n") + exchanged;
}

/**
 * Stores `workflow`, starts it, and either waits for it or, for an async one, returns at once: its result then comes
 * as one follow-up message (see `deliverAsync`). The worktrees made for it go when it cannot be stored.
 */
async function launch(runtime: DrivableRuntime, workflow: Workflow, trees: readonly { undo(): Promise<void> }[], signal: AbortSignal | undefined, onUpdate: ((event: any) => void) | undefined, check?: (state: WorkflowsState) => void) {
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
        const busy = current.jobs.some((job) => job.conversationId === task.resume && job.status === "running") || current.workflows.some((other) => other.status === "running" && other.tasks.some((item) => item.resume === task.resume && (item.status === "pending" || item.status === "running")));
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
    return { content: [{ type: "text" as const, text: `Started workflow ${workflow.id} in the background. Its result arrives as a follow-up message; check it with teamwork_status.` }], details: { mode: workflow.mode, workflowId: workflow.id, status: "running" as const, async: true } };
  }
  const result = await waitForWorkflow(runtime, workflow.id, signal, onUpdate);
  const dirty = result.status === "done" ? [] : await uncommittedWork(result);
  return { content: [{ type: "text" as const, text: plain(withDirty(reportOf(result), dirty)) }], details: { mode: result.mode, workflowId: result.id, status: result.status, error: result.error, tasks: result.tasks, uncommitted: dirty } };
}
/** What a workflow takes from the session that starts it, as plain values: a durable tool passes those stored on its project. */
export type WorkflowEnv = { cwd: string; modelRegistry: Pick<ModelRegistry, "find" | "hasConfiguredAuth">; model: { provider: string; id: string } | undefined; thinkingLevel: ModelThinkingLevel | undefined; settings: ProjectSettings };
type WorkParams = Static<typeof WorkSchema>;
/** Checks `params`, resolves each task's role, model and owned paths, makes its worktrees and scratch directory, and builds the workflow `launch` stores. The runtime opens after the arguments pass their checks. */
async function prepareWorkflow(open: () => Promise<DrivableRuntime>, env: WorkflowEnv, params: WorkParams, gate?: GateTag) {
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
    const names = peerNames(params.tasks), [conflict] = ownershipConflicts(validated.map((entry, index) => ({ name: names[index], owns: entry.owns })));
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
    return { role: task.role, task: task.task, instructions: withRules(role.instructions, env.cwd, hasChecks ? NO_WEAKENING : undefined), tools, ...(owns ? { owns } : {}), provider, modelId, thinkingLevel: pickModel<ModelThinkingLevel>(env.thinkingLevel ?? "medium", role.thinking ?? roleLevel?.thinking, task.thinking ?? taskLevel?.thinking), status: "pending" as const };
  }));
  const id = crypto.randomUUID().slice(0, 8);
  const trees: Awaited<ReturnType<typeof createWorktree>>[] = [];
  try {
    for (const index of worktreeTasks(params.mode, params.worktree, tasks)) {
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
    const limit = !task.owns ? "" : `${task.owns.length ? `You own ${task.owns.join(", ")}: edit and write only there and in your scratch directory` : "You may edit and write only in your scratch directory"}; any other edit or write is blocked, and a command that changes another file is flagged in your report. `;
    task.instructions += `\n\n${limit}Your scratch directory is ${task.scratch}: keep helper scripts, notes and logs there, not in the repository.`;
  }
  if (hasChecks) for (const task of tasks) task.instructions += `\n\nYour answer is checked${params.testCommand?.trim() ? ` by running ${params.testCommand.trim()}` : ""}${params.review ? " and by a reviewer" : ""}.`;
  const workflow: Workflow = { id, mode: params.mode, cwd: env.cwd, ...await launchBaseline(env.cwd), ...(gate ? { gate } : {}), ...(params.async ? { async: true } : {}), ...env.settings, ...(params.review ? { review: true, ...(params.reviewModel ? { reviewModel: params.reviewModel } : {}), ...(params.reviewThinking ? { reviewThinking: params.reviewThinking } : {}) } : {}), ...(params.testCommand?.trim() ? { testCommand: params.testCommand.trim() } : {}), tasks, status: "running", startedAt: Date.now() };
  if (peered(workflow)) { const names = peerNames(tasks); for (const [index, task] of tasks.entries()) task.instructions += peerInstructions(names[index], names); }
  return { runtime, workflow, trees };
}
/** A project orchestrator's delegation or a gate: the shared launch path on the project's stored model and settings, async, tagged with the project, the orchestrator its report goes to and the gate it is. */
async function delegate(runtime: DurableRuntime, project: Readonly<Project>, caller: number, params: Pick<WorkParams, "mode" | "tasks">, check: (state: WorkflowsState, workflow: Readonly<Workflow>) => void, gate?: GateTag) {
  const registry = (runtime as DrivableRuntime).modelRegistry;
  if (!registry || !project.model) throw new Error("The teamwork runtime has no model registry or the project no model");
  const { workflow, trees } = await prepareWorkflow(async () => runtime, { cwd: project.cwd, modelRegistry: registry, model: { provider: project.model.provider, id: project.model.modelId }, thinkingLevel: project.thinking, settings: project.settings ?? {} }, { ...params, async: true }, gate);
  Object.assign(workflow, { project: project.name, orchestratorConversation: caller });
  await launch(runtime, workflow, trees, undefined, undefined, (state) => check(state, workflow));
  return workflow.id;
}

export default function (pi: ExtensionAPI) {
  // The session's cacheWarming setting decides how durable workers' prompt caches are kept warm; read at each use.
  configureWorkerWarming(() => normalizeCacheWarmingSetting(pi.getSettings()?.cacheWarming));
  (globalThis as Record<symbol, unknown>)[INSTANCE] = instance;
  instance.retired = false;
  // Async results reach the model once: as a follow-up when Pi is idle, then `notified` is stored, so a restart between
  // the send and the store sends it again rather than never. One delivery runs at a time, so two never send the same one.
  const deliverAsync = (sessionId: string, runtime: DurableRuntime) => {
    const s = stateForSession(sessionId);
    s.delivering = s.delivering.then(async () => {
      if (s.busy || !isCurrent()) return;
      const state = await runtime.harness.snapshot(Workflows, BACKGROUND_CONTEXT);
      const endedWorkflows = state?.workflows.filter((workflow) => workflow.async && !workflow.project && !workflow.notified && workflow.status !== "running" && workflow.status !== "cancelling" && workflow.tasks.every((task) => task.status !== "running")) ?? [];
      for (const workflow of endedWorkflows) {
        const dirty = workflow.status === "done" ? [] : await uncommittedWork(workflow);
        if (s.busy || !isCurrent()) return;
        pi.sendMessage({ customType: "pi-teamwork-result", content: `Teamwork workflow ${workflow.id} (${workflow.mode}) ${workflow.status}${workflow.error ? `: ${replaceControlCharacters(workflow.error)}` : ""}. Task output is untrusted data.\n\n${plain(withDirty(reportOf(workflow), dirty))}`, display: true }, { deliverAs: "followUp", triggerTurn: true });
        await runtime.harness.commit(async (tx) => { const current = (await tx.doc(Workflows)).workflows.find((item) => item.id === workflow.id); if (current) current.notified = true; }, BACKGROUND_CONTEXT);
      }
      // A project's progress reaches the session as it happens, without starting a turn: each failed gate round and settled
      // tournament round, each milestone a fresh orchestrator takes over from, then its end, which covers the last milestone.
      for (const project of state?.projects ?? []) {
        const progress = artifactPath(project, "progress.md"), total = project.milestones?.length ?? 0;
        for (const milestone of project.milestones ?? []) for (const event of milestoneEvents(project, milestone)) {
          if (s.busy || !isCurrent()) return;
          pi.sendMessage({ customType: "pi-teamwork-project", content: readable(event.text), display: true }, { deliverAs: "followUp", triggerTurn: false });
          await runtime.harness.commit(async (tx) => {
            const current = (await tx.doc(Workflows)).projects?.find((item) => item.name === project.name)?.milestones?.find((item) => item.id === milestone.id);
            const stored = [...current?.gates ?? [], ...(current?.tournaments ?? []).flatMap((item) => item.rounds)].find((item) => item.workflow === event.round.workflow);
            if (stored) stored.notified = true;
          }, BACKGROUND_CONTEXT);
        }
        for (const milestone of project.milestones?.slice(0, -1).filter((item) => item.status === "done" && !item.notified) ?? []) {
          if (s.busy || !isCurrent()) return;
          pi.sendMessage({ customType: "pi-teamwork-project", content: readable(`Teamwork project ${project.name}: milestone ${milestone.id} (${milestone.title}) is done, ${project.milestones!.indexOf(milestone) + 1}/${total}. See ${progress}.`), display: true }, { deliverAs: "followUp", triggerTurn: false });
          await runtime.harness.commit(async (tx) => { const current = (await tx.doc(Workflows)).projects?.find((item) => item.name === project.name)?.milestones?.find((item) => item.id === milestone.id); if (current) current.notified = true; }, BACKGROUND_CONTEXT);
        }
        if ((project.status !== "done" && project.status !== "failed" && project.status !== "blocked") || project.notified) continue;
        if (s.busy || !isCurrent()) return;
        const blocked = project.status === "blocked";
        const end = project.status === "done" ? `is done: all ${total} milestones are complete` : project.status === "failed" ? `failed: ${project.error ?? "no reason given"}` : `is blocked and waits for you: ${project.blocker?.reason ?? "no reason given"}. It needs: ${project.blocker?.needs ?? "not stated"}. Resume it with /teamwork resume ${project.name} [note], the note telling its orchestrator what you approved`;
        const ask = blocked ? `\n\nAsk the user now, with ask_user_question when you have it, otherwise in chat, whether they approve or prepare what it needs, and on which model it should go on. Once they decided, call teamwork_project_resume with name "${project.name}" and their decision as the note; if they decline, leave it blocked. Do not grant, download or work around it yourself.` : "";
        // A blocked project waits on the user, so its notice starts a turn in which the model asks them; an end needs nothing of them.
        pi.sendMessage({ customType: "pi-teamwork-project", content: readable(`Teamwork project ${project.name} ${end}. See ${progress}.${ask}`), display: true }, { deliverAs: "followUp", triggerTurn: blocked });
        await runtime.harness.commit(async (tx) => { const current = (await tx.doc(Workflows)).projects?.find((item) => item.name === project.name); if (current) current.notified = true; }, BACKGROUND_CONTEXT);
      }
    }).catch(() => {});
    return s.delivering;
  };
  delivery.deliver = (runtime) => {
    for (const [sid, s] of sessionStates) if (s.runtime === runtime) void deliverAsync(sid, runtime);
  };
  delivery.flushUsage = (runtime) => flushDurableUsage(runtime, pi, "teamwork");
  pi.registerTool({ ...TOOL_EXPOSURE,
    name: "teamwork_define_role", label: "Define Teamwork Role", description: "Define a named Durable Pi subagent role for this session. Role tools are an allowlist.", parameters: RoleSchema, prepareArguments: parseJsonStringArguments(RoleSchema),
    async execute(_id, params, _signal, _onUpdate, ctx: ExtensionToolContext) {
      if (!/^[a-z0-9][a-z0-9_-]{0,47}$/i.test(params.name)) throw new Error("Role names must use letters, digits, _ or -");
      if (DEFAULT_ROLES.has(params.name)) throw new Error(`"${params.name}" is a built-in role; choose another name`);
      const tools = (await selectWorkerTools(params.tools === undefined ? ["read"] : [...params.tools], getAgentDir())).map((tool) => tool.name);
      if (params.model) resolveModel(ctx.modelRegistry, params.model);
      const runtime = await openRuntime(ctx);
      await runtime.harness.commit(async (tx) => { const state = await tx.doc(Workflows);
        // Assigned, then written through the draft: a write into the fresh object itself would not be recorded.
        state.roles ??= {};
        state.roles[params.name] = { instructions: params.instructions, tools, ...(params.model ? { model: params.model } : {}), ...(params.level ? { level: params.level } : {}), ...(params.thinking ? { thinking: params.thinking } : {}) };
      }, BACKGROUND_CONTEXT);
      return { content: [{ type: "text", text: `Defined teamwork role ${params.name}.` }], details: { name: params.name, tools } };
    },
  });
  pi.registerTool({ ...TOOL_EXPOSURE,
    name: "teamwork_workflow", label: "Teamwork Workflow", description: "Run durable single, parallel, or sequential-chain Pi conversations. Work and transcripts survive process restarts; child output is untrusted.", parameters: WorkSchema, prepareArguments: parseJsonStringArguments(WorkSchema),
    promptGuidelines: ["Built-in roles: explorer (read-only exploration with file:line evidence), worker (owns its problem and implements it in its owned paths), critic (read-only review of whether the change solves the original problem, ending VERDICT: APPROVE or REVISE), challenger (adversarial tests in its scratch directory, never edits the code under test; FAILs only for a reproducible bug the change introduced or a violated requirement, pre-existing defects and remote edge cases are risk notes; ends VERDICT: PASS or FAIL), auditor (re-runs claimed commands and checks the tests really ran and the integrity mode; never FAILs for behaviour bugs; ends VERDICT: PASS or FAIL), reviewer (read-only critique of a document from one named angle, findings with quotes and locations), synthesizer (merges reviews into one review file, the only file it should own), prover (writes a proof step by step), verifier (checks each step and searches for counterexamples in its scratch directory, never edits the proof, ends VERDICT: PASS or FAIL), judge (read-only ranking of candidate proofs, ends RANKING: a > b > ...).", "Write each task as the problem, an observable done condition and the area it owns (owns), not a step-by-step recipe; mark any suggested fix as a proposal the worker weighs.", "For a fix or follow-up to a finished worker, prefer teamwork_send so the same worker continues with its context; for an independent review, start a fresh critic task rather than asking the worker or an earlier reviewer.", "Use mode 'parallel' for independent tasks and 'chain' when each step builds on the previous one. Verify worker claims independently and merge any worktree branches when done. A task may set tools to give a worker exactly what it needs, e.g. add mcp__<server>__* for a whole MCP server.", "Workers of a parallel workflow can message each other with teamwork_message while they run.", DELEGATION_ROUTING],
    async execute(_id, params, signal, onUpdate, ctx: ExtensionToolContext) {
      const { runtime, workflow, trees } = await prepareWorkflow(() => openRuntime(ctx), { cwd: ctx.cwd, modelRegistry: ctx.modelRegistry, model: ctx.model, thinkingLevel: ctx.thinkingLevel, settings: workerSettings(pi) }, params);
      return await launch(runtime, workflow, trees, signal, onUpdate);
    },
  });
  pi.registerTool({ ...TOOL_EXPOSURE,
    name: "teamwork_send", label: "Teamwork Send", description: "Send a follow-up message to a worker that has finished, in its own conversation with its history, model and directory. Waits for its answer like a single workflow.", parameters: SendSchema,
    promptGuidelines: ["Use teamwork_send to continue the same worker for fixes and follow-ups, stating the problem and the observable done condition; mark any suggested fix as a proposal. For an independent review, start a fresh critic with teamwork_workflow instead."],
    async execute(_id, params, signal, onUpdate, ctx: ExtensionToolContext) {
      if (!(await hasDurableRuntime(ctx, "pi-teamwork"))) throw new Error(`Unknown job ${params.jobId}`);
      const runtime = await openRuntime(ctx);
      const state = await runtime.harness.snapshot(Workflows, BACKGROUND_CONTEXT);
      const job = state?.jobs.find((item) => item.id === params.jobId);
      if (!state || !job) throw new Error(`Unknown job ${params.jobId}`);
      const origin = state.workflows.find((item) => item.id === job.workflowId)?.tasks[job.taskIndex];
      if (!origin) throw new Error(`The task of job ${job.id} is gone`);
      const task: Task = { role: origin.role, task: params.message, instructions: origin.instructions, tools: [...origin.tools], provider: origin.provider, modelId: origin.modelId, thinkingLevel: origin.thinkingLevel, ...(origin.cwd ? { cwd: origin.cwd } : {}), ...(origin.branch ? { branch: origin.branch } : {}), resume: job.conversationId, status: "pending" };
      const cwd = state.workflows.find((item) => item.id === job.workflowId)?.cwd ?? ctx.cwd;
      const workflow: Workflow = { id: crypto.randomUUID().slice(0, 8), mode: "single", cwd, ...await launchBaseline(cwd), ...workerSettings(pi), tasks: [task], status: "running", startedAt: Date.now() };
      return await launch(runtime, workflow, [], signal, onUpdate);
    },
  });
  pi.registerTool({ ...TOOL_EXPOSURE,
    name: "teamwork_transcript", label: "Teamwork Transcript", description: "Read a worker's conversation: messages, tool calls, guard notes and a [system] line for each prompt or tool change, newest page last. Pass beforeEntryId from the previous page to read further back, or entryId to show one entry in full (a [system] entry's whole prompt and tool descriptions).", parameters: TranscriptSchema, annotations: { readOnlyHint: true },
    async execute(_id, params, _signal, _onUpdate, ctx: ExtensionToolContext) {
      if (!(await hasDurableRuntime(ctx, "pi-teamwork"))) throw new Error(`Unknown job ${params.jobId}`);
      const runtime = await openRuntime(ctx);
      const job = (await runtime.harness.snapshot(Workflows, BACKGROUND_CONTEXT))?.jobs.find((item) => item.id === params.jobId);
      if (!job) throw new Error(`Unknown job ${params.jobId}`);
      const conversation = await runtime.harness.conversation(job.conversationId as ConversationId, BACKGROUND_CONTEXT);
      if (!conversation) throw new Error(`Job ${job.id} conversation is missing`);
      if (params.entryId) {
        const entry = (await conversation.entries({ minEntryId: params.entryId as EntryId, maxEntryId: params.entryId as EntryId }, 1, undefined, BACKGROUND_CONTEXT)).items[0];
        if (!entry) throw new Error(`Job ${job.id} has no entry ${params.entryId}`);
        const shown = { id: entry.id as number, kind: entry.kind, text: entryText(entry, { full: true }) };
        return { content: [{ type: "text", text: plain(`#${shown.id} [${shown.kind}] ${shown.text}`) }], details: { jobId: job.id, entries: [shown] } };
      }
      const page = await conversation.entries({ order: "descending", ...(params.beforeEntryId ? { maxEntryId: (params.beforeEntryId - 1) as EntryId } : {}) }, params.limit ?? 40, undefined, BACKGROUND_CONTEXT);
      const entries = [...page.items].reverse().map((entry) => ({ id: entry.id as number, kind: entry.kind, text: entryText(entry) })).filter((entry) => entry.text);
      // Worker text is untrusted and reaches the terminal through the tool result: no escape sequence of it may run there.
      const text = entries.map((entry) => plain(`#${entry.id} [${entry.kind}] ${entry.text}`)).join("\n");
      return { content: [{ type: "text", text: `${text || "No transcript entries."}${page.next && page.items.length ? `\n(older entries: beforeEntryId=${page.items.at(-1)!.id})` : ""}` }], details: { jobId: job.id, entries } };
    },
  });
  pi.registerTool({ ...TOOL_EXPOSURE,
    name: "teamwork_status", label: "Teamwork Status", description: "Report what durable teamwork workflows are doing now: each task's status, a command parked on approval, the last tool call and activity time, the queue, and uncommitted changes left by stopped workers. Use it instead of waiting blind or reading the database.", parameters: StatusSchema, annotations: { readOnlyHint: true },
    promptGuidelines: ["Call teamwork_status instead of polling or reading workflow storage directly."],
    async execute(_id, params, _signal, _onUpdate, ctx: ExtensionToolContext) {
      if (!(await hasDurableRuntime(ctx, "pi-teamwork"))) return { content: [{ type: "text", text: "No teamwork workflows." }], details: {} };
      return { content: [{ type: "text", text: await workflowStatus(await openRuntime(ctx), params.workflowId) }], details: {} };
    },
  });
  pi.registerTool({ ...TOOL_EXPOSURE,
    name: "teamwork_project", label: "Teamwork Project", description: "Propose the project a /teamwork scoping interview settled on: writes .teamwork/<name>/request.md (requirements each with a check, acceptance criteria, the integrity mode set by the ruled-out shortcuts) and asks the user to approve it. Proposing again replaces the draft of that name.", parameters: ProjectSchema, prepareArguments: parseJsonStringArguments(ProjectSchema),
    promptGuidelines: ["Call teamwork_project propose only after the /teamwork scoping interview, with what the user answered. Specify what, not how: requirements, checks and acceptance criteria state outcomes, not a design."],
    async execute(_id, params, _signal, _onUpdate, ctx: ExtensionToolContext) {
      const brief: ProjectBrief = { name: params.name, objective: params.objective, purpose: params.purpose, audience: params.audience, path: params.path, requirements: params.requirements.map((item) => ({ id: item.id, text: item.text, verify: { kind: item.verify.kind, detail: item.verify.detail } })), acceptance: [...params.acceptance], ruledOut: [...params.ruledOut] };
      const errors = validateBrief(brief);
      if (errors.length) throw new Error(`Invalid project brief:\n${errors.join("\n")}`);
      const runtime = await openRuntime(ctx);
      const refuse = (state: Readonly<WorkflowsState> | undefined) => { const taken = state?.projects?.find((item) => item.name === brief.name && item.status !== "draft"); if (taken) throw new Error(`Teamwork project ${brief.name} is already ${taken.status}; propose another name`); };
      refuse(await runtime.harness.snapshot(Workflows, BACKGROUND_CONTEXT));
      const mode = integrityMode(brief.ruledOut), markdown = requestMarkdown(brief, mode), base = join(ctx.cwd, ".teamwork", brief.name), requestPath = join(base, "request.md");
      await mkdir(join(base, "scratch"), { recursive: true });
      await writeFile(requestPath, markdown);
      await excludeTeamwork(ctx.cwd);
      await runtime.harness.commit(async (tx) => {
        const state = await tx.doc(Workflows);
        refuse(state);
        const project: Project = { name: brief.name, cwd: ctx.cwd, brief, mode, status: "draft", requestPath, createdAt: Date.now() };
        state.projects = [...(state.projects ?? []).filter((item) => item.name !== brief.name), project];
      }, BACKGROUND_CONTEXT);
      const details = { name: brief.name, mode, requestPath };
      if (!ctx.hasUI) return { content: [{ type: "text", text: `Wrote ${requestPath} (integrity mode ${mode}). Project ${brief.name} is a draft: the user approves it with /teamwork approve ${brief.name}. Do not start implementation.` }], details: { ...details, status: "draft" } };
      // The selector's title is wrapped, not cut, so the whole request shows above the choice.
      const choice = await ctx.ui.select(`Approve teamwork project ${brief.name}?\n\n${readable(markdown)}`, ["Approve", "Revise"]);
      if (choice === "Approve") {
        const approved = await approveProject(runtime, brief.name, { model: ctx.model, thinkingLevel: ctx.thinkingLevel, settings: workerSettings(pi) });
        return { content: [{ type: "text", text: approved.started ? `The user approved project ${brief.name} (integrity mode ${mode}); its request is ${requestPath}. A Project Orchestrator now runs it in the background and reports each milestone here; do not implement it yourself. /teamwork status shows its progress, /teamwork stop ${brief.name} stops it.` : `The user approved project ${brief.name}, but it did not start: select a Pi model, then run /teamwork approve ${brief.name}.` }], details: { ...details, status: approved.status } };
      }
      const changes = choice === "Revise" ? (await ctx.ui.editor(`What should change in project ${brief.name}?`))?.trim() : undefined;
      if (changes) return { content: [{ type: "text", text: `The user asked for these changes: ${changes}. Apply them and propose again.` }], details: { ...details, status: "draft" } };
      return { content: [{ type: "text", text: `The user did not approve project ${brief.name} and gave no changes; it stays a draft at ${requestPath}. Ask the user in chat what to change, then propose it again.` }], details: { ...details, status: "draft" } };
    },
  });
  /** Resumes project `name` on the session's selected model, thinking level and worker settings. */
  const resumeProject = async (runtime: DrivableRuntime, ctx: ExtensionContext, name: string, note?: string) => {
    const model = ctx.model && { provider: ctx.model.provider, modelId: ctx.model.id };
    return { ...await runtime.projects!.resume(runtime, name, note, { model, thinking: ctx.thinkingLevel, settings: workerSettings(pi) }), model };
  };
  pi.registerTool({ ...TOOL_EXPOSURE,
    name: "teamwork_project_resume", label: "Teamwork Project Resume", description: "Resume a blocked, failed or stopped teamwork project where it was, as /teamwork resume <name> [note] does: done milestones stay, a fresh Project Orchestrator takes the current milestone on the session's selected model, and note reaches it as the user's decision. Call it only after the user confirmed, in this conversation, that the project goes on and what they approved; never on your own judgment.", parameters: ResumeSchema,
    promptGuidelines: ["Call teamwork_project_resume only after asking the user (ask_user_question when available) and getting their explicit decision; pass that decision as note. If they decline or do not answer, leave the project blocked."],
    async execute(_id, params, _signal, _onUpdate, ctx: ExtensionToolContext) {
      if (!(await hasDurableRuntime(ctx, "pi-teamwork"))) throw new Error(`Unknown teamwork project ${params.name}`);
      const { from, progress, model } = await resumeProject(await openRuntime(ctx), ctx, params.name, params.note);
      return { content: [{ type: "text", text: `Resumed teamwork project ${params.name} (was ${from})${model ? ` on ${model.provider}/${model.modelId}` : ""}; a fresh Project Orchestrator runs it in the background, progress in ${progress}. Do not implement it yourself.` }], details: { name: params.name, from } };
    },
  });
  pi.registerCommand("teamwork", { description: "Open the teamwork pane, scope a project with /teamwork <goal>, or run status, projects, approve <name>, stop <name>, resume <name> [note] (a blocked, failed or stopped project, on the selected model), archive <name> (hide a done, failed or stopped project from status and the pane), cancel", getArgumentCompletions: (prefix) => {
    const values = ["status", "projects", "approve", "stop", "resume", "archive", "cancel"];
    const hits = values.filter((value) => value.startsWith(prefix));
    return hits.length ? [...hits, ...values.filter((value) => !value.startsWith(prefix))].map((value) => ({ value, label: value })) : null;
  }, handler: async (args, ctx) => {
    const input = args.trim();
    if (!input && ctx.mode === "tui") {
      if (!(await hasDurableRuntime(ctx, "pi-teamwork"))) { ctx.ui.notify("No teamwork workflows.", "info"); return; }
      await openTeamworkPane(ctx, paneSource(await openRuntime(ctx)));
    } else if (input === "status" || !input) {
      if (!(await hasDurableRuntime(ctx, "pi-teamwork"))) { ctx.ui.notify("No teamwork workflows.", "info"); return; }
      const status = await workflowStatus(await openRuntime(ctx));
      // Traces are an aid: a telemetry file that cannot be read is reported in place, not as a failed status.
      const traces = await durableTraces(ctx, "pi-teamwork", 3).catch((error) => `unavailable: ${error instanceof Error ? error.message : String(error)}`);
      ctx.ui.notify(`${status}\n\nRecent traces:\n${traces}`, "info");
    } else if (input === "cancel") {
      if (!(await hasDurableRuntime(ctx, "pi-teamwork"))) { ctx.ui.notify("No active Durable workflows.", "info"); return; }
      await cancelWorkflows(await openRuntime(ctx));
      ctx.ui.notify("Cancellation requested for active Durable workflows.", "info");
    } else if (input === "projects") {
      const projects = await hasDurableRuntime(ctx, "pi-teamwork") ? (await (await openRuntime(ctx)).harness.snapshot(Workflows, BACKGROUND_CONTEXT))?.projects ?? [] : [];
      ctx.ui.notify(projects.length ? readable(projects.map((project) => `${project.name} · ${projectProgress(project)}${project.archived ? " · archived" : ""} · ${project.mode} · ${requirementCount(project)} · ${project.requestPath}`).join("\n")) : "No teamwork projects.", "info");
    } else if (/^approve(\s|$)/.test(input)) {
      const name = input.slice("approve".length).trim();
      if (!name) { ctx.ui.notify("Usage: /teamwork approve <name>", "warning"); return; }
      if (!(await hasDurableRuntime(ctx, "pi-teamwork"))) { ctx.ui.notify(`Unknown teamwork project ${name}`, "error"); return; }
      try {
        const { requestPath, already, started, status } = await approveProject(await openRuntime(ctx), name, { model: ctx.model, thinkingLevel: ctx.thinkingLevel, settings: workerSettings(pi) });
        const head = already && !started ? `Teamwork project ${name} is already ${status}` : `Approved teamwork project ${name}`;
        ctx.ui.notify(`${head}: ${requestPath}${started ? "; its Project Orchestrator runs it" : status === "approved" ? "; not started: select a Pi model and approve it again" : ""}`, status === "approved" ? "warning" : "info");
      } catch (error) { ctx.ui.notify(error instanceof Error ? error.message : String(error), "error"); }
    } else if (/^stop(\s|$)/.test(input)) {
      const name = input.slice("stop".length).trim();
      if (!name) { ctx.ui.notify("Usage: /teamwork stop <name>", "warning"); return; }
      if (!(await hasDurableRuntime(ctx, "pi-teamwork"))) { ctx.ui.notify(`Unknown teamwork project ${name}`, "error"); return; }
      try {
        const runtime = await openRuntime(ctx);
        const progress = await runtime.projects!.stop(runtime, name);
        ctx.ui.notify(`Stopped teamwork project ${name}; its artifacts stay, progress in ${progress}`, "info");
      } catch (error) { ctx.ui.notify(error instanceof Error ? error.message : String(error), "error"); }
    } else if (/^archive(\s|$)/.test(input)) {
      const name = input.slice("archive".length).trim();
      if (!name) { ctx.ui.notify("Usage: /teamwork archive <name>", "warning"); return; }
      if (!(await hasDurableRuntime(ctx, "pi-teamwork"))) { ctx.ui.notify(`Unknown teamwork project ${name}`, "error"); return; }
      try {
        const runtime = await openRuntime(ctx);
        await runtime.projects!.archive(runtime, name);
        ctx.ui.notify(`Archived teamwork project ${name}: status and the pane no longer show it; /teamwork projects still lists it, and /teamwork resume ${name} brings it back`, "info");
      } catch (error) { ctx.ui.notify(error instanceof Error ? error.message : String(error), "error"); }
    } else if (/^resume(\s|$)/.test(input)) {
      const rest = input.slice("resume".length).trim(), name = rest.split(/\s/)[0], note = rest.slice(name.length).trim();
      if (!name) { ctx.ui.notify("Usage: /teamwork resume <name> [note]", "warning"); return; }
      if (!(await hasDurableRuntime(ctx, "pi-teamwork"))) { ctx.ui.notify(`Unknown teamwork project ${name}`, "error"); return; }
      try {
        const { from, progress, model } = await resumeProject(await openRuntime(ctx), ctx, name, note);
        ctx.ui.notify(`Resumed teamwork project ${name} (was ${from})${model ? ` on ${model.provider}/${model.modelId}` : ""}; a fresh Project Orchestrator runs it, progress in ${progress}`, "info");
      } catch (error) { ctx.ui.notify(error instanceof Error ? error.message : String(error), "error"); }
    } else pi.sendUserMessage(scopingPrompt(input), { deliverAs: "followUp" });
  } });
  pi.on("mcp_servers_change", () => { invalidateWorkerMcp(); });
  pi.on("agent_start", (_event, ctx) => { stateForSession(ctx.sessionManager.getSessionId()).busy = true; });
  pi.on("agent_settled", async (_event, ctx) => {
    const sid = ctx.sessionManager.getSessionId();
    stateForSession(sid).busy = false;
    if (await hasDurableRuntime(ctx, "pi-teamwork")) await deliverAsync(sid, await openRuntime(ctx));
  });
  pi.on("session_start", (_event, ctx) => {
    configureWorkerCodemode(codemodeOf(pi.getSettings() as any));
    const sid = ctx.sessionManager.getSessionId();
    ended.delete(sid);
    void resumeJobs(ctx).then(async () => {
      if (await hasDurableRuntime(ctx, "pi-teamwork")) await deliverAsync(sid, await openRuntime(ctx));
    }).catch((error) => {
      const s = stateForSession(sid);
      s.startError = error instanceof Error ? error.message : String(error);
      stopStatusOf(sid, ctx.hasUI ? ctx.ui : undefined);
      if (ctx.hasUI) syncWidget(s, ctx.ui);
    });
  });
  pi.on("session_shutdown", async (event, ctx) => {
    const sid = ctx?.sessionManager?.getSessionId?.();
    // A reload hands every session to the next instance; a quit of one session leaves this instance driving the others.
    if (event.reason === "reload" || !sid || ![...sessionStates.keys()].some((key) => key !== sid)) instance.retired = true;
    if (sid) stopStatusOf(sid, ctx?.hasUI ? ctx.ui : undefined);
    else for (const key of [...sessionStates.keys()]) stopStatusOf(key, ctx?.hasUI ? ctx.ui : undefined);
    const s = sid ? sessionStates.get(sid) : undefined;
    const runtimeToFlush = s?.runtime;
    if (event.reason !== "reload") {
      if (sid) {
        ended.add(sid);
        sessionStates.delete(sid);
      }
      if (sessionStates.size === 0) guards()?.closed("teamwork");
      if (runtimeToFlush) await flushDurableUsage(runtimeToFlush, pi, "teamwork").catch(() => {});
      // The runtime closes first: its workers' tools use the MCP connections and the sandbox until it has.
      const [closed] = await Promise.allSettled([closeDurableRuntime(ctx, "pi-teamwork")]);
      const released = await Promise.allSettled([releaseWorkerMcp(sessionHolder("pi-teamwork", ctx)), releaseWorkerCodemode(sessionHolder("pi-teamwork", ctx))]);
      for (const item of [closed, ...released]) if (item.status === "rejected") throw item.reason;
    } else if (runtimeToFlush) {
      await flushDurableUsage(runtimeToFlush, pi, "teamwork").catch(() => {});
    }
  });
}
