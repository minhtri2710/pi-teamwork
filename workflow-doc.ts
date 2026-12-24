import { Type, type Static } from "typebox";
import { type ExtensionContext, type ModelRegistry } from "@earendil-works/pi-coding-agent";
import type { JsonValue } from "@earendil-works/chord/json";
import type { ModelThinkingLevel } from "@earendil-works/pi-ai";
import { defineDoc, type CompactionSettings } from "@earendil-works/pi-durable";
import { type TaskLevel } from "@minhtri2710/pi-durable-shared/levels";
import { type WorkerCodemode } from "@minhtri2710/pi-durable-shared/worker-codemode";
import { type DurableRuntime } from "@minhtri2710/pi-durable-shared/durable-runtime";
import { type Messaging } from "./messaging.ts";
import { MAX_TASKS, ModeSchema, type GateTag, ThinkingSchema, WorkTaskSchema, type Project, type ProjectRunner, type ProjectSettings } from "./project-runner.ts";

/** The workflows document and the shapes, limits and built-in roles a workflow is made of. */
export const MAX_CONCURRENCY = 4;
export const MAX_WORKFLOWS = 50;
export type Job = {
  id: string;
  workflowId: string;
  taskIndex: number;
  prompt: string;
  conversationId: number;
  submissionId?: number;
  status: "running" | "done" | "failed" | "aborted";
  startedAt?: number;
  endedAt?: number;
  output?: string;
  error?: string;
  gateNote?: string
};
export type Task = {
  role: string;
  task: string;
  instructions: string;
  tools: string[];
  owns?: string[];
  scratch?: string;
  provider: string;
  modelId: string;
  thinkingLevel: ModelThinkingLevel;
  cwd?: string;
  branch?: string;
  resume?: number;
  status: "pending" | "running" | "done" | "failed" | "aborted";
  startedAt?: number;
  endedAt?: number;
  jobId?: string;
  output?: string;
  error?: string;
  gateNote?: string; /** Models (provider/id) its workers failed on with a transient error: a fallback skips them. */ attemptedModels?: string[]
};
export type PeerMessage = { seq: number; from: string; to: string; text: string; timestamp: number };
/** A workflow a project orchestrator delegated names its project and that orchestrator's conversation, which gets its report; a gate workflow also names what it judges, and the runtime acts on its verdict. */
export type Workflow = {
  messages?: PeerMessage[];
  id: string;
  project?: string;
  orchestratorConversation?: number;
  gate?: GateTag;
  mode: "single" | "parallel" | "chain";
  cwd: string;
  /** A snapshot tree of cwd at launch (snapshotTree), so a stopped worker's partial work is told apart from changes made before it. */
  baseline?: string;
  /** The commit checked out at launch, the empty tree before the first one, unset when unknown: what baseline has beyond it was uncommitted already. */
  head?: string;
  async?: boolean;
  notified?: boolean;
  /** The session entry it was launched at: its result enters the conversation only on a branch that holds it. Unset for a project's workflows. */
  anchor?: string | null;
  compaction?: CompactionSettings & JsonValue;
  codemode?: WorkerCodemode;
  review?: boolean;
  testCommand?: string;
  reviewModel?: string;
  reviewThinking?: ModelThinkingLevel;
  tasks: Task[];
  status: "running" | "done" | "failed" | "cancelling" | "cancelled";
  startedAt?: number;
  error?: string
};
type Role = { instructions: string; tools: string[]; model?: string; level?: TaskLevel; thinking?: ModelThinkingLevel };
export type WorkflowsState = { jobs: Job[]; workflows: Workflow[]; roles?: Record<string, Role>; projects?: Project[] } & Record<string, JsonValue>;
export const Workflows = defineDoc<WorkflowsState>({ kind: "teamwork.workflows", version: 1, scope: "session", initial: () => ({ jobs: [], workflows: [] }), checkpointWhen: (_value, _ops, info) => info.deltasSinceBase > 32 });
export const DEFAULT_ROLES = new Map<string, Role>([
  [
    "explorer",
    {
      instructions:
        "Explore the repository read-only: trace call chains from the entry points and evaluate candidate solutions. Do not modify source files. Report your findings with file:line evidence.",
      tools: ["read", "grep", "find", "bash"]
    }
  ],
  [
    "worker",
    {
      instructions:
        "Own the problem your task states, not only its steps: choose the simplest route that solves it and is easy to" +
          " undo, and treat any suggested fix as a proposal you may replace with a better one, saying why. Keep to the" +
          " paths you own; if something outside them blocks you, make the smallest needed fix. When a command fails, read" +
          " its error and change your approach instead of rerunning it unchanged. Write unit tests for what you change." +
          " Report the changed files, every file you touched outside the paths you own, and how you verified them.",
      tools: ["read", "grep", "find", "bash", "edit", "write"]
    }
  ],
  [
    "critic",
    {
      instructions:
        "Review the change independently; do not edit files. Judge in this order: (1) does it solve the original problem" +
          " the task states; (2) did the framing or the worker's route drift from that problem; (3) real runtime bugs," +
          " weighted by how likely and how harmful they are, then interface conformance and the project's style. A rare or" +
          " theoretical edge case, or a defect that predates the change, is a risk note, not a reason to revise. Report" +
          " each finding with file:line, then end with the line `VERDICT: APPROVE` or `VERDICT: REVISE`.",
      tools: ["read", "grep", "find", "bash"]
    }
  ],
  [
    "challenger",
    {
      instructions:
        "Stress-test the change: write adversarial tests (edge cases, failure paths, worst-case inputs for runtime and" +
          " memory) only in your scratch directory, and run them. Never edit the code under test. FAIL only for a" +
          " reproducible regression or bug the change introduced, or a requirement of the task it violates; a defect that" +
          " predates the change, or an unlikely or remote edge case, goes under Risk Notes and does not fail. When you" +
          " re-check a revised change, re-run the earlier failing cases first, then target what changed since. Report each" +
          " failing case with the command that reproduces it, then the Risk Notes, then end with `VERDICT: PASS` or" +
          " `VERDICT: FAIL`.",
      tools: ["read", "grep", "find", "bash", "edit", "write"]
    }
  ],
  [
    "reviewer",
    {
      instructions:
        "Review the document your task names from the one angle it names (correctness, clarity, novelty or risks)," +
          " read-only. Report each finding with a short exact quote of the text it is about and its location (section or" +
          " line), why it matters and what would fix it. Do not edit files. End with a one-paragraph summary of your" +
          " angle's verdict on the document.",
      tools: ["read", "grep", "find", "bash"]
    }
  ],
  [
    "synthesizer",
    {
      instructions:
        "Merge the reviews your task gives you into one review file, the only file you write: group the findings by" +
          " angle, keep each one's quote and location, drop duplicates, and rank them by severity. Check each quote against" +
          " the source document before you keep it. Report what you wrote.",
      tools: ["read", "grep", "find", "bash", "edit", "write"]
    }
  ],
  [
    "prover",
    {
      instructions:
        "Prove or derive what your task states, step by step: state the claim and every assumption, then number each" +
          " step and say what it follows from. Check computations with scripts in your scratch directory. Write the proof" +
          " only where your task says. Report what you proved and any step you could not close.",
      tools: ["read", "grep", "find", "bash", "edit", "write"]
    }
  ],
  [
    "verifier",
    {
      instructions:
        "Verify a proof: check every step in order against the assumptions and the steps before it, and search for" +
          " counterexamples to the statement and each lemma with scripts only in your scratch directory, and run them." +
          " Never edit the proof. Report the first step that fails and each counterexample with the command that finds it," +
          " then end with `VERDICT: PASS` when every step holds and no counterexample is found, else `VERDICT: FAIL`.",
      tools: ["read", "grep", "find", "bash", "edit", "write"]
    }
  ],
  [
    "judge",
    {
      instructions:
        "Rank the candidate proofs your task lists, read-only: a correct, complete proof of the exact statement beats" +
          " any flawed one, then rigor, then clarity. Do not edit files. Give a short reason for each place, then end with" +
          " one line `RANKING: <best> > ... > <worst>` naming every candidate exactly once.",
      tools: ["read", "grep", "find", "bash"]
    }
  ],
  [
    "auditor",
    {
      instructions:
        "Audit the claimed evidence: re-run the claimed commands and compare their real output with the claims, and make" +
          " sure the tests really ran and were not mocked, skipped or weakened. When given the project's integrity mode," +
          " check the work against it. Judge only that: FAIL when a claim does not reproduce, a test did not really run or" +
          " was weakened, or the work breaks the integrity mode; a behaviour bug is the critic's and the challenger's to" +
          " judge, so list it as a risk note, never FAIL for it. Do not edit files. End with `VERDICT: PASS` or `VERDICT:" +
          " FAIL` and the reasons.",
      tools: ["read", "grep", "find", "bash"]
    }
  ],
]);
/** Roles that write only to their scratch directory unless their task names owns: they test what others wrote and never edit it. */
export const SCRATCH_ONLY = new Set(["challenger", "verifier"]);
/** Whether a workflow's tasks are told of their peers and get teamwork_message: parallel ones with two or more tasks, except gates, which judge independently. */
export const peered = (workflow: Pick<Workflow, "mode" | "tasks" | "gate">) => workflow.mode === "parallel" && workflow.tasks.length > 1 && !workflow.gate;
export const WorkSchema = Type.Object({
  mode: ModeSchema,
  review: Type.Optional(
    Type.Boolean({ description: "A reviewer conversation checks each answer and may send the worker back, at most twice." })),
  testCommand: Type.Optional(
    Type.String({
      maxLength: 500,
      description: "Shell command run after a worker edits files; a failure sends the worker back, at most twice."
    })),
  reviewModel: Type.Optional(
    Type.String({
      description:
        "review only: provider/id of the model the reviewer runs on; use another model than the worker's for an independent check. Omitted: the worker's own model."
    })),
  reviewThinking: Type.Optional(ThinkingSchema),
  async: Type.Optional(
    Type.Boolean({
      description:
        "true: return the workflow id at once and run in the background; Pi sends one follow-up message with the result when it ends, so the turn is not held meanwhile."
    })),
  worktree: Type.Optional(
    Type.Boolean({
      description:
        "parallel only: true gives each task whose role can edit or write its own git worktree and branch; false shares the directory. Default: a worktree for each such task when two or more can write, unless every one of them has owns."
    })),
  tasks: Type.Array(WorkTaskSchema, { minItems: 1, maxItems: MAX_TASKS })
});
// Teamwork's drive scheduling rides on the runtime object but is teamwork's own concern, so the shared DurableRuntime
// type does not carry it; the members stay optional, so a plain DurableRuntime remains assignable.
export type DrivableRuntime = DurableRuntime & {
  messaging?: Messaging;
  projects?: ProjectRunner;
  modelRegistry?: ExtensionContext["modelRegistry"];
  drive?: Promise<void>;
  requestDrive?: () => Promise<void>;
  deliverAsync?: () => void;
  flushUsage?: () => Promise<void>
};
/** What a workflow takes from the session that starts it, as plain values: a durable tool passes those stored on its project. */
export type WorkflowEnv = { cwd: string; modelRegistry: Pick<ModelRegistry, "find" | "hasConfiguredAuth">; model: { provider: string; id: string } | undefined; thinkingLevel: ModelThinkingLevel | undefined; settings: ProjectSettings; anchor?: string | null };
export type WorkParams = Static<typeof WorkSchema>;
