import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { type KeybindingsManager, matchesKey, replaceControlCharacters, SelectList, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";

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

/**
 * An overlay listing teamwork workflows. d denies the selected workflow's oldest parked call; a shows its whole command
 * and allows it on y, once the command's end has been on screen; x then y cancels the workflow.
 */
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
    // The parked call whose whole command is shown for a y/n, and whether its last line has been on screen.
    let approving: number | undefined, seenEnd = false;
    const selected = () => workflows.find((workflow) => workflow.id === selectedId);
    const listTheme = {
      selectedPrefix: (text: string) => theme.fg("accent", text),
      selectedText: (text: string) => theme.fg("accent", text),
      description: (text: string) => theme.fg("muted", text),
      scrollInfo: (text: string) => theme.fg("dim", text),
      noMatch: (text: string) => theme.fg("dim", text),
    };
    let list = new SelectList([], LIST_ROWS, listTheme);
    // SelectList takes its items once, so it is rebuilt when workflows change. A selection that left the list moves to
    // the first workflow, with its detail and scroll reset.
    const rebuild = () => {
      if (!selected()) { selectedId = workflows[0]?.id ?? ""; scroll = 0; }
      list = new SelectList(workflows.map((workflow) => ({ value: workflow.id, label: `${workflow.parked.length ? "!" : workflow.active ? "●" : "○"} ${workflow.title}` })), LIST_ROWS, listTheme);
      list.setSelectedIndex(workflows.findIndex((workflow) => workflow.id === selectedId));
      list.onSelectionChange = (item) => { selectedId = item.value; scroll = 0; loadDetail(); };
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
      }).catch((error) => {
        if (closed || id !== selectedId) return;
        body = [`Could not load the detail: ${error instanceof Error ? error.message : String(error)}`];
        bodyOf = id;
        tui.requestRender();
      }).finally(() => {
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
        if (approving !== undefined && selected()?.parked[0]?.taskId !== approving) { approving = undefined; scroll = 0; }
        loadDetail();
        tui.requestRender();
      }).catch((error) => {
        if (closed) return;
        note = `Reload failed: ${error instanceof Error ? error.message : String(error)}`;
        tui.requestRender();
      }).finally(() => {
        reloading = false;
        if (reloadAgain && !closed) { reloadAgain = false; reload(); }
      });
    };
    const unsubscribe = source.subscribe(reload);
    const timer = setInterval(() => {
      if (!closed && selected()?.active && approving === undefined) loadDetail();
    }, DETAIL_MS);
    rebuild();
    loadDetail();
    // The rows the command is shown in, as the last render had them: a page of a command is that many rows, no more.
    let viewport = 1;
    const act = (label: string, run: () => Promise<string | void>) => {
      note = `${label}...`;
      void run().then((result) => { note = result ? `${label}: ${result}` : label; }, (error) => { note = `${label} failed: ${error instanceof Error ? error.message : String(error)}`; }).finally(() => { reload(); tui.requestRender(); });
    };
    return {
      render(width: number): string[] {
        const current = selected();
        const waiting = workflows.reduce((count, workflow) => count + workflow.parked.length, 0);
        // A closed frame like /bg's, so the transcript behind the overlay never shows at its sides.
        const inner = Math.max(1, width - 4);
        const border = (text: string) => theme.fg("borderAccent", text);
        const row = (text: string) => `${border("│")} ${truncateToWidth(text, inner, "…", true)} ${border("│")}`;
        const rule = (label = "") => border(`├${label ? `─ ${label} ` : ""}${"─".repeat(Math.max(0, inner + 2 - (label ? visibleWidth(label) + 3 : 0)))}┤`);
        const title = truncateToWidth(`Teamwork · ${workflows.filter((workflow) => workflow.active).length} active · ${workflows.length} total${waiting ? ` · ${waiting} awaiting approval` : ""}`, Math.max(1, inner - 1), "…");
        const top = [`${border("╭─ ")}${theme.fg("accent", title)}${border(` ${"─".repeat(Math.max(0, inner - visibleWidth(title) - 1))}╮`)}`];
        // An empty SelectList says "No matching commands", so an emptied list leaves it out.
        if (workflows.length) top.push(...list.render(inner).map(row));
        top.push(rule());
        // The command a and d answer is always on screen, on one line, so a long command cannot push the keys off the pane.
        const next = current?.parked[0];
        const asking = next !== undefined && next.taskId === approving;
        const bottom = [rule()];
        if (note) bottom.push(row(theme.fg("dim", replaceControlCharacters(note))));
        if (next && source.decide) bottom.push(row(theme.fg("warning", `teamwork:${next.taskId} waits: ${replaceControlCharacters(next.command.replace(/\s+/g, " "))}`)));
        // Wrapped, not cut: a narrow pane must still show every key it accepts.
        const hint = asking ? theme.fg("warning", `Allow teamwork:${next.taskId}? The whole command is above: ${keys(keybindings, "tui.select.pageDown")} to its end, then y allows · any other key goes back`) : confirming && confirming === current?.id
          ? theme.fg("warning", `Cancel workflow ${confirming} and stop its workers? y/n`)
          : theme.fg("dim", [`${keys(keybindings, "tui.select.up")}/${keys(keybindings, "tui.select.down")} workflow`, `${keys(keybindings, "tui.select.pageUp")}/${keys(keybindings, "tui.select.pageDown")} scroll`, next && source.decide ? "a/d allow/deny" : "", current?.active ? "x cancel" : "", `${keys(keybindings, "tui.select.cancel")} close`].filter(Boolean).join(" · "));
        bottom.push(...wrapTextWithAnsi(hint, inner).map(row));
        bottom.push(border(`╰${"─".repeat(inner + 2)}╯`));
        // Overlays render their component directly, outside the layout pass that clips a ScrollView, so the detail is
        // windowed here, in the rows the pane's maxHeight leaves after the list and the keys.
        const height = Math.max(12, Math.floor(tui.terminal.rows * 0.9));
        // Wrapped, never cut: what y allows is every line of the command.
        const shown = asking ? next.command.split("\n").flatMap((line) => wrapTextWithAnsi(replaceControlCharacters(line), inner))
          : !current ? [theme.fg("dim", "No teamwork workflows.")] : current.id === bodyOf ? body : [theme.fg("dim", "Loading...")];
        const room = Math.max(1, Math.min(shown.length, height - top.length - bottom.length));
        viewport = room;
        scroll = Math.max(0, Math.min(scroll, shown.length - room));
        if (asking) seenEnd ||= scroll + room >= shown.length;
        const middle = Array.from({ length: room }, (_, index) => row(shown[scroll + index] ?? ""));
        return [...top, ...middle, ...bottom];
      },
      handleInput(data: string): void {
        const current = selected();
        const page = Math.max(1, approving !== undefined ? viewport : Math.floor(tui.terminal.rows / 2));
        if (approving !== undefined) {
          const taskId = approving, live = current?.parked[0]?.taskId === taskId && !!source.decide, yes = matchesKey(data, "y") && live;
          if (keybindings.matches(data, "tui.select.pageUp")) scroll = Math.max(0, scroll - page);
          else if (keybindings.matches(data, "tui.select.pageDown")) scroll += page;
          else if (yes && !seenEnd) note = "Read the command to its end before allowing it.";
          else {
            approving = undefined; scroll = 0;
            if (yes) act(`Allowed teamwork:${taskId}`, () => source.decide!(taskId, true));
          }
          tui.requestRender();
          return;
        }
        if (confirming) {
          const id = confirming;
          confirming = undefined;
          if (matchesKey(data, "y") && id === current?.id && current.active) act(`Cancelling ${id}`, () => source.cancel(id));
          tui.requestRender();
          return;
        }
        if (keybindings.matches(data, "tui.select.cancel")) { done(); return; }
        if (keybindings.matches(data, "tui.select.up") || keybindings.matches(data, "tui.select.down")) list.handleInput(data);
        else if (keybindings.matches(data, "tui.select.pageUp")) scroll = Math.max(0, scroll - page);
        else if (keybindings.matches(data, "tui.select.pageDown")) scroll += page;
        else if ((matchesKey(data, "a") || matchesKey(data, "d")) && current?.parked.length && source.decide) {
          const taskId = current.parked[0]!.taskId;
          if (matchesKey(data, "a")) { approving = taskId; seenEnd = false; scroll = 0; }
          else act(`Denied teamwork:${taskId}`, () => source.decide!(taskId, false));
        } else if (matchesKey(data, "x") && current?.active) confirming = current.id;
        else return;
        tui.requestRender();
      },
      invalidate() { list.invalidate(); },
      dispose() { closed = true; clearInterval(timer); unsubscribe(); },
    };
  }, { overlay: true, overlayOptions: { anchor: "top-right", width: "60%", minWidth: 60, maxHeight: "90%", margin: 1 } });
}
