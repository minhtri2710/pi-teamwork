import assert from "node:assert/strict";
import test from "node:test";
import { initTheme } from "@earendil-works/pi-coding-agent";
import { KeybindingsManager, TUI_KEYBINDINGS, visibleWidth } from "@earendil-works/pi-tui";
import { openTeamworkPane, type PaneWorkflow } from "./pane.ts";

const DOWN = "\u001b[B", PAGE_DOWN = "\u001b[6~", ESC = "\u001b";
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

test("the pane lists workflows, follows pushed changes, answers the selected one's parked call, and cancels on y", async () => {
  initTheme();
  let workflows: PaneWorkflow[] = [
    { id: "w1", title: "w1 parallel 0/1 · worker", mark: "●", cwd: "/work/repo", active: true, parked: [{ taskId: 7, command: "git push" }, { taskId: 9, command: "git rebase main" }] },
    { id: "w2", title: "w2 single 1/1 · explorer", mark: "✓", cwd: "/work/other", active: false, parked: [] },
  ];
  const decided: unknown[] = [], cancelled: string[] = [], notices: string[] = [], details: string[] = [];
  let changed: (() => void) | undefined, unsubscribed = false;
  const source = {
    load: async () => workflows,
    subscribe: (listener: () => void) => { changed = listener; return () => { unsubscribed = true; }; },
    detail: async (id: string) => { details.push(id); return Array.from({ length: 60 }, (_, index) => ({ kind: "detail" as const, text: `${id} line ${index + 1}` })); },
    decide: async (taskId: number, allow: boolean) => { decided.push([taskId, allow]); return "delivered"; },
    cancel: async (id: string) => { cancelled.push(id); },
  };
  const ui = {
    notify: (message: string) => notices.push(message),
    custom: async (factory: Function) => {
      const tui = { terminal: { rows: 40 }, requestRender: () => {} };
      const theme = { fg: (_color: string, text: string) => text, bg: (_color: string, text: string) => text };
      const pane = factory(tui, theme, new KeybindingsManager(TUI_KEYBINDINGS), () => { closed = true; });
      let closed = false;
      await tick();
      const screen = pane.render(100).join("\n");
      assert.match(screen, /Teamwork · 1 running · 2 waiting ─/);
      assert.match(screen, /teamwork:7 waits: git push/);
      assert.match(screen, /a\/d allow\/deny/);
      // A closed frame: every row starts and ends on a border.
      for (const line of pane.render(100)) assert.match(line, /^[╭│├╰].*[╮│┤╯]$/);
      // At the overlay's minimum width the key hint wraps instead of losing its last keys.
      assert.match(pane.render(60).join("\n"), /escape\/ctrl\+c close/);
      assert.match(screen, /w1 line 1\b/);
      // Hints come from the keybindings, not fixed strings.
      assert.match(screen, /up\/down workflow · pageUp\/pageDown scroll .* escape\/ctrl\+c close/);
      pane.handleInput(PAGE_DOWN);
      assert.match(pane.render(100).join("\n"), /w1 line 21\b/);
      pane.handleInput("d");
      // a only asks: the whole command is shown, and any key but y goes back without allowing.
      pane.handleInput("a");
      assert.match(pane.render(100).join("\n"), /Allow teamwork:7\?/);
      pane.handleInput("n");
      assert.deepEqual(decided, [[7, false]]);
      pane.handleInput("a");
      pane.render(100);
      pane.handleInput("y");
      pane.handleInput("x");
      assert.match(pane.render(100).join("\n"), /Cancel workflow w1 and stop its workers\? y\/n/);
      pane.handleInput("n");
      pane.handleInput("x");
      pane.handleInput("y");
      // A pushed change redraws the list without a poll.
      workflows = [{ ...workflows[0]!, parked: [] }, workflows[1]!];
      changed!();
      await tick();
      assert.doesNotMatch(pane.render(100).join("\n"), /waits:/);
      pane.handleInput(DOWN);
      await tick();
      pane.handleInput("a");
      pane.handleInput("x");
      await tick();
      pane.handleInput(ESC);
      assert.ok(closed);
      pane.dispose();
    },
  };
  await openTeamworkPane({ mode: "tui", ui } as any, source);
  assert.deepEqual([...new Set(details)], ["w1", "w2"]);
  // The finished workflow has no parked call and cannot be cancelled, so its a and x do nothing.
  assert.deepEqual(decided, [[7, false], [7, true]]);
  assert.deepEqual(cancelled, ["w1"]);
  assert.ok(unsubscribed);
  await openTeamworkPane({ mode: "rpc", ui } as any, source);
  assert.match(notices.at(-1)!, /requires interactive mode/);
});

test("the pane paints a workflow's detail by kind, and its rule names the directory", async () => {
  initTheme();
  const source = {
    load: async () => [{ id: "w1", title: "w1 parallel 1/2 · explorer ×2 · 1m05s", mark: "●", cwd: "/work/repo", active: true, parked: [] }],
    subscribe: () => () => {},
    detail: async () => [
      { kind: "header" as const, text: "Workflow w1 · parallel · running" },
      { kind: "error" as const, text: "boom" },
      { kind: "running" as const, text: "● explorer #1  running  1m05s", dim: "job abc" },
      { kind: "detail" as const, text: "   last call: bash git status" },
      { kind: "warning" as const, text: "   [gate warning: x]" },
    ],
    cancel: async () => {},
  };
  const ui = {
    notify: () => {},
    custom: async (factory: Function) => {
      const theme = { fg: (color: string, text: string) => `<${color}>${text}</${color}>`, bg: (_color: string, text: string) => text };
      const pane = factory({ terminal: { rows: 40 }, requestRender: () => {} }, theme, new KeybindingsManager(TUI_KEYBINDINGS), () => {});
      try {
        await tick();
        const screen = pane.render(100).join("\n");
        assert.match(screen, /<accent>Workflow w1 · parallel · running<\/accent>/);
        assert.match(screen, /<error>boom<\/error>/);
        assert.match(screen, /<accent>● explorer #1  running  1m05s<\/accent><dim>  job abc<\/dim>/);
        assert.match(screen, /<dim>   last call: bash git status<\/dim>/);
        assert.match(screen, /<warning>   \[gate warning: x\]<\/warning>/);
        assert.match(screen, /├─+┤|├.*\/work\/repo/);
        assert.match(screen, /● w1 parallel 1\/2 · explorer ×2 · 1m05s/);
      } finally { pane.dispose(); }
    },
  };
  await openTeamworkPane({ mode: "tui", ui } as any, source);
});

test("a parked command longer than the pane is allowed only after its end has been on screen", async () => {
  initTheme();
  const command = [...Array.from({ length: 200 }, (_, index) => `echo step ${index + 1}`), "git push --force"].join("\n");
  const decided: unknown[] = [];
  const source = { load: async () => [{ id: "w1", title: "w1", mark: "●", cwd: "/", active: true, parked: [{ taskId: 7, command }] }], subscribe: () => () => {}, detail: async () => [{ kind: "detail" as const, text: "detail" }], decide: async (taskId: number, allow: boolean) => { decided.push([taskId, allow]); return "delivered"; }, cancel: async () => {} };
  const ui = {
    notify: () => {},
    custom: async (factory: Function) => {
      const pane = factory({ terminal: { rows: 40 }, requestRender: () => {} }, { fg: (_color: string, text: string) => text, bg: (_color: string, text: string) => text }, new KeybindingsManager(TUI_KEYBINDINGS), () => {});
      try {
        await tick();
        pane.handleInput("a");
        assert.doesNotMatch(pane.render(100).join("\n"), /git push --force/);
        pane.handleInput("y");
        assert.deepEqual(decided, []);
        assert.match(pane.render(100).join("\n"), /Read the command to its end/);
        let screen = "";
        for (let pages = 0; pages < 20 && !/git push --force/.test(screen); pages++) { pane.handleInput(PAGE_DOWN); screen = pane.render(100).join("\n"); }
        assert.match(screen, /git push --force/);
        pane.handleInput("y");
        assert.deepEqual(decided, [[7, true]]);
      } finally { pane.dispose(); }
    },
  };
  await openTeamworkPane({ mode: "tui", ui } as any, source);
});

test("the pane shows the empty state once every workflow is gone, instead of the last list", async () => {
  initTheme();
  let workflows: PaneWorkflow[] = [{ id: "w1", title: "w1 single 0/1 · explorer", mark: "●", cwd: "/", active: true, parked: [] }];
  let changed: (() => void) | undefined;
  const source = { load: async () => workflows, subscribe: (listener: () => void) => { changed = listener; return () => {}; }, detail: async (id: string) => [{ kind: "detail" as const, text: `${id} detail` }], cancel: async () => {} };
  const ui = {
    notify: () => {},
    custom: async (factory: Function) => {
      const pane = factory({ terminal: { rows: 40 }, requestRender: () => {} }, { fg: (_color: string, text: string) => text, bg: (_color: string, text: string) => text }, new KeybindingsManager(TUI_KEYBINDINGS), () => {});
      try {
      await tick();
      assert.match(pane.render(100).join("\n"), /w1 detail/);
      workflows = [];
      changed!();
      await tick();
      const screen = pane.render(100).join("\n");
      assert.match(screen, /Teamwork · 0 running ─/);
      assert.match(screen, /No teamwork workflows\./);
      assert.doesNotMatch(screen, /w1/);
      assert.doesNotMatch(screen, /x cancel/);
      pane.handleInput("x");
      assert.doesNotMatch(pane.render(100).join("\n"), /Cancel workflow/);
      } finally { pane.dispose(); }
    },
  };
  await openTeamworkPane({ mode: "tui", ui } as any, source);
});

test("a note's control characters never reach the screen", async () => {
  initTheme();
  const source = { load: async () => [{ id: "w1", title: "w1", mark: "●", cwd: "/", active: true, parked: [{ taskId: 7, command: "ls" }] }], subscribe: () => () => {}, detail: async () => [{ kind: "detail" as const, text: "detail" }], decide: async () => "bad\u001b[31mred", cancel: async () => {} };
  const ui = {
    notify: () => {},
    custom: async (factory: Function) => {
      const pane = factory({ terminal: { rows: 40 }, requestRender: () => {} }, { fg: (_color: string, text: string) => text, bg: (_color: string, text: string) => text }, new KeybindingsManager(TUI_KEYBINDINGS), () => {});
      try {
        await tick();
        pane.handleInput("a");
        pane.render(100);
        pane.handleInput("y");
        await tick();
        const screen = pane.render(100).join("\n");
        assert.match(screen, /bad.*red/);
        assert.doesNotMatch(screen, /\u001b/);
      } finally { pane.dispose(); }
    },
  };
  await openTeamworkPane({ mode: "tui", ui } as any, source);
});

test("PageDown over a parked command moves by the rows the pane shows, so no line is skipped", async () => {
  initTheme();
  const command = Array.from({ length: 80 }, (_, index) => `echo step ${index + 1}`).join("\n");
  const source = { load: async () => [{ id: "w1", title: "w1", mark: "●", cwd: "/", active: true, parked: [{ taskId: 7, command }] }], subscribe: () => () => {}, detail: async () => [{ kind: "detail" as const, text: "detail" }], decide: async () => "ok", cancel: async () => {} };
  const ui = {
    notify: () => {},
    custom: async (factory: Function) => {
      const pane = factory({ terminal: { rows: 12 }, requestRender: () => {} }, { fg: (_color: string, text: string) => text, bg: (_color: string, text: string) => text }, new KeybindingsManager(TUI_KEYBINDINGS), () => {});
      try {
        await tick();
        pane.handleInput("a");
        const steps = (screen: string[]) => screen.flatMap((line) => { const m = /^│ echo step (\d+)/.exec(line); return m ? [Number(m[1])] : []; });
        let last = Math.max(...steps(pane.render(100)));
        for (let pages = 0; pages < 4; pages++) {
          pane.handleInput(PAGE_DOWN);
          const shown = steps(pane.render(100));
          assert.ok(Math.min(...shown) <= last + 1, `page ${pages} skipped lines after ${last}: starts at ${Math.min(...shown)}`);
          last = Math.max(...shown);
        }
      } finally { pane.dispose(); }
    },
  };
  await openTeamworkPane({ mode: "tui", ui } as any, source);
});

test("a detail line wider than the pane wraps inside its frame instead of being cut", async () => {
  initTheme();
  const reason = "cargo fetch fails because the sandbox denies network access to crates.io and every mirror it knows";
  const source = {
    load: async () => [{ id: "project:sum-cli", title: "sum-cli  M2/2 · blocked", mark: "!", cwd: "/r", active: false, parked: [] }],
    subscribe: () => () => {},
    detail: async () => [
      { kind: "warning" as const, text: `Blocked  ${reason}` },
      { kind: "running" as const, text: "  ● M2 Errors · round 1/3 · critic REVISE, challenger FAIL, auditor FAIL", dim: "job abcdef" },
    ],
    cancel: async () => {},
  };
  const ui = {
    notify: () => {},
    custom: async (factory: Function) => {
      const pane = factory({ terminal: { rows: 40 }, requestRender: () => {} }, { fg: (_color: string, text: string) => text, bg: (_color: string, text: string) => text }, new KeybindingsManager(TUI_KEYBINDINGS), () => {});
      try {
        await tick();
        const screen: string[] = pane.render(60);
        for (const line of screen) { assert.equal(visibleWidth(line), 60); assert.match(line, /^[╭│├╰].*[╮│┤╯]$/); }
        const body = screen.map((line) => line.slice(2, -2).trimEnd());
        const start = body.findIndex((line) => line.startsWith("Blocked  "));
        // Every word of the reason is on screen, in order, over more than one row; none is cut with an ellipsis.
        const rows = body.slice(start, body.findIndex((line, index) => index > start && line.startsWith("  ●")));
        assert.ok(rows.length > 1);
        assert.equal(rows.join(" ").replace(/\s+/g, " "), `Blocked ${reason}`);
        assert.doesNotMatch(screen.join("\n"), /…/);
        // A wrapped row keeps its indent, and the dim job id still shows.
        const milestone = body.slice(body.findIndex((line) => line.startsWith("  ● M2")));
        assert.match(milestone[1]!, /^ {2}\S/);
        assert.match(milestone.slice(0, 3).join(" "), /auditor FAIL +job abcdef/);
      } finally { pane.dispose(); }
    },
  };
  await openTeamworkPane({ mode: "tui", ui } as any, source);
});

test("a project's workflows are indented under it, and the title counts neither a running workflow nor a parked call twice", async () => {
  initTheme();
  const push = { taskId: 7, command: "git push" };
  const workflows: PaneWorkflow[] = [
    { id: "project:sum-cli", title: "sum-cli  M2/4 · running", mark: "●", cwd: "/r", active: true, parked: [push] },
    { id: "3e7f8967", project: "sum-cli", title: "3e7f8967  gates M2 r1 · 42s", mark: "●", cwd: "/r", active: true, parked: [push] },
    { id: "b3403cb7", project: "sum-cli", title: "b3403cb7  delegate · 3m10s", mark: "✓", cwd: "/r", active: false, parked: [] },
    { id: "w9", title: "w9 single 0/1 · worker · 5s", mark: "●", cwd: "/x", active: true, parked: [] },
  ];
  const decided: unknown[] = [];
  const source = { load: async () => workflows, subscribe: () => () => {}, detail: async (id: string) => [{ kind: "detail" as const, text: id }], decide: async (taskId: number, allow: boolean) => { decided.push([taskId, allow]); return "delivered"; }, cancel: async () => {} };
  const ui = {
    notify: () => {},
    custom: async (factory: Function) => {
      const pane = factory({ terminal: { rows: 40 }, requestRender: () => {} }, { fg: (_color: string, text: string) => text, bg: (_color: string, text: string) => text }, new KeybindingsManager(TUI_KEYBINDINGS), () => {});
      try {
        await tick();
        const screen: string[] = pane.render(60);
        assert.match(screen[0]!, /Teamwork · 2 running · 1 waiting ─/);
        assert.deepEqual(screen.slice(1, 5).map((line) => line.slice(2, -2).trimEnd()), [
          "→ ! sum-cli  M2/4 · running",
          "    ↳ ! 3e7f8967  gates M2 r1 · 42s",
          "    ↳ ✓ b3403cb7  delegate · 3m10s",
          "  ● w9 single 0/1 · worker · 5s",
        ]);
        // The running workflow's parked call is answered on its project's row.
        pane.handleInput("d");
        assert.deepEqual(decided, [[7, false]]);
      } finally { pane.dispose(); }
    },
  };
  await openTeamworkPane({ mode: "tui", ui } as any, source);
});

