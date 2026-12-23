import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { replaceControlCharacters, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { openApprovalPane, type PaneRow } from "@minhtri2710/pi-durable-shared/approval-pane";

/** The parts of a workflow's detail that take their own colour: the pane paints a line by its kind, the model reads it plain. */
export type DetailKind = "header" | "error" | "running" | "done" | "failed" | "aborted" | "pending" | "approval" | "detail" | "warning" | "section";
/** One line of a workflow's detail; `dim` is a trailing part (a job id) the pane shows dim. */
export type DetailLine = { kind: DetailKind; text: string; dim?: string };
/** The detail as the model reads it: the lines, one per row, without colour. */
export const plainDetail = (lines: readonly DetailLine[]) => lines.map((line) => line.text + (line.dim ? `  ${line.dim}` : "")).join("\n");

/** The id prefix of a project's row: `project:<name>`. Its stop stops the project, not one workflow. */
export const PROJECT_ROW = "project:";
export type PaneWorkflow = Omit<PaneRow, "label"> & {
  title: string;
  /** The row's status mark; a parked call shows `!` instead. */
  mark: string;
  /** Shown dim on the rule above the detail. */
  cwd: string;
  /** Set on a workflow listed under its project's row: the project's name. */
  project?: string
};
export type PaneSource = {
  load(): Promise<PaneWorkflow[]>;
  /** Calls `listener` when workflows or their parked calls change; returns the unsubscribe. */
  subscribe(listener: () => void): () => void;
  /** The selected workflow's detail; it reads transcripts and git, so the pane asks for one workflow at a time. */
  detail(workflowId: string): Promise<DetailLine[]>;
  /** Absent without pi-guards: the pane then only shows parked calls. */
  decide?(taskId: number, allow: boolean): Promise<string>;
  /** Cancels a workflow, or stops the project of a `project:<name>` row. */
  cancel(id: string): Promise<void>;
};

const COLORS: Record<DetailKind, string> = {
  header: "accent",
  error: "error",
  running: "accent",
  done: "success",
  failed: "error",
  aborted: "muted",
  pending: "muted",
  approval: "warning",
  detail: "dim",
  warning: "warning",
  section: "muted"
};
const RULE_CWD = 40;

/** A detail line wrapped to `width`: continuation rows keep the line's indent, and its dim part follows on the last row when it fits. */
function wrapLine(line: DetailLine, width: number, paint: (color: string, text: string) => string): string[] {
  const indent = Math.min(/^ */.exec(line.text)![0].length, width - 1), pad = " ".repeat(indent);
  const wrap = (text: string) => wrapTextWithAnsi(text, Math.max(1, width - indent)).map((part) => pad + part.trimStart());
  const rows = wrap(line.text.slice(indent));
  const painted = rows.map((row) => paint(COLORS[line.kind], row));
  if (!line.dim) return painted;
  if (visibleWidth(rows.at(-1)! + "  " + line.dim) <= width) painted[painted.length - 1] += paint("dim", "  " + line.dim);
  else painted.push(...wrap(line.dim).map((row) => paint("dim", row)));
  return painted;
}
/**
 * The title counts each thing once: a running project's own workflows are not counted beside it, nor a parked call shown
 * on two rows. It names no row totals, which the list shows, so it fits the pane's narrowest width uncut.
 */
export function paneTitle(rows: readonly PaneWorkflow[]) {
  const running = new Set(rows.filter((row) => row.active && row.id.startsWith(PROJECT_ROW)).map((row) => row.id.slice(PROJECT_ROW.length)));
  const active = rows.filter((row) => row.active && !(row.project && running.has(row.project))).length;
  const waiting = new Set(rows.flatMap((row) => row.parked.map((call) => call.taskId))).size;
  return ["Teamwork", active + " running", ...(waiting ? [waiting + " waiting"] : [])].join(" · ");
}
/** How often an active workflow's detail is read again for what no commit records. */
const DETAIL_REFRESH_MS = 5_000;

/**
 * An overlay listing teamwork projects and workflows: the shared approval pane, with both as its rows. The shared pane has
 * one stop label for every row, so it stays `cancel`; the confirm and acting texts say what x does to the selected row.
 */
export const openTeamworkPane = (ctx: ExtensionContext, source: PaneSource) => {
  // The shared pane keeps a detail as text; the lines with their kinds are kept here, for the body to paint.
  const detailOf = new Map<string, DetailLine[]>();
  let latest: PaneWorkflow[] = [], refresh: (() => void) | undefined;
  return openApprovalPane<PaneWorkflow[], PaneRow & PaneWorkflow>(ctx, {
    host: "teamwork",
    noun: "workflow",
    listRows: 5,
    nonInteractive: "The teamwork pane requires interactive mode; use /teamwork status.",
    emptyNotice: "No teamwork workflows.",
    load: async () => (latest = await source.load()),
    rows: (workflows) => workflows.map((workflow) => ({ ...workflow, label: `${workflow.project ? "  ↳ " : ""}${workflow.parked.length ? "!" : workflow.mark} ${workflow.title}` })),
    // A workflow or parked-call change also reads the open detail again, as it is built from them.
    subscribe: (listener) => {
      const unsubscribe = source.subscribe(() => { listener(); refresh?.(); });
      return () => { refresh = undefined; unsubscribe(); };
    },
    ...(source.decide ? { decide: source.decide } : {}),
    detail: {
      name: "detail",
      watch: (id, show) => {
        // One read at a time; one asked for meanwhile runs after it.
        let stopped = false, loading = false, again = false;
        const load = () => {
          if (stopped) return;
          if (loading) { again = true; return; }
          loading = true;
          void source.detail(id).then((lines) => { if (stopped) return; detailOf.set(id, lines); show({ lines: lines.map((line) => line.text) }); }, (error) => { if (!stopped) show({ error }); })
            .finally(() => { loading = false; if (again) { again = false; load(); } });
        };
        // An active workflow's detail also shows what no commit records, its elapsed times and a worktree's git status,
        // so it is read again on this timer while it is open.
        const timer = setInterval(() => { if (latest.find((workflow) => workflow.id === id)?.active) load(); }, DETAIL_REFRESH_MS);
        timer.unref?.();
        refresh = load;
        load();
        return () => { stopped = true; clearInterval(timer); if (refresh === load) refresh = undefined; };
      },
    },
    stop: {
      label: "cancel",
      confirm: (row) => row.id.startsWith(PROJECT_ROW) ? `Stop project ${row.id.slice(PROJECT_ROW.length)} and its workers? y/n` : `Cancel workflow ${row.id} and stop its workers? y/n`,
      acting: (row) => row.id.startsWith(PROJECT_ROW) ? `Stopping project ${row.id.slice(PROJECT_ROW.length)}` : `Cancelling ${row.id}`,
      run: (id) => source.cancel(id),
    },
    title: (_view, rows) => paneTitle(rows),
    rule: (current) => { const cwd = replaceControlCharacters(current?.cwd ?? ""); return cwd.length > RULE_CWD ? `…${cwd.slice(-(RULE_CWD - 1))}` : cwd; },
    body: ({ current, detail, width, theme }) => {
      if (!current) return [theme.fg("dim", "No teamwork workflows.")];
      const lines = detailOf.get(current.id);
      if (!detail || !lines) return [theme.fg("dim", "Loading...")];
      // Wrapped, not cut: a blocker's reason or an error is read to its end.
      return lines.flatMap((line) => wrapLine(line, width, (color, text) => theme.fg(color, text)));
    },
  });
};
