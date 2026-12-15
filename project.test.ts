import assert from "node:assert/strict";
import test from "node:test";
import { EXECUTION_PATHS, integrityMode, MODE_RULES, parseItems, parseRanking, parseSummary, parseVerdict, PATHS, requestMarkdown, SHORTCUTS, tournament, validateBrief, type ProjectBrief } from "./project.ts";
import { fallbackModel, gateTasks, isTransientModelError, orchestratorInstructions, progressMarkdown, snapshotTree, tournamentKind, type Project } from "./project-runner.ts";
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
    for (const role of Object.keys(spec.delegate.artifactOwners ?? {})) assert.ok(spec.artifact && (spec.roles as readonly string[]).includes(role), `${path}'s ${role} writes its artifact`);
    if (spec.tournament) for (const role of [spec.tournament.contestant, spec.tournament.judge]) assert.ok(spec.roles.includes(role), `${path}'s tournament role ${role} is one of its roles`);
  }
  assert.equal(PATHS.general.signal, "the default");
  assert.deepEqual(PATHS.general.gates, ["critic", "challenger", "auditor"]);
  assert.deepEqual(PATHS.iterative.gates, PATHS.general.gates, "iterative keeps the general gates");
  assert.deepEqual([PATHS.general.plan, PATHS.general.delegate], ["orchestrator", { parallel: true }]);
  assert.deepEqual([PATHS.iterative.plan, PATHS.iterative.delegate], ["single", { parallel: false, writers: 1 }], "iterative is one milestone the runtime writes, one writer per workflow, never parallel");
  assert.deepEqual([PATHS.review.gates, PATHS.review.artifact, PATHS.review.delegate.artifactOwners], [["critic", "auditor"], "review.md", { synthesizer: "only" }], "review has no challenger, and only its synthesizer writes review.md");
  for (const path of ["math", "math-large"] as const) assert.deepEqual([PATHS[path].gates, PATHS[path].artifact], [["verifier", "critic", "auditor"], "proof.md"], `${path}: the verifier in the challenger's slot`);
  assert.deepEqual([PATHS.math.tournament, PATHS["math-large"].tournament], [undefined, { contestant: "prover", judge: "judge", rounds: 3 }]);
  assert.match(PATHS["math-large"].signal, /very large team.*token cost/);
});

test("parseRanking takes the last RANKING line naming every candidate once, and fails closed on anything else", () => {
  const ids = ["prover-1", "prover-2", "prover-3"];
  assert.deepEqual(parseRanking("RANKING: prover-1 > prover-2 > prover-3\nreconsidered\n**RANKING: prover-3 > prover-1 > prover-2**", ids), ["prover-3", "prover-1", "prover-2"]);
  for (const text of [undefined, "prover-2 is best", "RANKING: prover-1 > prover-2", "RANKING: prover-1 > prover-1 > prover-2", "RANKING: prover-1 > prover-2 > prover-9", "the ranking: prover-1 > prover-2 > prover-3"]) assert.equal(parseRanking(text, ids), undefined, String(text));
});

test("tournament keeps the top half by Borda score, ties to the earlier candidate, and nothing without valid rankings", () => {
  const four = ["p1", "p2", "p3", "p4"];
  assert.deepEqual(tournament(four, [["p3", "p1", "p4", "p2"]]), ["p3", "p1"]);
  assert.deepEqual(tournament(four, [["p3", "p1", "p4", "p2"], ["p4", "p2", "p1", "p3"]]), ["p4", "p1"], "p4 scores 4, p1 and p3 tie at 3 and the earlier p1 survives");
  assert.deepEqual(tournament(["p1", "p2"], [["p2", "p1"], ["p1", "p2"]]), ["p1"], "a tie goes to the earlier candidate");
  assert.deepEqual(tournament(["p1", "p2", "p3"], [["p2", "p3", "p1"]]), ["p2", "p3"], "an odd field keeps the top half rounded up");
  assert.equal(tournament(four, []), undefined);
  assert.equal(tournament(four, [["p1", "p2", "p3", "p4"], undefined]), undefined, "one invalid ranking voids the round");
});

test("tournamentKind: contestants are a parallel workflow of provers only, judges need an undecided tournament, and a milestone gets 3 judging rounds", () => {
  const project = { brief: brief({ path: "math-large" }) } as Project, provers = (n: number) => Array.from({ length: n }, () => ({ role: "prover" }));
  const milestone = (rounds: number, left: string[] | undefined) => ({ id: "M1", title: "t", goal: "g", requirements: [], status: "running" as const, tournaments: left ? [{ workflow: "w", candidates: ["prover-1", "prover-2", "prover-3"].map((id) => ({ id, file: id })), rounds: Array.from({ length: rounds }, (_, index) => ({ round: index + 1, workflow: `j${index}`, candidates: left, status: "done" as const, survivors: left })) }] : [] });
  assert.equal(tournamentKind(project, milestone(0, undefined), "parallel", provers(4)), "contestants");
  assert.equal(tournamentKind(project, milestone(0, undefined), "single", provers(1)), undefined, "one prover is ordinary work, as writing the winner's proof");
  assert.throws(() => tournamentKind(project, milestone(0, undefined), "parallel", [...provers(2), { role: "verifier" }]), /contestant workflow holds only prover tasks/);
  assert.throws(() => tournamentKind(project, milestone(0, undefined), "single", [{ role: "judge" }]), /no tournament to judge/);
  assert.throws(() => tournamentKind(project, milestone(0, ["prover-1", "prover-2"]), "parallel", [{ role: "judge" }, { role: "verifier" }]), /judging workflow holds only judge tasks/);
  assert.equal(tournamentKind(project, milestone(2, ["prover-1", "prover-2"]), "parallel", [{ role: "judge" }, { role: "judge" }]), "judges");
  assert.throws(() => tournamentKind(project, milestone(3, ["prover-1", "prover-2"]), "single", [{ role: "judge" }]), /M1 has had its 3 tournament rounds/);
  assert.throws(() => tournamentKind(project, milestone(1, ["prover-2"]), "single", [{ role: "judge" }]), /decided: its winner is prover-2/);
  assert.equal(tournamentKind({ brief: brief({ path: "math" }) } as Project, milestone(0, undefined), "parallel", provers(4)), undefined, "only a tournament path runs tournaments");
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
  assert.deepEqual(parseItems("R1: FAIL on the first run, PASS after the fix\nR2: PASS until the edge case, then FAIL", ["R1", "R2"]), [{ id: "R1", verdict: "PASS" }, { id: "R2", verdict: "FAIL" }], "on a line the last verdict wins");
  assert.deepEqual(parseItems("R.1: PASS\nRx1: FAIL\nR(2: FAIL", ["R.1", "R(2", "R+3"]), [{ id: "R.1", verdict: "PASS" }, { id: "R(2", verdict: "FAIL" }, { id: "R+3", verdict: "missing" }], "an id is matched as text, not as a pattern");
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
    ["detail", ""], ["section", "Milestones"],
    ["done", "  ✓ M1 Sum · round 1/3 · gates PASS"],
    ["running", "  ● M2 Errors · round 2/3 · gates running"],
    ["running", "    ● workflow g2 · gates M2 r2"],
    ["pending", "  ○ M3 Docs"],
    ["detail", ""], ["section", "Files"], ["detail", "  .teamwork/sum-cli/{request,plan,progress}.md"],
  ]);
  // Given the pane's own section for the running workflow, it comes after the milestones, which no longer name it, and before the files.
  assert.deepEqual(projectLines(project, workflows, now, [{ kind: "section", text: "Current workflow" }]).slice(5, 11).map((line) => line.text), ["  ○ M3 Docs", "", "Current workflow", "", "Files", "  .teamwork/sum-cli/{request,plan,progress}.md"]);
  assert.equal(projectHead(project, workflows), "◆ sum-cli M2/3 · Errors · gates round 2");
  // Between rounds the latest round names the gates that failed; a delegate workflow is named as one.
  const between = projectLines(project, [{ id: "w2", project: "sum-cli", status: "running", tasks: [] }], now).map((line) => line.text);
  assert.deepEqual(between.slice(4, 6), ["  ● M2 Errors · round 1/3 · critic REVISE, auditor FAIL", "    ● workflow w2 · delegate"]);
  assert.equal(projectHead(project, [{ id: "w2", project: "sum-cli", status: "running", tasks: [] }]), "◆ sum-cli M2/3 · Errors · delegate");
});

test("projectLines shows a failed project's error and its open milestone failed, and a project without a plan says so", () => {
  const base: Project = { name: "sum-cli", cwd: "/r", brief: brief(), mode: "demo", status: "failed", requestPath: "/r/.teamwork/sum-cli/request.md", createdAt: 0, startedAt: 0, endedAt: 65_000, error: "M1 failed the Success Auditor in round 3, the last of 3: auditor FAIL; items R2 FAIL", current: "M1",
    milestones: [{ id: "M1", title: "All\u001b[31m", goal: "g", requirements: ["R1", "R2"], status: "running", gates: [{ round: 3, workflow: "s3", success: true, pass: false, at: 0, verdicts: [{ role: "auditor", verdict: "FAIL" }], items: [{ id: "R1", verdict: "PASS" }, { id: "R2", verdict: "FAIL" }] }] }] };
  assert.deepEqual(projectLines(base, [], 999_999).slice(0, 5).map((line) => [line.kind, line.text]), [
    ["header", "◆ sum-cli · M1/1 · failed · demo · 1m05s"],
    ["error", "Error    M1 failed the Success Auditor in round 3, the last of 3: auditor FAIL; items R2 FAIL"],
    ["detail", ""], ["section", "Milestones"],
    ["failed", "  ✗ M1 All [31m · round 3/3 · Success Auditor FAIL, R2 FAIL"],
  ]);
  const fresh = { ...base, status: "running" as const, startedAt: undefined, endedAt: undefined, error: undefined, milestones: undefined, current: undefined };
  assert.deepEqual(projectLines(fresh, [], 0).map((line) => line.text).slice(0, 4), ["◆ sum-cli · running · demo", "", "Milestones", "  ○ no plan yet"]);
  assert.equal(projectHead(fresh, []), "◆ sum-cli · planning");
});

test("a blocked project shows what stops it, what it needs and how to resume, and its open milestone waits instead of running", () => {
  const project: Project = { name: "sum-cli", cwd: "/r", brief: brief(), mode: "demo", status: "blocked", requestPath: "/r/.teamwork/sum-cli/request.md", createdAt: 0, startedAt: 0, endedAt: 65_000, current: "M2",
    blocker: { reason: "cargo fetch fails: the sandbox denies network", needs: "approve fetching the crates Cargo.lock pins" },
    milestones: [
      { id: "M1", title: "Sum", goal: "g", requirements: ["R1"], status: "done", endedAt: 1_000, summary: "sums", evidence: "node --test" },
      { id: "M2", title: "Errors", goal: "g", requirements: ["R2"], status: "running", maxRounds: 6, gates: [{ round: 3, workflow: "g3", pass: false, at: 0, verdicts: [{ role: "critic", verdict: "REVISE" }] }] },
    ] };
  assert.deepEqual(projectLines(project, [], 999_999).slice(0, 8).map((line) => [line.kind, line.text]), [
    ["header", "◆ sum-cli · M2/2 · blocked · demo · 1m05s"],
    ["warning", "Blocked  cargo fetch fails: the sandbox denies network"],
    ["warning", "Needs    approve fetching the crates Cargo.lock pins"],
    ["detail", "Resume   /teamwork resume sum-cli [note]"],
    ["detail", ""], ["section", "Milestones"],
    ["done", "  ✓ M1 Sum"],
    ["approval", "  ! M2 Errors · round 3/6 · critic REVISE"],
  ]);
  const progress = progressMarkdown(project);
  assert.match(progress, /## M1: Sum\n\nDone /, "the done milestone stays");
  assert.match(progress, /## M2: Errors \(not done\)\n\nGate rounds:\n\n- Round 3\/6 gates/);
  assert.match(progress, /## Blocked\n\nWaiting for the user since \S+Z\.\n\nReason: cargo fetch fails: the sandbox denies network\n\nNeeds: approve fetching the crates Cargo\.lock pins\n\nOnce it is approved or ready, resume with `\/teamwork resume sum-cli \[note\]`/);
});


test("isTransientModelError: a model error that waiting or another model can get past is transient; an abort, auth or bad request is not", () => {
  for (const detail of ["429 model_cooldown: all credentials for faux-1 are cooling down", "rate_limit_error: Too many requests", "503 Service Unavailable", "overloaded_error", "insufficient_quota"]) assert.equal(isTransientModelError("model_error", detail), true, detail);
  for (const [reason, detail] of [["aborted", undefined], ["model_error", "401 Unauthorized"], ["model_error", "400 invalid_request_error: max_tokens too large"], ["model_error", "403 Forbidden: rate limited project"], ["model_error", "provider down"], ["turn_limit", "429"]] as const) assert.equal(isTransientModelError(reason, detail), false, `${reason} ${detail}`);
});

test("fallbackModel takes the next usable model of the levels listing the current one, skipping tried ones, and gives up outside any level", () => {
  const registry = { find: (provider: string, id: string) => ({ provider, id }), hasConfiguredAuth: (model: { provider: string }) => model.provider !== "nokey" } as any;
  const levels = { easy: [{ model: "p/w" }], medium: [{ model: "p/x" }, { model: "nokey/y" }, { model: "p/z", thinking: "high" as const }], hard: [{ model: "p/z" }, { model: "p/v" }] };
  const next = (current: string, attempted: string[] = []) => fallbackModel(levels, registry, { provider: current.split("/")[0], modelId: current.split("/")[1] }, attempted)?.spec;
  assert.deepEqual(fallbackModel(levels, registry, { provider: "p", modelId: "x" }, []), { provider: "p", modelId: "z", spec: "p/z", thinking: "high" });
  assert.equal(next("p/z"), "p/x");
  assert.equal(next("p/z", ["p/x"]), "p/v");
  assert.equal(next("p/x", ["p/z"]), undefined);
  assert.equal(next("p/unlisted"), undefined);
});

test("snapshotTree records the working tree, untracked files in and ignored ones out, without touching the user's index, and says why it cannot", async () => {
  const { execFileSync } = await import("node:child_process");
  const { mkdtemp, rm, writeFile, mkdir } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const repo = await mkdtemp(join(tmpdir(), "teamwork-snap-")), plain = await mkdtemp(join(tmpdir(), "teamwork-plain-"));
  const git = (...args: string[]) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" });
  try {
    git("init", "-q"); git("config", "user.email", "t@t"); git("config", "user.name", "t");
    await writeFile(join(repo, "a.js"), "1\n"); git("add", "a.js"); git("commit", "-q", "--no-verify", "-m", "test: a");
    await writeFile(join(repo, ".gitignore"), ".teamwork/\n"); await mkdir(join(repo, ".teamwork")); await writeFile(join(repo, ".teamwork", "x"), "x");
    await writeFile(join(repo, "a.js"), "2\n"); await writeFile(join(repo, "b.js"), "new\n");
    const before = git("status", "--porcelain"), first = await snapshotTree(repo, "refs/teamwork/p/M1-r1");
    assert.ok("tree" in first);
    assert.equal(git("status", "--porcelain"), before, "the user's index and worktree are as they were");
    assert.equal(git("rev-parse", "refs/teamwork/p/M1-r1").trim(), first.tree);
    assert.deepEqual(git("ls-tree", "--name-only", first.tree).trim().split("\n"), [".gitignore", "a.js", "b.js"]);
    await writeFile(join(repo, "b.js"), "changed\n");
    const second = await snapshotTree(repo, "refs/teamwork/p/M1-r2");
    assert.ok("tree" in second);
    assert.equal(git("diff", "--name-only", first.tree, second.tree).trim(), "b.js");
    const none = await snapshotTree(plain, "refs/teamwork/p/M1-r1");
    assert.ok("error" in none && /not a git repository/i.test(none.error), JSON.stringify(none));
  } finally { await Promise.all([rm(repo, { recursive: true, force: true }), rm(plain, { recursive: true, force: true })]); }
});


test("parseSummary: the last SUMMARY line wins, cleaned of markup and control characters and cut short; none or an empty one is undefined", () => {
  assert.equal(parseSummary("## Review Summary\nSUMMARY: draft\n**SUMMARY:** sum.js:3 ignores negatives.**\nVERDICT: REVISE"), "sum.js:3 ignores negatives");
  assert.equal(parseSummary("- summary: none\nVERDICT: PASS"), "none");
  assert.equal(parseSummary("SUMMARY: a\u001b[31mb\tc"), "a [31mb c");
  assert.equal(parseSummary(`SUMMARY: ${"x".repeat(400)}`)!.length, 300);
  assert.equal(parseSummary("the summary: is fine\nVERDICT: PASS"), undefined, "only a line that starts with SUMMARY counts");
  assert.equal(parseSummary("SUMMARY:   \nVERDICT: FAIL"), undefined);
  assert.equal(parseSummary(undefined), undefined);
});

test("progressMarkdown names each failing gate's reason in its gate round, table-safe", () => {
  const project: Project = { name: "sum-cli", cwd: "/r", brief: brief(), mode: "demo", status: "running", requestPath: "/r/.teamwork/sum-cli/request.md", createdAt: 0, current: "M1",
    milestones: [{ id: "M1", title: "All", goal: "g", requirements: ["R1", "R2"], status: "running", gates: [{ round: 1, workflow: "g1", pass: false, at: 0, verdicts: [{ role: "critic", verdict: "APPROVE" }, { role: "challenger", verdict: "FAIL", reason: "sum.js 1 -1 prints 2" }, { role: "auditor", verdict: "missing", reason: "no SUMMARY line; read workflow g1" }] }] }] };
  assert.match(progressMarkdown(project), /^- Round 1\/3 gates \(workflow g1, \S+Z\): FAIL: critic APPROVE, challenger FAIL \(sum\.js 1 -1 prints 2\), auditor missing \(no SUMMARY line; read workflow g1\)$/m);
});

test("gateTasks runs each gate at the level chosen for it, over the one for all, and leaves an unchosen gate unset", () => {
  const project: Project = { name: "sum-cli", cwd: "/r", brief: brief(), mode: "demo", status: "running", requestPath: "/r/.teamwork/sum-cli/request.md", createdAt: 0, current: "M1" };
  const milestone = { id: "M1", title: "All", goal: "g", requirements: ["R1"], status: "running" as const }, levels = (choice = {}) => gateTasks(project, milestone, 1, { tree: "t" }, choice).map((task) => [task.role, task.level]);
  assert.deepEqual(levels(), [["critic", undefined], ["challenger", undefined], ["auditor", undefined]]);
  assert.deepEqual(levels({ gateLevel: "medium", gateLevels: { challenger: "hard" } }), [["critic", "medium"], ["challenger", "hard"], ["auditor", "medium"]]);
  assert.deepEqual(levels({ gateLevels: { auditor: "easy" } }), [["critic", undefined], ["challenger", undefined], ["auditor", "easy"]]);
});

test("orchestratorInstructions lists the configured levels and how to choose them, and says nothing of levels when none is set", () => {
  const project: Project = { name: "sum-cli", cwd: "/r", brief: brief(), mode: "demo", status: "running", requestPath: "/r/.teamwork/sum-cli/request.md", createdAt: 0 };
  const text = orchestratorInstructions(project, { easy: [{ model: "p/small" }], hard: [{ model: "p/big", thinking: "high" }] });
  assert.match(text, /- easy: p\/small\n- hard: p\/big \(high\)/);
  assert.match(text, /level on a project_delegate task[\s\S]*gateLevel[\s\S]*gateLevels per gate \(critic, challenger, auditor, and success for the Success Auditor\)/);
  for (const levels of [{}, { medium: [] }]) assert.doesNotMatch(orchestratorInstructions(project, levels), /level/i);
});
