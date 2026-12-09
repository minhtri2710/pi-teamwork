import assert from "node:assert/strict";
import test from "node:test";
import { integrityMode, MODE_RULES, parseVerdict, requestMarkdown, SHORTCUTS, validateBrief, type ProjectBrief } from "./project.ts";

const brief = (over: Partial<ProjectBrief> = {}): ProjectBrief => ({
  name: "sum-cli", objective: "Print the sum of integer arguments", purpose: "demo", audience: "me",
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

test("parseVerdict: the last VERDICT line wins, and a fail, an unknown word or no verdict fails closed", () => {
  const critic = ["APPROVE", "REVISE"] as const;
  assert.deepEqual(parseVerdict("VERDICT: REVISE\nfixed\n**VERDICT: APPROVE**", critic), { verdict: "APPROVE", pass: true });
  assert.deepEqual(parseVerdict("VERDICT: APPROVE\n- VERDICT: revise", critic), { verdict: "REVISE", pass: false });
  assert.deepEqual(parseVerdict("VERDICT: PASS", critic), { verdict: "unknown PASS", pass: false });
  assert.deepEqual(parseVerdict("looks good, I approve", critic), { verdict: "missing", pass: false });
  assert.deepEqual(parseVerdict("the verdict: APPROVE", critic), { verdict: "missing", pass: false }, "only a line that starts with VERDICT counts");
  assert.deepEqual(parseVerdict(undefined, ["PASS", "FAIL"]), { verdict: "missing", pass: false });
});

test("requestMarkdown lists every requirement with its check, the acceptance checklist and the mode's rule", () => {
  const value = brief(), markdown = requestMarkdown(value, integrityMode(value.ruledOut));
  for (const requirement of value.requirements) assert.match(markdown, new RegExp(`^\\| ${requirement.id} \\| ${requirement.text} \\| ${requirement.verify.kind} \\| ${requirement.verify.detail} \\|$`, "m"));
  assert.match(markdown, /^- \[ \] node sum\.js 1 2 prints 3$/m);
  assert.ok(markdown.includes(`## Integrity mode: demo\n\n${MODE_RULES.demo}`));
  assert.match(markdown, /^- read-tests: /m);
});
