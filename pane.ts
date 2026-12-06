import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { openApprovalPane, type PaneRow } from "@minhtri2710/pi-durable-shared/approval-pane";

export type PaneWorkflow = Omit<PaneRow, "label"> & { title: string };
export type PaneSource = {
  load(): Promise<PaneWorkflow[]>;
  /** Calls `listener` when workflows or their parked calls change; returns the unsubscribe. */
  subscribe(listener: () => void): () => void;
  /** The selected workflow's detail; it reads transcripts and git, so the pane asks for one workflow at a time. */
  detail(workflowId: string): Promise<string[]>;
  /** Absent without pi-guards: the pane then only shows parked calls. */
  decide?(taskId: number, allow: boolean): Promise<string>;
  cancel(workflowId: string): Promise<void>;
};

/** An overlay listing teamwork workflows: the shared approval pane, with workflows as its rows. */
export const openTeamworkPane = (ctx: ExtensionContext, source: PaneSource) => openApprovalPane<PaneWorkflow[], PaneRow>(ctx, {
  host: "teamwork",
  noun: "workflow",
  listRows: 5,
  nonInteractive: "The teamwork pane requires interactive mode; use /teamwork status.",
  emptyNotice: "No teamwork workflows.",
  load: () => source.load(),
  rows: (workflows) => workflows.map((workflow) => ({ ...workflow, label: `${workflow.parked.length ? "!" : workflow.active ? "●" : "○"} ${workflow.title}` })),
  subscribe: source.subscribe,
  ...(source.decide ? { decide: source.decide } : {}),
  detail: { name: "detail", intervalMs: 5_000, wanted: () => true, load: (id) => source.detail(id) },
  stop: { label: "cancel", confirm: (row) => `Cancel workflow ${row.id} and stop its workers? y/n`, acting: (row) => `Cancelling ${row.id}`, run: (id) => source.cancel(id) },
  title: (_view, rows, waiting) => `Teamwork · ${rows.filter((row) => row.active).length} active · ${rows.length} total${waiting ? ` · ${waiting} awaiting approval` : ""}`,
  rule: () => "",
  body: ({ current, detail, theme }) => !current ? [theme.fg("dim", "No teamwork workflows.")] : detail ?? [theme.fg("dim", "Loading...")],
});
