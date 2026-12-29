import assert from "node:assert/strict";
import test from "node:test";
import { EXECUTION_PATHS, integrityMode, MODE_RULES, parseItems, parseRanking, parseSummary, parseVerdict, PATHS, requestMarkdown, SHORTCUTS, tournament, validateBrief, type ProjectBrief } from "./project.ts";
import { artifactPath, gateTasks, orchestratorInstructions, planMarkdown, progressMarkdown, snapshotTree, tournamentKind, writeProjectArtifacts, type Project } from "./project-runner.ts";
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
  for (const [line, pass] of [["VERDICT: PASS.", true], ["VERDICT: PASS? No, changes required.", false], ["VERDICT: PASS or FAIL", false]] as const) {
    assert.equal(parseVerdict(line, ["PASS", "FAIL"]).pass, pass, line);
  }
  assert.deepEqual(parseVerdict(undefined, ["PASS", "FAIL"]), { verdict: "missing", pass: false });
});

test("parseItems takes each item's last PASS or FAIL line and marks a skipped one missing", () => {
  const text = "R1: PASS, node --test passed\n| R2 | FAIL | exits 0 |\nR10: PASS\nA1: FAIL\n**A1**: PASS after a re-run";
  assert.deepEqual(parseItems(text, ["R1", "R2", "R3", "A1"]), [{ id: "R1", verdict: "PASS" }, { id: "R2", verdict: "FAIL" }, { id: "R3", verdict: "missing" }, { id: "A1", verdict: "PASS" }]);
  assert.deepEqual(parseItems("R1: the tests pass", ["R1"]), [{ id: "R1", verdict: "missing" }], "only an upper-case PASS or FAIL counts");
  assert.deepEqual(parseItems("R1: FAIL (test expected literal PASS, got ERROR)\nR2: PASS until the edge case, then FAIL\n| **A1** | **PASS** | ok |\nA2: PASS?", ["R1", "R2", "A1", "A2"]).map(item => item.verdict), ["FAIL", "missing", "PASS", "missing"]);
  assert.deepEqual(parseItems("R.1: PASS\nRx1: FAIL\nR(2: FAIL", ["R.1", "R(2", "R+3"]), [{ id: "R.1", verdict: "PASS" }, { id: "R(2", verdict: "FAIL" }, { id: "R+3", verdict: "missing" }], "an id is matched as text, not as a pattern");
  for (const [line, verdict] of [
    ["R1: PASS.", "PASS"], ["R1: PASS; ran npm test", "PASS"], ["R1: PASS: ran npm test", "PASS"],
    ["R1: PASS (42 tests, 0 FAIL)", "PASS"], ["R1: PASS/FAIL", "missing"], ["R1: PASS or FAIL", "missing"],
    ["R1: FAIL (expected PASS)", "FAIL"], ["R1: PASS: or FAIL", "missing"],
  ]) assert.equal(parseItems(line, ["R1"])[0].verdict, verdict, line);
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

test("a lone carriage return in a requirement is folded like a line break", () => {
  const value = brief({ requirements: [{ id: "R1", text: "sums\rtwice", verify: { kind: "tests", detail: "node --test" } }] });
  assert.match(requestMarkdown(value, "demo"), /^\| R1 \| sums twice \| tests \| node --test \|$/m);
});

test("projectLines shows a running project by milestone: its latest gate round, the running gates and the current workflow", () => {
  const now = 1_000_000, done = { status: "done", tasks: [] }, gates = (round: number, pass: boolean, verdicts: string[]) => ({ round, workflow: `g${round}`, pass, at: 0, verdicts: verdicts.map((item) => ({ role: item.split(" ")[0], verdict: item.split(" ")[1] })) });
  const project: Project = {
    name: "sum-cli", cwd: "/r", brief: brief(), mode: "demo", status: "running", requestPath: "/r/.teamwork/session/sum-cli/request.md", createdAt: 0, startedAt: now - 252_000, current: "M2",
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
    ["detail", ""], ["section", "Files"], ["detail", "  .teamwork/session/sum-cli/{request,plan,progress}.md"],
  ]);
  // Given the pane's own section for the running workflow, it comes after the milestones, which no longer name it, and before the files.
  assert.deepEqual(projectLines(project, workflows, now, [{ kind: "section", text: "Current workflow" }]).slice(5, 11).map((line) => line.text), ["  ○ M3 Docs", "", "Current workflow", "", "Files", "  .teamwork/session/sum-cli/{request,plan,progress}.md"]);
  assert.equal(projectHead(project, workflows), "◆ sum-cli M2/3 · Errors · gates round 2");
  // The orchestrator's model, once approval stored one, follows the header.
  assert.deepEqual(projectLines({ ...project, model: { provider: "p", modelId: "m" }, thinking: "high" }, workflows, now).slice(0, 3).map((line) => [line.kind, line.text]), [
    ["header", "◆ sum-cli · M2/3 · running · demo · 4m12s"], ["detail", "Model    p/m (high)"], ["detail", ""],
  ]);
  // Between rounds the latest round names the gates that failed; a delegate workflow is named as one.
  const between = projectLines(project, [{ id: "w2", project: "sum-cli", status: "running", tasks: [] }], now).map((line) => line.text);
  assert.deepEqual(between.slice(4, 6), ["  ● M2 Errors · round 1/3 · critic REVISE, auditor FAIL", "    ● workflow w2 · delegate"]);
  assert.equal(projectHead(project, [{ id: "w2", project: "sum-cli", status: "running", tasks: [] }]), "◆ sum-cli M2/3 · Errors · delegate");
});

test("projectLines shows a failed project's error and its open milestone failed, and a project without a plan says so", () => {
  const base: Project = { name: "sum-cli", cwd: "/r", brief: brief(), mode: "demo", status: "failed", requestPath: "/r/.teamwork/session/sum-cli/request.md", createdAt: 0, startedAt: 0, endedAt: 65_000, error: "M1 failed the Success Auditor in round 3, the last of 3: auditor FAIL; items R2 FAIL", current: "M1",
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
  const project: Project = { name: "sum-cli", cwd: "/r", brief: brief(), mode: "demo", status: "blocked", requestPath: "/r/.teamwork/session/sum-cli/request.md", createdAt: 0, startedAt: 0, endedAt: 65_000, current: "M2",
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

test("a gate answer padded with blank lines or punctuation is read in linear time", () => {
  // Quadratic before: 4.6 s at 50,000 characters, so over a minute at these 200,000, which now take milliseconds.
  const started = performance.now();
  assert.equal(parseSummary("SUMMARY: a" + ".".repeat(200_000) + "b\n" + "\n".repeat(200_000) + "end"), "a" + ".".repeat(298) + "…");
  assert.deepEqual(parseRanking("RANKING: prover-2 > prover-1\n" + "\n".repeat(200_000) + "end", ["prover-1", "prover-2"]), ["prover-2", "prover-1"]);
  assert.ok(performance.now() - started < 5_000);
});

test("progressMarkdown names each failing gate's reason in its gate round, table-safe", () => {
  const project: Project = { name: "sum-cli", cwd: "/r", brief: brief(), mode: "demo", status: "running", requestPath: "/r/.teamwork/session/sum-cli/request.md", createdAt: 0, current: "M1",
    milestones: [{ id: "M1", title: "All", goal: "g", requirements: ["R1", "R2"], status: "running", gates: [{ round: 1, workflow: "g1", pass: false, at: 0, verdicts: [{ role: "critic", verdict: "APPROVE" }, { role: "challenger", verdict: "FAIL", reason: "sum.js 1 -1 prints 2" }, { role: "auditor", verdict: "missing", reason: "no SUMMARY line; read workflow g1" }] }] }] };
  assert.match(progressMarkdown(project), /^- Round 1\/3 gates \(workflow g1, \S+Z\): FAIL: critic APPROVE, challenger FAIL \(sum\.js 1 -1 prints 2\), auditor missing \(no SUMMARY line; read workflow g1\)$/m);
});

test("gateTasks runs each gate at the level chosen for it, over the one for all, and leaves an unchosen gate unset", () => {
  const project: Project = { name: "sum-cli", cwd: "/r", brief: brief(), mode: "demo", status: "running", requestPath: "/r/.teamwork/session/sum-cli/request.md", createdAt: 0, current: "M1" };
  const milestone = { id: "M1", title: "All", goal: "g", requirements: ["R1"], status: "running" as const }, levels = (choice = {}) => gateTasks(project, milestone, 1, { tree: "t" }, choice).map((task) => [task.role, task.level]);
  assert.deepEqual(levels(), [["critic", undefined], ["challenger", undefined], ["auditor", undefined]]);
  assert.deepEqual(levels({ gateLevel: "medium", gateLevels: { challenger: "hard" } }), [["critic", "medium"], ["challenger", "hard"], ["auditor", "medium"]]);
  assert.deepEqual(levels({ gateLevels: { auditor: "easy" } }), [["critic", undefined], ["challenger", undefined], ["auditor", "easy"]]);
});

test("orchestratorInstructions lists the configured levels and how to choose them, and says nothing of levels when none is set", () => {
  const project: Project = { name: "sum-cli", cwd: "/r", brief: brief(), mode: "demo", status: "running", requestPath: "/r/.teamwork/session/sum-cli/request.md", createdAt: 0 };
  const text = orchestratorInstructions(project, { easy: [{ model: "p/small" }], hard: [{ model: "p/big", thinking: "high" }] });
  assert.match(text, /- easy: p\/small\n- hard: p\/big \(high\)/);
  assert.match(text, /level on a project_delegate task[\s\S]*gateLevel[\s\S]*gateLevels per gate \(critic, challenger, auditor, and success for the Success Auditor\)/);
  for (const levels of [{}, { medium: [] }]) assert.doesNotMatch(orchestratorInstructions(project, levels), /level/i);
});

test("gateTasks runs every gate in round 1, then only the gates that failed the round before, and every gate after a Success Auditor or a round without verdicts", () => {
  const project: Project = { name: "sum-cli", cwd: "/r", brief: brief(), mode: "demo", status: "running", requestPath: "/r/.teamwork/session/sum-cli/request.md", createdAt: 0, current: "M1" };
  const round = (n: number, verdicts: [string, string][], extra = {}) => ({ round: n, workflow: `g${n}`, pass: false, at: 0, tree: "t", verdicts: verdicts.map(([role, verdict]) => ({ role, verdict })), ...extra });
  const roles = (gates: ReturnType<typeof round>[], next: number) => gateTasks(project, { id: "M1", title: "All", goal: "g", requirements: ["R1"], status: "running", gates }, next, { tree: "t" }).map((task) => task.role);
  const r1 = round(1, [["critic", "APPROVE"], ["challenger", "FAIL"], ["auditor", "FAIL"]]), r2 = round(2, [["challenger", "FAIL"]]);
  assert.deepEqual(roles([], 1), ["critic", "challenger", "auditor"]);
  assert.deepEqual(roles([r1], 2), ["challenger", "auditor"]);
  assert.deepEqual(roles([r1, r2], 3), ["challenger"]);
  assert.deepEqual(roles([round(1, [["critic", "APPROVE"], ["challenger", "FAIL"], ["auditor", "PASS"]])], 2), ["challenger"]);
  assert.deepEqual(roles([round(1, [["auditor", "FAIL"]], { success: true })], 2), ["critic", "challenger", "auditor"]);
  assert.deepEqual(roles([], 2), ["critic", "challenger", "auditor"]);
});

test("orchestratorInstructions puts projectRulesBlock and static rules before dynamic project details", async () => {
  const { mkdtemp, rm, writeFile } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { NO_WEAKENING } = await import("@minhtri2710/pi-durable-shared/worker-prompts");
  const dir = await mkdtemp(join(tmpdir(), "teamwork-rules-"));
  try {
    await writeFile(join(dir, "AGENTS.md"), "Always run checks.\n");
    const project: Project = { name: "sum-cli", cwd: dir, brief: brief(), mode: "demo", status: "running", requestPath: join(dir, ".teamwork/session/sum-cli/request.md"), createdAt: 0 };
    const text = orchestratorInstructions(project, { easy: [{ model: "p/small" }] });
    const rulesAt = text.indexOf("Always run checks.");
    const weakeningAt = text.indexOf(NO_WEAKENING);
    const levelsAt = text.indexOf("- easy: p/small");
    const dynamicAt = text.indexOf("You are the Project Orchestrator of teamwork project sum-cli.");
    assert.ok(rulesAt >= 0 && weakeningAt > rulesAt && levelsAt > weakeningAt && dynamicAt > levelsAt, text);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("gateTasks invalidates prior passing gates on round 2+ when the tree changed or snapshot failed, and preserves them when unchanged", () => {
  const project: Project = { name: "sum-cli", cwd: "/r", brief: brief(), mode: "demo", status: "running", requestPath: "/r/.teamwork/session/sum-cli/request.md", createdAt: 0, current: "M1" };
  const r1 = { round: 1, workflow: "g1", pass: false, at: 0, tree: "aaa", verdicts: [{ role: "critic", verdict: "APPROVE" }, { role: "challenger", verdict: "FAIL" }, { role: "auditor", verdict: "PASS" }] };
  const milestone = { id: "M1", title: "All", goal: "g", requirements: ["R1"], status: "running" as const, gates: [r1] };
  assert.deepEqual(gateTasks(project, milestone, 2, { tree: "aaa" }).map((task) => task.role), ["challenger"]);
  assert.deepEqual(gateTasks(project, milestone, 2, { tree: "bbb" }).map((task) => task.role), ["critic", "challenger", "auditor"]);
  assert.deepEqual(gateTasks(project, milestone, 2, { error: "git failed" }).map((task) => task.role), ["critic", "challenger", "auditor"]);
  // Outside git neither round has a snapshot: a fix may have broken what passed before it.
  const { tree: _tree, ...bare } = r1;
  assert.deepEqual(gateTasks(project, { ...milestone, gates: [bare] }, 2, { error: "not a git repository" }).map((task) => task.role), ["critic", "challenger", "auditor"]);
});

test("a reader of plan.md and progress.md while they are rewritten sees one whole version, never an empty or partial file", async () => {
  const { mkdtemp, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { Worker } = await import("node:worker_threads");
  const dir = await mkdtemp(join(tmpdir(), "teamwork-artifacts-"));
  // Two states with large milestone text, so a write takes long enough to be seen half done.
  const version = (fill: string): Project => ({ name: "sum-cli", cwd: dir, brief: brief(), mode: "demo", status: "running", requestPath: join(dir, "request.md"), createdAt: 0, current: "M2",
    milestones: [{ id: "M1", title: fill.repeat(200_000), goal: "g", requirements: ["R1"], status: "done", endedAt: 0, summary: fill.repeat(1_000_000), evidence: "e" }, { id: "M2", title: "t", goal: "g", requirements: ["R2"], status: "running" }] });
  const versions = [version("a"), version("b")];
  const files = [artifactPath(versions[0], "plan.md"), artifactPath(versions[0], "progress.md")];
  const whole = [versions.map(planMarkdown), versions.map(progressMarkdown)];
  try {
    await writeProjectArtifacts(versions[0]);
    const stop = new Int32Array(new SharedArrayBuffer(4));
    const reader = new Worker(`const { workerData: { files, whole, stop } } = require("node:worker_threads"), { readFileSync } = require("node:fs");
      const bad = []; let reads = 0;
      const read = () => files.forEach((file, index) => { const text = readFileSync(file, "utf8"); reads++; if (!whole[index].includes(text) && bad.length < 5) bad.push(\`\${file.split("/").pop()}: \${text.length} bytes\`); });
      const { parentPort } = require("node:worker_threads");
      read(); parentPort.postMessage("reading");
      while (!Atomics.load(stop, 0)) read();
      parentPort.postMessage({ bad, reads });`, { eval: true, workerData: { files, whole, stop } });
    const failed = new Promise<never>((_, reject) => reader.once("error", reject));
    // The rewrites start once the reader reads, so they overlap its reads even where a write is faster than a worker's start.
    await Promise.race([new Promise((resolve) => reader.once("message", resolve)), failed]);
    const result = Promise.race([new Promise<{ bad: string[]; reads: number }>((resolve) => reader.once("message", resolve)), failed]);
    for (let index = 1; index <= 40; index++) await writeProjectArtifacts(versions[index % 2]);
    Atomics.store(stop, 0, 1);
    const { bad, reads } = await result;
    assert.ok(reads > 0);
    assert.deepEqual(bad, [], `${reads} reads`);
    assert.deepEqual((await import("node:fs")).readdirSync(dir).sort(), ["plan.md", "progress.md"], "no temporary file is left");
  } finally { await rm(dir, { recursive: true, force: true }); }
});

for (const gate of [false, true]) test(`model fallback during delivery routes the ${gate ? "gate verdict" : "report"} once to the replacement`, async () => {
  const { mkdtemp, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { createProjectRunner } = await import("./project-runner.ts");
  const { Workflows } = await import("./workflow-doc.ts");
  const dir = await mkdtemp(join(tmpdir(), "teamwork-owner-"));
  try {
    const project = { name: "sum-cli", brief: brief(), cwd: dir, mode: "demo", status: "running", current: "M1", createdAt: 0,
      requestPath: join(dir, "request.md"), orchestrator: { conversationId: 1 },
      milestones: [{ id: "M1", title: "one", goal: "sum", requirements: ["R1"], status: "running" }] };
    const workflow = { id: "w", project: project.name, orchestratorConversation: 1, status: "done", mode: "single",
      gate: gate ? { milestone: "M1", round: 1 } : undefined, tasks: [{ role: "critic", status: "done", output: "VERDICT: REVISE" }] };
    const state = { projects: [project], workflows: [workflow] }, delivered: number[] = [];
    const commit = async (fn: Function) => fn({ doc: async () => state });
    const runtime = { settling: new Set(), harness: {
      snapshot: async () => {
        const copy = structuredClone(state);
        project.orchestrator.conversationId = workflow.orchestratorConversation = 2;
        return copy;
      }, commit, submission: async () => undefined,
      conversation: async (id: number) => ({ commit, admit: async () => delivered.push(id) }),
    } } as any;
    const runner = createProjectRunner({ Workflows, delegate: async () => "", cancel: async () => {}, notify: () => {}, report: async () => "report" });
    await runner.deliverReports(runtime);
    assert.deepEqual(delivered, [2]);
    await runner.deliverReports(runtime);
    assert.deepEqual(delivered, [2]);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

for (const flag of ["--assume-unchanged", "--skip-worktree"]) test("snapshot detects edits under " + flag + " without changing the index", async () => {
  const { execFileSync } = await import("node:child_process");
  const { mkdtemp, rm, writeFile, readFile } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const repo = await mkdtemp(join(tmpdir(), "teamwork-flags-"));
  const git = (...args: string[]) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" });
  try {
    git("init", "-q");
    for (const file of ["visible", "absent"]) await writeFile(join(repo, file), "original");
    git("add", ".");
    git("update-index", flag, "visible");
    git("update-index", "--skip-worktree", "absent");
    await rm(join(repo, "absent"));
    const index = () => readFile(join(repo, ".git/index")), before = await index();
    const first = await snapshotTree(repo);
    await writeFile(join(repo, "visible"), "edited");
    const second = await snapshotTree(repo);
    assert.ok("tree" in first && "tree" in second);
    assert.notEqual(first.tree, second.tree);
    assert.equal(git("show", second.tree + ":visible"), "edited");
    assert.equal(git("show", second.tree + ":absent"), "original");
    assert.deepEqual(await index(), before);
  } finally { await rm(repo, { recursive: true, force: true }); }
});
