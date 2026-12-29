import assert from "node:assert/strict";
import test from "node:test";
import { assistantText, callSummary, capOutput, chainContext, gateNotes, pickModel, worktreeTasks } from "./workflow-utils.ts";
import { reportOf } from "./workflow-launch.ts";
import { activeTaskSlots, cancelWorkflow, checklist, rolesSummary, taskNames, nextPendingTask, prunable, settleWorkflowTask, brief } from "./workflow-state.ts";

test("a workflow with a task still running is never prunable, whatever its status", () => {
  for (const status of ["failed", "cancelled", "done"] as const) assert.equal(prunable({ status, tasks: [{ status: "done" }, { status: "running" }] }), false, status);
  assert.equal(prunable({ status: "failed", tasks: [{ status: "done" }, { status: "aborted" }] }), true);
});

test("a workflow is prunable only when it is over, and an async one only once its result was reported", () => {
  for (const status of ["running", "cancelling"] as const) {
    assert.equal(prunable({ status }), false, status);
    assert.equal(prunable({ status, async: true, notified: true }), false, `${status} even when notified`);
  }
  for (const status of ["done", "failed", "cancelled"] as const) {
    assert.equal(prunable({ status }), true, `${status} in the foreground`);
    assert.equal(prunable({ status, async: true }), false, `${status} async, not yet notified`);
    assert.equal(prunable({ status, async: true, notified: false }), false);
    assert.equal(prunable({ status, async: true, notified: true }), true, `${status} async, notified`);
  }
});

test("assistant output extracts text from the durable answer entry", () => {
  assert.equal(assistantText({ model: [{ role: "assistant", content: [{ type: "text", text: "answer" }, { type: "thinking", thinking: "hidden" }] }] } as any), "answer");
  assert.equal(assistantText(undefined), "(no assistant output)");
  // An answer entry may carry several assistant messages; the user's own are not the answer.
  assert.equal(assistantText({ model: [{ role: "user", content: "q" }, { role: "assistant", content: [{ type: "text", text: "one" }] }, { role: "assistant", content: [{ type: "text", text: "two" }] }] } as any), "one\ntwo");
  assert.equal(assistantText({ model: [{ role: "assistant", content: [{ type: "thinking", thinking: "x" }] }] } as any), "(no assistant output)");
});

test("a chain step sees every earlier output by role, cut to the budget with the first and latest kept first", () => {
  assert.equal(chainContext([]), "");
  assert.equal(chainContext([{ role: "explorer", output: "found" }, { role: "worker" }, { role: "critic", output: "ok" }]), "### 1. explorer\nfound\n\n### 3. critic\nok");
  const big = (role: string, size: number) => ({ role, output: "x".repeat(size) });
  const cut = chainContext([big("a", 30), big("b", 30), big("c", 30)], 10, 25);
  // 25 characters in all: a and c (first and latest) take 10 and 10, b gets the 5 left.
  assert.match(cut, /### 1\. a\nx{10}\n\(truncated: 20 more characters\)/);
  assert.match(cut, /### 2\. b\nx{5}\n\(truncated: 25 more characters\)/);
  assert.match(cut, /### 3\. c\nx{10}\n\(truncated: 20 more characters\)/);
  assert.match(chainContext([big("a", 5), big("b", 5), big("c", 5)], 10, 10), /### 2\. b\n\(omitted: context budget\)/);
});

test("gate notes after an answer are joined", () => {
  assert.equal(gateNotes([{ kind: "model", data: undefined }]), undefined);
  assert.equal(gateNotes([{ kind: "teamwork.gate.note", data: { text: "tests still failing" } }, { kind: "teamwork.gate.note", data: { text: "review limit" } }, { kind: "teamwork.gate.note", data: {} }, { kind: "guards.note", data: { text: "pi-guards' own" } }]), "tests still failing; review limit");
});

test("durable queue resumes pending parallel work and chains in order", () => {
  const workflows: any[] = [
    { id: "chain", mode: "chain", status: "running", tasks: [{ status: "done" }, { status: "pending" }] },
    { id: "parallel", mode: "parallel", status: "running", tasks: [{ status: "running" }, { status: "pending" }] },
  ];
  assert.deepEqual(nextPendingTask(workflows), { workflowId: "chain", index: 1 });
  workflows[0].tasks[0].status = "running";
  assert.deepEqual(nextPendingTask(workflows), { workflowId: "parallel", index: 1 });
  workflows[0].tasks[0].status = "done";
  workflows[0].tasks[1].status = "pending";
  workflows[1].status = "done";
  assert.deepEqual(nextPendingTask(workflows), { workflowId: "chain", index: 1 });
});

test("failed workers stop pending tasks and concurrent slots stay bounded", () => {
  const workflow: any = { mode: "parallel", status: "running", tasks: [{ status: "running" }, { status: "pending" }, { status: "pending" }] };
  assert.equal(activeTaskSlots([workflow]), 3);
  assert.equal(settleWorkflowTask(workflow, 0, "failed", undefined, "provider error"), true);
  assert.equal(workflow.status, "failed");
  assert.deepEqual(workflow.tasks.map((task: any) => task.status), ["failed", "aborted", "aborted"]);
  assert.equal(nextPendingTask([{ ...workflow, id: "failed" }]), undefined);
  const cancelledSibling: any = { mode: "parallel", status: "failed", tasks: [{ status: "running" }] };
  assert.equal(activeTaskSlots([cancelledSibling]), 1);
  assert.equal(settleWorkflowTask(cancelledSibling, 0, "aborted"), false);
  assert.equal(cancelledSibling.tasks[0].status, "aborted");
  assert.equal(cancelledSibling.status, "failed");
  assert.equal(activeTaskSlots([cancelledSibling]), 0);
  // A sibling that fails on its own after the workflow failed is failed, as its job record says, not aborted.
  const failedSibling: any = { mode: "parallel", status: "failed", tasks: [{ status: "failed" }, { status: "running" }] };
  assert.equal(settleWorkflowTask(failedSibling, 1, "failed", undefined, "second error"), false);
  assert.deepEqual(failedSibling.tasks[1], { status: "failed", error: "second error" });
  assert.equal(failedSibling.status, "failed");
  const aborted: any = { mode: "single", status: "running", tasks: [{ status: "running" }] };
  assert.equal(settleWorkflowTask(aborted, 0, "aborted"), true);
  assert.equal(aborted.status, "failed");
});

test("chain consumes one active slot and cancellation is durable", () => {
  const chain: any = { mode: "chain", status: "running", tasks: Array.from({ length: 8 }, () => ({ status: "pending" })) };
  assert.equal(activeTaskSlots([chain]), 1);
  assert.equal(cancelWorkflow(chain), true);
  assert.equal(chain.status, "cancelled");
  assert.ok(chain.tasks.every((task: any) => task.status === "aborted"));
  assert.equal(cancelWorkflow(chain), false);
  const active: any = { mode: "parallel", status: "running", tasks: [{ status: "running" }, { status: "pending" }] };
  cancelWorkflow(active);
  assert.equal(active.status, "cancelling");
  assert.equal(activeTaskSlots([active]), 1);
  settleWorkflowTask(active, 0, "aborted");
  assert.equal(active.status, "cancelled");
  assert.equal(activeTaskSlots([active]), 0);
});

test("the checklist paints a header and a line per task, numbers repeated roles, and cuts a long list with a count", () => {
  const now = 1_000_000;
  const seen: string[] = [];
  const paint = (kind: string, text: string) => { seen.push(kind); return text; };
  const task = (role: string, status: string, extra: object = {}) => ({ role, task: `${role} work. More detail`, status, ...extra }) as any;
  const parallel = { id: "e9b28e33", mode: "parallel", status: "running", startedAt: now - 192_000, tasks: [
    task("ocr-reviewer", "running", { startedAt: now - 65_000 }),
    task("ocr-reviewer", "done", { startedAt: now - 160_000, endedAt: now }),
    task("ocr-reviewer", "failed", { startedAt: now - 12_000, endedAt: now, error: "403 permission_denied\nstack" }),
    task("worker", "running", { startedAt: now - 5_000 }),
    task("ocr-reviewer", "pending"),
  ] } as any;
  assert.deepEqual(checklist([parallel], { now, paint, approval: (id, index) => id === "e9b28e33" && index === 3 ? "git  push --force" : undefined, max: 20 }), [
    "● e9b28e33 · parallel · 1/5 done · 1 failed · 3m12s · 1 queued · 1 awaiting approval · /teamwork",
    "  ● ocr-reviewer #1  1m05s   ocr-reviewer work",
    "  ✓ ocr-reviewer #2  2m40s   ocr-reviewer work",
    "  ✗ ocr-reviewer #3  12s     403 permission_denied",
    "  ! worker           awaiting approval  git push --force",
    "  ○ ocr-reviewer #4  queued  ocr-reviewer work",
  ]);
  // Mark, name, time and detail start at the same columns whatever the role lengths.
  const mixed = { id: "w4", mode: "parallel", status: "running", tasks: [task("worker", "running", { startedAt: now - 12_000 }), task("ocr-reviewer", "running", { startedAt: now - 68_000 }), task("ocr-reviewer", "done", { startedAt: now - 70_000, endedAt: now })] } as any;
  const rows = checklist([mixed], { now }).slice(1);
  assert.deepEqual(rows, ["  ● worker           12s    worker work", "  ● ocr-reviewer #1  1m08s  ocr-reviewer work", "  ✓ ocr-reviewer #2  1m10s  ocr-reviewer work"]);
  const columns = (pattern: RegExp) => new Set(rows.map((row) => row.search(pattern)));
  assert.equal(columns(/\d+[hms]/).size, 1, "times start together");
  assert.equal(new Set(rows.map((row, index) => row.length - ["worker work", "ocr-reviewer work", "ocr-reviewer work"][index].length)).size, 1, "details start together");
  assert.deepEqual([...new Set(seen)], ["header", "approval", "running", "detail", "done", "failed", "pending"]);
  const done = { id: "w0", mode: "single", status: "done", tasks: [task("old", "done")] } as any;
  assert.deepEqual(checklist([done], { now }), []);
  // The first header alone names the pane; a task without a start has no time, and an old record has no workflow time.
  const second = { id: "w2", mode: "chain", status: "cancelling", tasks: [task("explorer", "running")] } as any;
  assert.deepEqual(checklist([second, second], { now }), ["● w2 · chain · 0/1 done · cancelling · /teamwork", "  ● explorer  explorer work", "● w2 · chain · 0/1 done · cancelling", "  ● explorer  explorer work"]);
  const long = { id: "w3", mode: "parallel", status: "running", tasks: Array.from({ length: 9 }, (_, i) => task(`r${i}`, "pending")) } as any;
  const lines = checklist([long], { now, paint });
  assert.equal(lines.length, 7);
  assert.equal(lines.at(-1), "  ⋮ 4 more");
  assert.equal(seen.at(-1), "more");
  assert.equal(brief("Repos: /Users/me/Work/pi-swarm and ~/x/pi-schedule.\n Fix ./src/a.ts"), "Repos: pi-swarm and pi-schedule. Fix a.ts");
  assert.equal(brief("Edit src/foo/bar.ts and (docs/x.md)"), "Edit bar.ts and (x.md)");
  assert.equal(brief("See https://example.com/a/b/c.html and the a/b/c.ts"), "See https://example.com/a/b/c.html and the c.ts");
});

test("the checklist puts a running project's header first with its workflows under it, then the workflows of no project", () => {
  const now = 1_000_000, task = (role: string) => ({ role, task: `${role} work`, status: "running", startedAt: now - 5_000 }) as any;
  const workflows = [
    { id: "plain", mode: "single", status: "running", tasks: [task("explorer")] },
    { id: "w7", project: "sum-cli", mode: "single", status: "running", startedAt: now - 5_000, tasks: [task("worker")] },
    { id: "w1", project: "sum-cli", mode: "single", status: "done", tasks: [{ ...task("worker"), status: "done" }] },
  ] as any;
  const projects = [{ name: "sum-cli", head: "◆ sum-cli M1/2 · Sum · delegate" }];
  assert.deepEqual(checklist(workflows, { now, projects }), ["◆ sum-cli M1/2 · Sum · delegate · /teamwork", "  ● w7 · single · 0/1 done · 5s", "    ● worker  5s  worker work", "● plain · single · 0/1 done", "  ● explorer  5s  explorer work"]);
  // A running project shows while none of its workflows runs, and the cut keeps its count line.
  assert.deepEqual(checklist([], { now, projects }), ["◆ sum-cli M1/2 · Sum · delegate · /teamwork"]);
  assert.deepEqual(checklist(workflows, { now, projects, max: 3 }), ["◆ sum-cli M1/2 · Sum · delegate · /teamwork", "  ● w7 · single · 0/1 done · 5s", "  ⋮ 3 more"]);
});

test("a tool call is summarised by its main argument, not as JSON", () => {
  assert.equal(callSummary("bash", { command: "git push\n--force", timeout: 5 }), "git push --force");
  assert.equal(callSummary("read", { path: "/a/b.ts", offset: 3 }), "/a/b.ts");
  assert.equal(callSummary("edit", { path: "/a/b.ts", edits: [] }), "/a/b.ts");
  assert.equal(callSummary("grep", { pattern: "needle", path: "src" }), "needle");
  assert.equal(callSummary("codemode", { code: "\n// look\n  const r = await tools.read({ path: 'x' });\nreturn r;" }), "const r = await tools.read({ path: 'x' });");
  assert.equal(callSummary("mcp__x__y", { a: 1 }), '{"a":1}');
  assert.equal(callSummary("bash", undefined), "");
});

test("a workflow's roles are grouped with counts, and a repeated role is numbered", () => {
  const tasks = ["explorer", "worker", "worker", "explorer", "worker"].map((role) => ({ role }));
  assert.equal(rolesSummary(tasks), "explorer ×2, worker ×3");
  assert.equal(rolesSummary(tasks.slice(0, 2)), "explorer, worker");
  assert.deepEqual(taskNames(tasks), ["explorer #1", "worker #1", "worker #2", "explorer #2", "worker #3"]);
  assert.deepEqual(taskNames(tasks.slice(0, 2)), ["explorer", "worker"]);
});

test("a task's model comes from the task, else its role, else the session", () => {
  assert.equal(pickModel("s", "r", "t"), "t");
  assert.equal(pickModel("s", "r"), "r");
  assert.equal(pickModel("s"), "s");
});

test("only parallel tasks that can edit or write get a worktree", () => {
  const read = { tools: ["read", "grep"] }, write = { tools: ["read", "edit", "write"] };
  assert.deepEqual(worktreeTasks("parallel", undefined, [read, write, write, read]), [1, 2]);
  assert.deepEqual(worktreeTasks("parallel", undefined, [read, write]), [], "one writer has nothing to overwrite");
  assert.deepEqual(worktreeTasks("parallel", true, [read, write]), [1]);
  assert.deepEqual(worktreeTasks("parallel", false, [write, write]), []);
  assert.deepEqual(worktreeTasks("chain", true, [write, write]), []);
  assert.deepEqual(worktreeTasks("single", true, [write]), []);
  // Writers that all own their paths share the directory; one without owns brings the worktrees back.
  const owner = (path: string) => ({ ...write, owns: [path] });
  assert.deepEqual(worktreeTasks("parallel", undefined, [owner("a"), owner("b"), read]), []);
  assert.deepEqual(worktreeTasks("parallel", undefined, [owner("a"), write]), [0, 1]);
  assert.deepEqual(worktreeTasks("parallel", true, [owner("a"), owner("b")]), [0, 1]);
});

test("a task that failed to start fails straight from pending, and a cancelling workflow ends once nothing runs", () => {
  const workflow = { mode: "parallel" as const, status: "running" as const, tasks: [{ status: "pending" as const }, { status: "pending" as const }] };
  assert.equal(settleWorkflowTask(workflow, 0, "failed", undefined, "no such model"), true);
  assert.deepEqual(workflow.tasks.map((task) => task.status), ["failed", "aborted"]);
  assert.equal(workflow.status, "failed");
  assert.equal((workflow as { error?: string }).error, "no such model");
  const late = { mode: "single" as const, status: "cancelling" as const, tasks: [{ status: "pending" as const }] };
  assert.equal(settleWorkflowTask(late, 0, "failed", undefined, "x"), false);
  assert.equal(late.tasks[0].status, "aborted");
  assert.equal(late.status, "cancelled");
  const running = { mode: "parallel" as const, status: "running" as const, tasks: [{ status: "running" as const }, { status: "pending" as const }] };
  assert.equal(cancelWorkflow(running), true);
  assert.equal(running.status, "cancelling", "a running task keeps the cancel open");
});

test("capOutput caps long outputs by lines or bytes and preserves single oversized lines", () => {
  assert.deepEqual(capOutput("short"), { text: "short", truncated: false });
  const manyLines = Array.from({ length: 2100 }, (_, i) => `line-${i}`).join("\n");
  const head = capOutput(manyLines, "head");
  assert.equal(head.truncated, true);
  assert.ok(head.text.startsWith("line-0\n"));
  assert.match(head.text, /\[Output truncated:/);
  const tail = capOutput(manyLines, "tail");
  assert.equal(tail.truncated, true);
  assert.ok(tail.text.includes("line-2099"));
  assert.match(tail.text, /\[Output truncated:/);
  const oneHugeLine = "x".repeat(60_000);
  const single = capOutput(oneHugeLine, "head");
  assert.equal(single.truncated, true);
  assert.ok(single.text.startsWith("xxxx"));
  assert.match(single.text, /\[Output truncated:/);
});

test("capOutput cuts an oversized line between characters, not inside one", () => {
  assert.equal(capOutput("中".repeat(10), "head", { maxBytes: 4 }).text.split("\n")[0], "中");
});

test("reportOf caps oversized workflow task output to Pi's output budget", () => {
  const report = reportOf({
    id: "w1", mode: "single", cwd: "/", status: "done",
    tasks: [{ role: "worker", task: "t", instructions: "i", tools: ["read"], provider: "p", modelId: "m", thinkingLevel: "off", status: "done", output: "a".repeat(80_000) }],
  });
  assert.ok(Buffer.byteLength(report, "utf8") < 55_000);
  assert.match(report, /\[Output truncated:/);
});
