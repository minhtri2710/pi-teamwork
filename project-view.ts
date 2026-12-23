import { dirname, isAbsolute, relative } from "node:path";
import { replaceControlCharacters } from "@earendil-works/pi-tui";
import type { DetailLine } from "./pane.ts";
import { ACCEPTED, ARCHIVABLE, isActive, lastRound, milestonePosition, projectProgress, type GateRound, type GateTag, type Milestone, type Project } from "./project-runner.ts";
import { formatElapsed } from "@minhtri2710/pi-durable-shared/status";
import { MARK } from "./workflow-state.ts";

/** A workflow as the project views read it. */
export type ProjectWorkflow = { id: string; project?: string; gate?: GateTag; status: string; tasks: readonly { status: string }[] };

/** What a project workflow does, in a few words: `delegate`, `gates M2 r1` or `success audit`. */
export const workflowKind = (workflow: Readonly<Pick<ProjectWorkflow, "gate">>) => !workflow.gate ? "delegate" : workflow.gate.success ? "success audit" : `gates ${workflow.gate.milestone} r${workflow.gate.round}`;
/** The project's workflow that runs now; one runs at a time. */
export const currentWorkflow = (project: Readonly<Pick<Project, "name">>, workflows: readonly ProjectWorkflow[]) => workflows.find((workflow) => workflow.project === project.name && isActive(workflow));

/** A judged round in a few words: `round 2/3 · critic REVISE` names what failed; `gates PASS` or `Success Auditor PASS` when all passed. */
function roundSummary(round: Readonly<GateRound>, last: number) {
  const items = (round.items ?? []).filter((item) => item.verdict !== "PASS").map((item) => `${item.id} ${item.verdict}`);
  const failing = round.verdicts.filter((item) => item.verdict !== (ACCEPTED[item.role] ?? ["PASS"])[0]).map((item) => `${item.role} ${item.verdict}`);
  return `round ${round.round}/${last} · ${round.success ? [`Success Auditor ${round.pass ? "PASS" : "FAIL"}`, ...items].join(", ") : round.pass ? "gates PASS" : failing.join(", ") || "gates FAIL"}`;
}
/** A milestone's latest gate round, or the round its gates run now. */
function gateSummary(milestone: Readonly<Milestone>, running: Readonly<ProjectWorkflow> | undefined) {
  const gate = running?.gate?.milestone === milestone.id ? running.gate : undefined;
  if (gate) return `round ${gate.round}/${lastRound(milestone)} · ${gate.success ? "Success Auditor" : "gates"} running`;
  const last = milestone.gates?.at(-1);
  return last && roundSummary(last, lastRound(milestone));
}

/**
 * A project by its milestones, for the pane, teamwork_status and /teamwork status, in sections a blank line apart: its status
 * (progress, mode, time since it started; a failed project's error, or what a blocked one waits for), its milestones with
 * their latest gate round, then `current` (the pane's running workflow), then its artifacts, relative to its directory.
 * `workflows` may hold other projects' workflows.
 */
export function projectLines(project: Readonly<Project>, workflows: readonly ProjectWorkflow[], now: number, current: readonly DetailLine[] = []): DetailLine[] {
  const running = currentWorkflow(project, workflows), milestones = project.milestones ?? [];
  const lines: DetailLine[] = [
    {
      kind: "header",
      text: [
        `◆ ${project.name}`,
        projectProgress(project),
        project.mode,
        ...(project.startedAt === undefined ? [] : [formatElapsed((project.endedAt ?? now) - project.startedAt)])
      ].join(" · ")
    }
  ];
  if (project.model) lines.push({ kind: "detail", text: `Model    ${project.model.provider}/${project.model.modelId}${project.thinking ? ` (${project.thinking})` : ""}` });
  if (project.status === "failed") lines.push({ kind: "error", text: `Error    ${project.error ?? "No reason given."}` });
  if (project.status === "blocked")
    lines.push(
      { kind: "warning", text: `Blocked  ${project.blocker?.reason ?? "No reason given."}` },
      { kind: "warning", text: `Needs    ${project.blocker?.needs ?? "Not stated."}` },
      { kind: "detail", text: `Resume   /teamwork resume ${project.name} [note]` });
  lines.push(BLANK, { kind: "section", text: "Milestones" });
  if (!milestones.length) lines.push({ kind: "pending", text: `  ${MARK.pending} no plan yet` });
  for (const milestone of milestones) {
    // An open milestone of a project that ended is not running any more.
    const status =
        milestone.status !== "running" || project.status === "running"
          ? milestone.status
          : project.status === "failed"
            ? "failed"
            : project.status === "blocked"
              ? "approval"
              : "aborted",
      summary = gateSummary(milestone, running);
    lines.push({ kind: status, text: `  ${MARK[status]} ${milestone.id} ${milestone.title}${summary ? ` · ${summary}` : ""}` });
    // Without the running workflow's own section, its id still links the milestone to it.
    if (running && !current.length && milestone.id === project.current) lines.push({ kind: "running", text: `    ${MARK.running} workflow ${running.id} · ${workflowKind(running)}` });
  }
  if (current.length) lines.push(BLANK, ...current);
  const folder = relative(project.cwd, dirname(project.requestPath)), shown = folder && !folder.startsWith("..") && !isAbsolute(folder) ? folder : dirname(project.requestPath);
  lines.push(BLANK, { kind: "section", text: "Files" }, { kind: "detail", text: `  ${shown}/{request,plan,progress}.md` });
  // Milestone titles and errors come from the model: no escape sequence of them may reach the terminal.
  return lines.map((line) => ({ ...line, text: replaceControlCharacters(line.text) }));
}
const BLANK: DetailLine = { kind: "detail", text: "" };

const LINE_KIND: Record<Project["status"], DetailLine["kind"]> = { draft: "pending", approved: "pending", running: "running", blocked: "approval", done: "done", failed: "failed", stopped: "aborted" };
/** An ended project in one line: `✗ name · M2/3 · failed · 3h05m ago · <its error's first line, cut short>`. */
export function projectLine(project: Readonly<Project>, now: number): DetailLine {
  const kind = LINE_KIND[project.status], error = project.error?.split("\n").find((line) => line.trim())?.trim();
  const text = [
    `${MARK[kind as keyof typeof MARK] ?? MARK.pending} ${project.name}`,
    projectProgress(project),
    `${formatElapsed(now - (project.endedAt ?? project.createdAt))} ago`,
    ...(error ? [error.length > 120 ? `${error.slice(0, 119)}…` : error] : [])
  ].join(" · ");
  return { kind, text: replaceControlCharacters(text) };
}
/** Whether status shows a project in full: one that is not over (draft, approved, running, blocked), or the newest one. */
export const shownInFull = (project: Readonly<Project>, newest: boolean) => newest || !ARCHIVABLE.includes(project.status);

/** A running project's checklist header: `◆ name M2/3 · milestone title · gates round 1`, or `· planning` before its plan. */
export function projectHead(project: Readonly<Project>, workflows: readonly ProjectWorkflow[]) {
  const milestone = project.milestones?.find((item) => item.id === project.current), running = currentWorkflow(project, workflows);
  const phase = running?.gate ? `${running.gate.success ? "success audit" : "gates"} round ${running.gate.round}` : running ? "delegate" : milestone ? "orchestrator" : "planning";
  return [`◆ ${project.name}${milestone ? ` ${milestonePosition(project)}` : ""}`, ...(milestone ? [milestone.title] : []), phase].join(" · ");
}
