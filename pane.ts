import { DynamicBorder, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Container, type KeybindingsManager, matchesKey, SelectList, Text, truncateToWidth } from "@earendil-works/pi-tui";

export type PaneWorkflow = { id: string; title: string; active: boolean; parked: readonly { taskId: number; command: string }[] };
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
// Worker transcripts change without a workflow commit, so the detail also refreshes on this timer.
const DETAIL_MS = 5_000;
const LIST_ROWS = 5;

/** The user's configured keys for `id`, as a hint, from the keybindings Pi injects into the pane. */
const keys = (keybindings: KeybindingsManager, id: Parameters<KeybindingsManager["getKeys"]>[0]) => keybindings.getKeys(id).join("/");

/** An overlay listing teamwork workflows; a/d answer the selected workflow's oldest parked call, x then y cancels it. */
export async function openTeamworkPane(ctx: ExtensionContext, source: PaneSource) {
  if (ctx.mode !== "tui") {
    ctx.ui.notify("The teamwork pane requires interactive mode; use /teamwork status.", "error");
    return;
  }
  let workflows = await source.load();
  if (!workflows.length) {
    ctx.ui.notify("No teamwork workflows.", "info");
    return;
  }
  await ctx.ui.custom<void>((tui, theme, keybindings, done) => {
    let selectedId = workflows[0]!.id, scroll = 0, note = "", closed = false;
    let body: string[] = [], bodyOf: string | undefined, loading = false, again = false, confirming: string | undefined;
    const selected = () => workflows.find((workflow) => workflow.id === selectedId);
    const listTheme = {
      selectedPrefix: (text: string) => theme.fg("accent", text),
      selectedText: (text: string) => theme.fg("accent", text),
      description: (text: string) => theme.fg("muted", text),
      scrollInfo: (text: string) => theme.fg("dim", text),
      noMatch: (text: string) => theme.fg("dim", text),
    };
    // Built once; render() only updates their text, so their render caches hold between frames.
    const title = new Text("", 1, 0), status = new Text("", 1, 0), waits = new Text("", 1, 0), hint = new Text("", 1, 0);
    const header = new Container(), footer = new Container();
    let list = new SelectList([], LIST_ROWS, listTheme);
    const layout = () => {
      header.clear();
      // An empty SelectList says "No matching commands", so an emptied list leaves it out.
      for (const child of [new DynamicBorder((text) => theme.fg("borderAccent", text)), title, ...(workflows.length ? [list] : []), new DynamicBorder((text) => theme.fg("borderAccent", text))]) header.addChild(child);
    };
    for (const child of [new DynamicBorder((text) => theme.fg("borderAccent", text)), status, waits, hint, new DynamicBorder((text) => theme.fg("borderAccent", text))]) footer.addChild(child);
    // SelectList takes its items once, so it is rebuilt when workflows change. A selection that left the list moves to
    // the first workflow, with its detail and scroll reset.
    const rebuild = () => {
      if (!selected()) { selectedId = workflows[0]?.id ?? ""; scroll = 0; }
      list = new SelectList(workflows.map((workflow) => ({ value: workflow.id, label: `${workflow.parked.length ? "!" : workflow.active ? "●" : "○"} ${workflow.title}` })), LIST_ROWS, listTheme);
      list.setSelectedIndex(workflows.findIndex((workflow) => workflow.id === selectedId));
      list.onSelectionChange = (item) => { selectedId = item.value; scroll = 0; loadDetail(); };
      layout();
    };
    // One load at a time; one asked for meanwhile runs after it. A result is kept only for the workflow still selected.
    const loadDetail = () => {
      if (!selected()) return;
      if (loading) { again = true; return; }
      const id = selectedId;
      loading = true;
      void source.detail(id).then((lines) => {
        if (closed || id !== selectedId) return;
        body = lines.flatMap((line) => line.split("\n"));
        bodyOf = id;
        tui.requestRender();
      }).catch(() => {}).finally(() => {
        loading = false;
        const rerun = again || id !== selectedId;
        again = false;
        if (!closed && rerun) loadDetail();
      });
    };
    // One load at a time, like the detail: a slow older load cannot land after a newer one.
    let reloading = false, reloadAgain = false;
    const reload = () => {
      if (reloading) { reloadAgain = true; return; }
      reloading = true;
      void source.load().then((next) => {
        if (closed) return;
        // An emptied list shows so, instead of keeping workflows that are gone.
        workflows = next;
        rebuild();
        if (confirming && !selected()?.active) confirming = undefined;
        loadDetail();
        tui.requestRender();
      }).catch(() => {}).finally(() => {
        reloading = false;
        if (reloadAgain && !closed) { reloadAgain = false; reload(); }
      });
    };
    const unsubscribe = source.subscribe(reload);
    const timer = setInterval(loadDetail, DETAIL_MS);
    rebuild();
    loadDetail();
    const act = (label: string, run: () => Promise<string | void>) => {
      note = `${label}...`;
      void run().then((result) => { note = result ? `${label}: ${result}` : label; }, (error) => { note = `${label} failed: ${error instanceof Error ? error.message : String(error)}`; }).finally(() => { reload(); tui.requestRender(); });
    };
    return {
      render(width: number): string[] {
        const current = selected();
        const waiting = workflows.reduce((count, workflow) => count + workflow.parked.length, 0);
        title.setText(theme.fg("accent", `Teamwork · ${workflows.filter((workflow) => workflow.active).length} active · ${workflows.length} total${waiting ? ` · ${waiting} awaiting approval` : ""}`));
        status.setText(note ? theme.fg("dim", note) : "");
        // The command a and d answer is always on screen, on one line, so a long command cannot push the keys off the pane.
        const next = current?.parked[0];
        waits.setText(next && source.decide ? theme.fg("warning", truncateToWidth(`teamwork:${next.taskId} waits: ${next.command.replace(/\s+/g, " ")}`, Math.max(10, width - 2), "…")) : "");
        hint.setText(confirming && confirming === current?.id
          ? theme.fg("warning", `Cancel workflow ${confirming} and stop its workers? y/n`)
          : theme.fg("dim", [`${keys(keybindings, "tui.select.up")}/${keys(keybindings, "tui.select.down")} workflow`, `${keys(keybindings, "tui.select.pageUp")}/${keys(keybindings, "tui.select.pageDown")} scroll`, next && source.decide ? "a/d allow/deny it" : "", current?.active ? "x cancel" : "", `${keys(keybindings, "tui.select.cancel")} close`].filter(Boolean).join(" · ")));
        const top = header.render(width), bottom = footer.render(width);
        // Overlays render their component directly, outside the layout pass that clips a ScrollView, so the detail is
        // windowed here, in the rows the pane's maxHeight leaves after the list and the keys.
        const height = Math.max(12, Math.floor(tui.terminal.rows * 0.9));
        const shown = !current ? [theme.fg("dim", "No teamwork workflows.")] : current.id === bodyOf ? body : [theme.fg("dim", "Loading...")];
        const room = Math.max(1, Math.min(shown.length, height - top.length - bottom.length));
        scroll = Math.max(0, Math.min(scroll, shown.length - room));
        const middle = Array.from({ length: room }, (_, index) => truncateToWidth(` ${shown[scroll + index] ?? ""}`, width, "…"));
        return [...top, ...middle, ...bottom];
      },
      handleInput(data: string): void {
        const current = selected();
        if (confirming) {
          const id = confirming;
          confirming = undefined;
          if (matchesKey(data, "y") && id === current?.id && current.active) act(`Cancelling ${id}`, () => source.cancel(id));
          tui.requestRender();
          return;
        }
        const page = Math.max(1, Math.floor(tui.terminal.rows / 2));
        if (keybindings.matches(data, "tui.select.cancel")) { done(); return; }
        if (keybindings.matches(data, "tui.select.up") || keybindings.matches(data, "tui.select.down")) list.handleInput(data);
        else if (keybindings.matches(data, "tui.select.pageUp")) scroll = Math.max(0, scroll - page);
        else if (keybindings.matches(data, "tui.select.pageDown")) scroll += page;
        else if ((matchesKey(data, "a") || matchesKey(data, "d")) && current?.parked.length && source.decide) {
          const allow = matchesKey(data, "a"), taskId = current.parked[0]!.taskId;
          act(`${allow ? "Allowed" : "Denied"} teamwork:${taskId}`, () => source.decide!(taskId, allow));
        } else if (matchesKey(data, "x") && current?.active) confirming = current.id;
        else return;
        tui.requestRender();
      },
      invalidate() { header.invalidate(); footer.invalidate(); },
      dispose() { closed = true; clearInterval(timer); unsubscribe(); },
    };
  }, { overlay: true, overlayOptions: { anchor: "top-right", width: "60%", minWidth: 60, maxHeight: "90%", margin: 1 } });
}
