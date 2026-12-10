import assert from "node:assert/strict";
import test from "node:test";
import { EXECUTION_PATHS, integrityMode, MODE_RULES, parseItems, parseVerdict, PATHS, requestMarkdown, SHORTCUTS, validateBrief, type ProjectBrief } from "./project.ts";
import type { Project } from "./project-runner.ts";
import { projectHead, projectLines } from "./project-view.ts";

const brief = (over: Partial<ProjectBrief> = {}): ProjectBrief => ({
  name: "sum-cli", objective: "Print the sum of integer arguments", purpose: "demo", audience: "me", path: "general",
  requirements: [{ id: "R1", text: "sums integers", verify: { kind: "tests", detail: "node --test sum.test.js" } }, { id: "R2", text: "rejects non-integers with exit 2", verify: { kind: "rubric", detail: "an independent agent runs it with 'a'" } }],
  acceptance: ["node sum.js 1 2 prints 3"], ruledOut: ["read-tests"], ...over,
});

test("integrityMode: libraries ruled out is benchmark, any other shortcut is demo, none is development", () => {
  assert.equal(integrityMode([...SHORTCUTS]), "benchmark");
  assert.equal(integrityMode(["libraries"]), "benchmark");
  assert.equal(integrityMode(["read-tests"]), "demo");
  assert.equal(integrityMode([]), "development");
});

test("validateBrief accepts a valid brief and names a duplicate id and a bad slug", () => {
  assert.deepEqual(validateBrief(brief()), []);
  const duplicate = validateBrief(brief({ requirements: [brief().requirements[0], { ...brief().requirements[1], id: "R1" }] }));
  assert.ok(duplicate.some((error) => error.includes("duplicate id R1")), duplicate.join("\n"));
  for (const name of ["Sum_CLI", "", "a".repeat(49)]) assert.ok(validateBrief(brief({ name })).some((error) => error.startsWith("name")), name);
  assert.ok(validateBrief(brief({ requirements: [] })).some((error) => error.startsWith("requirements")));
  assert.ok(validateBrief(brief({ acceptance: [" "] })).some((error) => error.startsWith("acceptance 1")));
});

test("validateBrief requires a known execution path", () => {
  for (const path of EXECUTION_PATHS) assert.deepEqual(validateBrief(brief({ path })), [], path);
  for (const path of [undefined, "", "swarm"]) assert.deepEqual(validateBrief(brief({ path: path as any })), [`path must be one of ${EXECUTION_PATHS.join(", ")}, got ${JSON.stringify(path)}`]);
});

test("PATHS describes each execution path by its id, with the roles it delegates to and its gates in order", () => {
  assert.deepEqual(Object.keys(PATHS), [...EXECUTION_PATHS]);
  for (const path of EXECUTION_PATHS) {
    const spec = PATHS[path];
    assert.equal(spec.id, path);
    for (const text of [spec.label, spec.bestFor, spec.signal]) assert.ok(text.trim(), `${path} has its docs text`);
    for (const gate of spec.gates) {
      assert.ok((spec.roles as readonly string[]).includes(gate), `${path}'s gate ${gate} is one of its roles`);
      assert.ok(spec.checks[gate]?.trim(), `${path} tells its ${gate} what to check`);
    }
    for (const role of spec.delegate.artifactOnly ?? []) assert.ok(spec.artifact && spec.roles.includes(role), `${path}'s ${role} writes its artifact`);
  }
  assert.equal(PATHS.general.signal, "the default");
  assert.deepEqual(PATHS.general.gates, ["critic", "challenger", "auditor"]);
  assert.deepEqual(PATHS.iterative.gates, PATHS.general.gates, "iterative keeps the general gates");
  assert.deepEqual([PATHS.general.plan, PATHS.general.delegate], ["orchestrator", { parallel: true }]);
  assert.deepEqual([PATHS.iterative.plan, PATHS.iterative.delegate], ["single", { parallel: false, writers: 1 }], "iterative is one milestone the runtime writes, one writer per workflow, never parallel");
  assert.deepEqual([PATHS.review.gates, PATHS.review.artifact, PATHS.review.delegate.artifactOnly], [["critic", "auditor"], "review.md", ["synthesizer"]], "review has no challenger, and only its synthesizer writes review.md");
});

test("parseVerdict: the last VERDICT line wins, and a fail, an unknown word or no verdict fails closed", () => {
  const critic = ["APPROVE", "REVISE"] as const;
  assert.deepEqual(parseVerdict("VERDICT: REVISE\nfixed\n**VERDICT: APPROVE**", critic), { verdict: "APPROVE", pass: true });
  assert.deepEqual(parseVerdict("VERDICT: APPROVE\n- VERDICT: revise", critic), { verdict: "REVISE", pass: false });
  assert.deepEqual(parseVerdict("VERDICT: PASS", critic), { verdict: "unknown PASS", pass: false });
  assert.deepEqual(parseVerdict("looks good, I approve", critic), { verdict: "missing", pass: false });
  assert.deepEqual(parseVerdict("the verdict: APPROVE", critic), { verdict: "missing", pass: false }, "only a line that starts with VERDICT counts");
  assert.deepEqual(parseVerdict(undefined, ["PASS", "FAIL"]), { verdict: "missing", pass: false });
});

test("parseItems takes each item's last PASS or FAIL line and marks a skipped one missing", () => {
  const text = "R1: PASS, node --test passed\n| R2 | FAIL | exits 0 |\nR10: PASS\nA1: FAIL\n**A1**: PASS after a re-run";
  assert.deepEqual(parseItems(text, ["R1", "R2", "R3", "A1"]), [{ id: "R1", verdict: "PASS" }, { id: "R2", verdict: "FAIL" }, { id: "R3", verdict: "missing" }, { id: "A1", verdict: "PASS" }]);
  assert.deepEqual(parseItems("R1: the tests pass", ["R1"]), [{ id: "R1", verdict: "missing" }], "only an upper-case PASS or FAIL counts");
});

test("requestMarkdown lists every requirement with its check, the acceptance checklist and the mode's rule", () => {
  const value = brief(), markdown = requestMarkdown(value, integrityMode(value.ruledOut));
  for (const requirement of value.requirements) assert.match(markdown, new RegExp(`^\\| ${requirement.id} \\| ${requirement.text} \\| ${requirement.verify.kind} \\| ${requirement.verify.detail} \\|$`, "m"));
  assert.match(markdown, /^- \[ \] node sum\.js 1 2 prints 3$/m);
  assert.ok(markdown.includes(`## Integrity mode: demo\n\n${MODE_RULES.demo}`));
  assert.ok(markdown.includes(`## Execution path: general\n\n${PATHS.general.label}: `));
  assert.match(requestMarkdown(brief({ path: "iterative" }), "demo"), /^## Execution path: iterative\n\nIterative coding: one self-contained change/m);
  assert.match(markdown, /^- read-tests: /m);
});

test("projectLines shows a running project by milestone: its latest gate round, the running gates and the current workflow", () => {
  const now = 1_000_000, done = { status: "done", tasks: [] }, gates = (round: number, pass: boolean, verdicts: string[]) => ({ round, workflow: `g${round}`, pass, at: 0, verdicts: verdicts.map((item) => ({ role: item.split(" ")[0], verdict: item.split(" ")[1] })) });
  const project: Project = {
    name: "sum-cli", cwd: "/r", brief: brief(), mode: "demo", status: "running", requestPath: "/r/.teamwork/sum-cli/request.md", createdAt: 0, startedAt: now - 252_000, current: "M2",
    milestones: [
      { id: "M1", title: "Sum", goal: "g", requirements: ["R1"], status: "done", gates: [gates(1, true, ["critic APPROVE", "challenger PASS", "auditor PASS"])] },
      { id: "M2", title: "Errors", goal: "g", requirements: ["R2"], status: "running", gates: [gates(1, false, ["critic REVISE", "challenger PASS", "auditor FAIL"])] },
      { id: "M3", title: "Docs", goal: "g", requirements: [], status: "pending" },
    ],
  };
  const workflows = [{ id: "w1", project: "sum-cli", ...done }, { id: "g2", project: "sum-cli", gate: { milestone: "M2", round: 2 }, status: "running", tasks: [{ status: "running" }] }, { id: "x", project: "other", status: "running", tasks: [] }];
  assert.deepEqual(projectLines(project, workflows, now).map((line) => [line.kind, line.text]), [
    ["header", "◆ sum-cli · M2/3 · running · demo · 4m12s"],
    ["done", "✓ M1 Sum · round 1/3 · gates PASS"],
    ["running", "● M2 Errors · round 2/3 · gates running"],
    ["running", "   ● workflow g2 · gates of M2 round 2"],
    ["pending", "○ M3 Docs"],
    ["detail", "  /r/.teamwork/sum-cli/request.md"], ["detail", "  /r/.teamwork/sum-cli/plan.md"], ["detail", "  /r/.teamwork/sum-cli/progress.md"],
  ]);
  assert.equal(projectHead(project, workflows), "◆ sum-cli M2/3 · Errors · gates round 2");
  // Between rounds the latest round names the gates that failed; a delegate workflow is named as one.
  const between = projectLines(project, [{ id: "w2", project: "sum-cli", status: "running", tasks: [] }], now).map((line) => line.text);
  assert.deepEqual(between.slice(2, 4), ["● M2 Errors · round 1/3 · critic REVISE, auditor FAIL", "   ● workflow w2 · delegate"]);
  assert.equal(projectHead(project, [{ id: "w2", project: "sum-cli", status: "running", tasks: [] }]), "◆ sum-cli M2/3 · Errors · delegate");
});

test("projectLines shows a failed project's error and its open milestone failed, and a project without a plan says so", () => {
  const base: Project = { name: "sum-cli", cwd: "/r", brief: brief(), mode: "demo", status: "failed", requestPath: "/r/.teamwork/sum-cli/request.md", createdAt: 0, startedAt: 0, endedAt: 65_000, error: "M1 failed the Success Auditor in round 3, the last of 3: auditor FAIL; items R2 FAIL", current: "M1",
    milestones: [{ id: "M1", title: "All\u001b[31m", goal: "g", requirements: ["R1", "R2"], status: "running", gates: [{ round: 3, workflow: "s3", success: true, pass: false, at: 0, verdicts: [{ role: "auditor", verdict: "FAIL" }], items: [{ id: "R1", verdict: "PASS" }, { id: "R2", verdict: "FAIL" }] }] }] };
  assert.deepEqual(projectLines(base, [], 999_999).slice(0, 3).map((line) => [line.kind, line.text]), [
    ["header", "◆ sum-cli · M1/1 · failed · demo · 1m05s"],
    ["error", "M1 failed the Success Auditor in round 3, the last of 3: auditor FAIL; items R2 FAIL"],
    ["failed", "✗ M1 All [31m · round 3/3 · Success Auditor FAIL, R2 FAIL"],
  ]);
  const fresh = { ...base, status: "running" as const, startedAt: undefined, endedAt: undefined, error: undefined, milestones: undefined, current: undefined };
  assert.deepEqual(projectLines(fresh, [], 0).map((line) => line.text).slice(0, 2), ["◆ sum-cli · running · demo", "○ no plan yet"]);
  assert.equal(projectHead(fresh, []), "◆ sum-cli · planning");
});
