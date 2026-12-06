import assert from "node:assert/strict";
import test from "node:test";
import { assistantText, chainContext, entryText, gateNotes, parseModel, pickModel, unusedExtensions, worktreeTasks } from "./workflow-utils.ts";
import { activeTaskSlots, cancelWorkflow, checklist, nextPendingTask, prunable, settleWorkflowTask, brief } from "./workflow-state.ts";

test("only the MCP extensions with none of the task's tools are unused, so their namespaces stay out of the worker's prompt", () => {
  const devin = { name: "devin", tools: [{ name: "mcp__devin__a" }] }, semble = { name: "semble", tools: [{ name: "mcp__semble__search" }, { name: "mcp__semble__find_related" }] }, empty = { name: "empty", tools: [] };
  assert.deepEqual(unusedExtensions([devin, semble, empty], [{ name: "read" }]), [devin, semble, empty]);
  assert.deepEqual(unusedExtensions([devin, semble, empty], [{ name: "read" }, { name: "mcp__semble__find_related" }]), [devin, empty]);
});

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
  assert.equal(chainContext([{ role: "scout", output: "found" }, { role: "worker" }, { role: "reviewer", output: "ok" }]), "### 1. scout\nfound\n\n### 3. reviewer\nok");
  const big = (role: string, size: number) => ({ role, output: "x".repeat(size) });
  const cut = chainContext([big("a", 30), big("b", 30), big("c", 30)], 10, 25);
  // 25 characters in all: a and c (first and latest) take 10 and 10, b gets the 5 left.
  assert.match(cut, /### 1\. a\nx{10}\n\(truncated: 20 more characters\)/);
  assert.match(cut, /### 2\. b\nx{5}\n\(truncated: 25 more characters\)/);
  assert.match(cut, /### 3\. c\nx{10}\n\(truncated: 20 more characters\)/);
  assert.match(chainContext([big("a", 5), big("b", 5), big("c", 5)], 10, 10), /### 2\. b\n\(omitted: context budget\)/);
});

test("gate notes after an answer are joined, and a transcript line shows messages, tool calls and notes", () => {
  assert.equal(gateNotes([{ kind: "model", data: undefined }]), undefined);
  assert.equal(gateNotes([{ kind: "teamwork.gate.note", data: { text: "tests still failing" } }, { kind: "teamwork.gate.note", data: { text: "review limit" } }, { kind: "teamwork.gate.note", data: {} }, { kind: "guards.note", data: { text: "pi-guards' own" } }]), "tests still failing; review limit");
  assert.equal(entryText({ model: [{ role: "assistant", content: [{ type: "text", text: "hi" }, { type: "toolCall", id: "1", name: "read", arguments: { path: "a" } }] }, { role: "user", content: "go" }] } as any), 'hi\n-> read {"path":"a"}\ngo');
  assert.equal(entryText({ data: { text: "note" } }), "note");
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

test("the checklist shows running workflows' tasks with their state and cuts a long list with a count", () => {
  const task = (role: string, status: string) => ({ role, task: `${role} work`, status }) as any;
  const workflows = [
    { id: "w1", mode: "chain", status: "running", tasks: [task("scout", "done"), task("builder", "running"), task("tester", "pending")] },
    { id: "w0", mode: "single", status: "done", tasks: [task("old", "done")] },
  ] as any;
  assert.deepEqual(checklist(workflows, (id, index) => id === "w1" && index === 1), ["w1 · chain · 1/3 done", "  ✓ scout: scout work", "  ! builder: builder work (awaiting approval)", "  ○ tester: tester work"]);
  const long = [{ id: "w2", mode: "parallel", status: "running", tasks: Array.from({ length: 9 }, (_, i) => task(`r${i}`, i ? "pending" : "failed")) }] as any;
  const lines = checklist(long);
  assert.equal(lines.length, 7);
  assert.equal(lines[0], "w2 · parallel · 0/9 done · 1 failed");
  assert.equal(lines.at(-1), "  ⋮ 4 more");
  assert.deepEqual(checklist([workflows[1]]), []);
  assert.equal(brief("Repos: /Users/me/Work/pi-swarm and ~/x/pi-schedule.\n Fix ./src/a.ts"), "Repos: pi-swarm and pi-schedule. Fix a.ts");
  assert.equal(brief("Edit src/foo/bar.ts and (docs/x.md)"), "Edit bar.ts and (x.md)");
  assert.equal(brief("See https://example.com/a/b/c.html and the a/b/c.ts"), "See https://example.com/a/b/c.html and the c.ts");
});

test("a task's model comes from the task, else its role, else the session", () => {
  assert.equal(pickModel("s", "r", "t"), "t");
  assert.equal(pickModel("s", "r"), "r");
  assert.equal(pickModel("s"), "s");
  assert.deepEqual(parseModel("anthropic/claude-x"), { provider: "anthropic", modelId: "claude-x" });
  assert.deepEqual(parseModel("openrouter/a/b"), { provider: "openrouter", modelId: "a/b" });
  for (const bad of ["claude", "/x", "x/"]) assert.equal(parseModel(bad), undefined);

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
});

test("only parallel tasks that can edit or write get a worktree", () => {
  const read = { tools: ["read", "grep"] }, write = { tools: ["read", "edit", "write"] };
  assert.deepEqual(worktreeTasks("parallel", undefined, [read, write, write, read]), [1, 2]);
  assert.deepEqual(worktreeTasks("parallel", undefined, [read, write]), [], "one writer has nothing to overwrite");
  assert.deepEqual(worktreeTasks("parallel", true, [read, write]), [1]);
  assert.deepEqual(worktreeTasks("parallel", false, [write, write]), []);
  assert.deepEqual(worktreeTasks("chain", true, [write, write]), []);
  assert.deepEqual(worktreeTasks("single", true, [write]), []);
});
