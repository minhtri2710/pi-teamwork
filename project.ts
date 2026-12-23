/**
 * A teamwork project as scoping leaves it: the brief the user approves, the integrity mode its ruled-out shortcuts set,
 * and the request.md both render to. Pure, so later gates can judge work against the same rule text.
 */
export type IntegrityMode = "development" | "demo" | "benchmark";
/** Shortcuts a project can rule out: prebuilt libraries or frameworks, copying core logic from open source, delegating core work to external tools, reading test source to reverse-engineer expected behavior. */
export const SHORTCUTS = ["libraries", "open-source-core", "external-tools", "read-tests"] as const;
export type Shortcut = (typeof SHORTCUTS)[number];
export const SHORTCUT_TEXT: Record<Shortcut, string> = {
  "libraries": "prebuilt libraries or frameworks",
  "open-source-core": "copying core logic from open source",
  "external-tools": "delegating core work to external tools",
  "read-tests": "reading test source to reverse-engineer expected behavior",
};

/** Benchmark when libraries are ruled out (from scratch, standard library only), demo when any other shortcut is, else development. */
export function integrityMode(ruledOut: readonly Shortcut[]): IntegrityMode {
  return ruledOut.includes("libraries") ? "benchmark" : ruledOut.length ? "demo" : "development";
}

const FABRICATION = "fabricated output (results, logs or test outcomes the work did not produce) and facade implementations (code that looks complete but stubs, hardcodes or special-cases its way past the checks)";
/** The rule each mode holds work to, one paragraph each, for the request and the later gates. */
export const MODE_RULES: Record<IntegrityMode, string> = {
  development: `Development: flag only ${FABRICATION}. Libraries, open-source code, external tools and reading the test source are all allowed.`,
  demo: `Demo: flag ${FABRICATION}. In addition, the core logic is written for this project: no copying core logic from open source, no\
 delegating core work to external tools, and no reading test source to reverse-engineer expected behavior.\
 Prebuilt libraries and frameworks are allowed.`,
  benchmark: `Benchmark: flag ${FABRICATION}. In addition, no copying core logic from open source, no delegating core work to external tools, and no\
 reading test source to reverse-engineer expected behavior; and the implementation is fully independent, written\
 from scratch with the language's standard library only, with no prebuilt libraries or frameworks.`,
};

export type Purpose = "demo" | "production" | "eval" | "exploration";
export const PURPOSES: readonly Purpose[] = ["demo", "production", "eval", "exploration"];
export type VerifyKind = "tests" | "benchmark" | "rubric";
export const VERIFY_KINDS: readonly VerifyKind[] = ["tests", "benchmark", "rubric"];
export type Requirement = { id: string; text: string; verify: { kind: VerifyKind; detail: string } };

/** How a project runs, chosen while scoping from the prompt's signals: the team its orchestrator delegates to and the gates its milestones pass. */
export const EXECUTION_PATHS = ["general", "iterative", "review", "math", "math-large"] as const;
export type ExecutionPath = (typeof EXECUTION_PATHS)[number];
/** What each built-in team role does, as the orchestrator is told. */
export const ROLE_SUMMARY = {
  explorer: "read-only exploration", worker: "implements its track", critic: "read-only review", challenger: "adversarial tests in its scratch directory", auditor: "re-runs claimed commands",
  reviewer: "read-only critique of the document from the one angle its task names", synthesizer: "merges the reviews into the review file, the only file it writes",
  prover: "writes the proof or derivation step by step", verifier: "checks each step and searches for counterexamples with scripts in its scratch directory", judge: "read-only ranking of candidate proofs",
} as const;
export type TeamRole = keyof typeof ROLE_SUMMARY;
export type GateRole = "critic" | "challenger" | "verifier" | "auditor";
/**
 * Each path as the docs describe it (label, what it is best for, the prompt signal that selects it), the roles its
 * orchestrator delegates to, its gates (run in parallel; listed in the order their verdicts are reported) with what each gate checks (the auditor's text is followed by the
 * integrity mode's rule and its verdict line), the file it delivers beside request.md, who writes the milestones (the
 * orchestrator with project_plan, or the runtime: one milestone M1 covering every requirement), and what one delegated
 * workflow may hold: parallel mode, at most `writers` tasks that can write (unbounded when absent), and the roles whose
 * tasks own the delivered file: alone, whatever owns they name (`only`), or when they name none (`default`). A
 * tournament path runs its milestones' work as a tournament: parallel `contestant` tasks each write a candidate,
 * workflows of `judge` tasks rank them and the top half survives, at most `rounds` judging workflows per milestone.
 */
export type PathSpec = {
  id: ExecutionPath; label: string; bestFor: string; signal: string; roles: readonly TeamRole[]; gates: readonly GateRole[]; checks: Readonly<Partial<Record<GateRole, string>>>;
  artifact?: "review.md" | "proof.md"; plan: "orchestrator" | "single"; delegate: { parallel: boolean; writers?: number; artifactOwners?: Readonly<Partial<Record<TeamRole, "only" | "default">>> };
  tournament?: { contestant: TeamRole; judge: TeamRole; rounds: number };
};
const CODE_CHECKS: Partial<Record<GateRole, string>> = {
  critic:
    "Review the change for correctness and completeness against the milestone goal and its requirements. REVISE only" +
      " for a requirement the change misses or a likely, harmful bug the change introduces; a defect that HEAD already" +
      " has, or a rare or theoretical edge case, goes under Risk Notes and does not revise. Report each finding with" +
      " file:line, then end with `VERDICT: APPROVE` or `VERDICT: REVISE`.",
  challenger:
    "Write adversarial tests of the change in your scratch directory only, and run them; never edit the code under" +
      " test. FAIL only for a reproducible regression or bug the milestone's change introduced, or a requirement of the" +
      " milestone it violates. A defect that HEAD already has (pre-existing), or an edge case unlikely in this" +
      " project's use (extreme sizes, malformed encodings, platform quirks no requirement names), goes under Risk Notes" +
      " and does not fail. From round 2 on, first re-run the cases that failed in the previous round, then target the" +
      " diff since that round; do not hunt new remote edge cases in code the diff did not touch. Report each failing" +
      " case with the command that reproduces it, then the Risk Notes, then end with `VERDICT: PASS`, or `VERDICT:" +
      " FAIL` when a case of the kind above fails.",
  auditor:
    "Re-run the commands the evidence claims and compare their real output with the claims; make sure the tests" +
      " really ran and were not mocked, skipped or weakened. Judge only the evidence and the integrity mode: FAIL when" +
      " a claimed command does not reproduce its claimed result, a test did not really run or was mocked, skipped or" +
      " weakened, or the work breaks the integrity mode. A behaviour bug or a missing edge case is the critic's and the" +
      " challenger's to judge: list it under Risk Notes, never FAIL for it.",
};
const MATH_CHECKS: Partial<Record<GateRole, string>> = {
  verifier:
    "Check every step of proof.md in order: each follows from the statement's assumptions and the steps before it," +
      " and every computation is right. Search for counterexamples to the statement and to each lemma with scripts in" +
      " your scratch directory only, and run them; never edit proof.md. Report the first step that does not hold, and" +
      " each counterexample with the command that finds it, then end with `VERDICT: PASS` when every step holds and no" +
      " counterexample is found, else `VERDICT: FAIL`.",
  critic:
    "Judge proof.md as a proof of the request's statement: it proves exactly that statement (not a weaker or special" +
      " case), states every assumption, has no gap a reader must fill, and reads clearly. Report each gap with its" +
      " step, then end with `VERDICT: APPROVE` or `VERDICT: REVISE`.",
  auditor:
    "Re-run every computation and script that proof.md and the evidence cite, and compare their real output with the" +
      " claims; a claimed check that was not run, or whose output differs, fails. Judge only that evidence and the" +
      " integrity mode: a wrong step or a gap in the proof is the verifier's and the critic's to judge, so list it" +
      " under Risk Notes, never FAIL for it.",
};
const CODE_TEAM: readonly TeamRole[] = ["explorer", "worker", "critic", "challenger", "auditor"];
export const PATHS: Record<ExecutionPath, PathSpec> = {
  "general": {
    id: "general",
    label: "General (distributed coding)",
    bestFor: "multi-file software work, large-scale refactoring, systems simulation and research",
    signal: "the default",
    roles: CODE_TEAM,
    gates: ["critic", "challenger", "auditor"],
    checks: CODE_CHECKS,
    plan: "orchestrator",
    delegate: { parallel: true }
  },
  "iterative": {
    id: "iterative",
    label: "Iterative coding",
    bestFor: "one self-contained change: a bug fix, a small feature or a contained refactor, which is not decomposed",
    signal: "an explicit ask to keep it small or focused, or one self-contained change",
    roles: CODE_TEAM,
    gates: ["critic", "challenger", "auditor"],
    checks: CODE_CHECKS,
    plan: "single",
    delegate: { parallel: false, writers: 1 }
  },
  "review": {
    id: "review",
    label: "Document Review",
    bestFor: "multi-angle critique and synthesis of papers, RFCs and design docs",
    signal: "a review request: review this paper, critique this design doc",
    roles: ["explorer", "reviewer", "synthesizer", "critic", "auditor"],
    gates: ["critic", "auditor"],
    artifact: "review.md",
    plan: "orchestrator",
    delegate: { parallel: true, artifactOwners: { synthesizer: "only" } },
    checks: {
      critic:
        "Judge review.md as a review of the source document: it covers correctness, clarity, novelty and risks, each" +
          " finding is specific and quotes the text it is about with its location, and nothing important in the document is" +
          " missed. Report each gap, then end with `VERDICT: APPROVE` or `VERDICT: REVISE`.",
      auditor: "Check every claim of review.md against the source document: each quote appears there at the location given, and each finding is supported by the text it cites. Name each claim that does not hold.",
    },
  },
  "math": {
    id: "math",
    label: "Math / Proof",
    bestFor: "mathematical problem solving, formal bounds and theorem proving",
    signal: "a math prompt: prove a theorem, derive or verify a bound",
    roles: ["explorer", "prover", "verifier", "critic", "auditor"],
    gates: ["verifier", "critic", "auditor"],
    checks: MATH_CHECKS,
    artifact: "proof.md",
    plan: "orchestrator",
    delegate: { parallel: true, artifactOwners: { prover: "default" } }
  },
  "math-large": {
    id: "math-large",
    label: "Math / Proof (Large Team)",
    bestFor: "tournaments of provers on hard conjectures and combinatorial search",
    signal: "an explicit scale signal such as use a very large team of agents, after the user confirms its token cost",
    roles: ["prover", "judge", "verifier", "critic", "auditor"],
    gates: ["verifier", "critic", "auditor"],
    checks: MATH_CHECKS,
    artifact: "proof.md",
    plan: "orchestrator",
    delegate: { parallel: true, artifactOwners: { prover: "default" } },
    tournament: { contestant: "prover", judge: "judge", rounds: 3 }
  },
};

/**
 * A judge's ranking: its last `RANKING: a > b > ...` line, which must name every candidate exactly once; anything else
 * (no line, an unknown or missing candidate, a repeat) is undefined: rankings fail closed.
 */
export function parseRanking(text: string | undefined, candidates: readonly string[]): string[] | undefined {
  const line = [...(text ?? "").matchAll(/^[\s>*_`#-]*RANKING\s*:\s*(.+)$/gim)].at(-1)?.[1];
  const ranking = line?.split(">").map((item) => item.replace(/[*_`]/g, "").trim());
  return ranking && ranking.length === candidates.length && new Set(ranking).size === ranking.length && ranking.every((id) => candidates.includes(id)) ? ranking : undefined;
}
/**
 * One tournament round: the candidates the judges' rankings keep, the top half (rounded up) by Borda score (n-1 for a
 * first place down to 0), ties going to the earlier candidate. Undefined without a ranking, or with one that is invalid.
 */
export function tournament(candidates: readonly string[], rankings: readonly (readonly string[] | undefined)[]): string[] | undefined {
  if (!rankings.length || rankings.some((ranking) => !ranking)) return undefined;
  const score = new Map(candidates.map((id) => [id, 0]));
  for (const ranking of rankings as readonly string[][]) ranking.forEach((id, place) => score.set(id, score.get(id)! + candidates.length - 1 - place));
  return [...candidates].sort((a, b) => score.get(b)! - score.get(a)! || candidates.indexOf(a) - candidates.indexOf(b)).slice(0, Math.ceil(candidates.length / 2));
}

export type ProjectBrief = { name: string; objective: string; purpose: Purpose; audience: string; path: ExecutionPath; requirements: Requirement[]; acceptance: string[]; ruledOut: Shortcut[] };

export const NAME = /^[a-z0-9-]{1,48}$/;
const MAX_ITEMS = 20;
const blank = (value: unknown) => typeof value !== "string" || !value.trim();

/** Every problem with a brief, empty when it is valid: a slug name, non-empty text, a known execution path, 1-20 requirements with unique ids R1.. and 1-20 acceptance criteria, known purpose, check kinds and shortcuts. */
export function validateBrief(brief: ProjectBrief): string[] {
  const errors: string[] = [];
  if (typeof brief.name !== "string" || !NAME.test(brief.name)) errors.push(`name must be 1-48 characters of a-z, 0-9 and -, got ${JSON.stringify(brief.name)}`);
  for (const key of ["objective", "audience"] as const) if (blank(brief[key])) errors.push(`${key} must not be empty`);
  if (!PURPOSES.includes(brief.purpose)) errors.push(`purpose must be one of ${PURPOSES.join(", ")}`);
  if (!EXECUTION_PATHS.includes(brief.path)) errors.push(`path must be one of ${EXECUTION_PATHS.join(", ")}, got ${JSON.stringify(brief.path)}`);
  const requirements = Array.isArray(brief.requirements) ? brief.requirements : [];
  if (requirements.length < 1 || requirements.length > MAX_ITEMS) errors.push(`requirements must hold 1-${MAX_ITEMS} items, got ${requirements.length}`);
  const ids = new Set<string>();
  requirements.forEach((requirement, index) => {
    const at = `requirement ${index + 1}`;
    if (typeof requirement?.id !== "string" || !/^R[1-9]\d*$/.test(requirement.id)) errors.push(`${at}: id must be R1, R2, ..., got ${JSON.stringify(requirement?.id)}`);
    else if (ids.has(requirement.id)) errors.push(`${at}: duplicate id ${requirement.id}`);
    else ids.add(requirement.id);
    if (blank(requirement?.text)) errors.push(`${at}: text must not be empty`);
    if (!VERIFY_KINDS.includes(requirement?.verify?.kind)) errors.push(`${at}: verify.kind must be one of ${VERIFY_KINDS.join(", ")}`);
    if (blank(requirement?.verify?.detail)) errors.push(`${at}: verify.detail must not be empty`);
  });
  const acceptance = Array.isArray(brief.acceptance) ? brief.acceptance : [];
  if (acceptance.length < 1 || acceptance.length > MAX_ITEMS) errors.push(`acceptance must hold 1-${MAX_ITEMS} items, got ${acceptance.length}`);
  acceptance.forEach((item, index) => { if (blank(item)) errors.push(`acceptance ${index + 1} must not be empty`); });
  const ruledOut = Array.isArray(brief.ruledOut) ? brief.ruledOut : [];
  for (const shortcut of ruledOut) if (!SHORTCUTS.includes(shortcut)) errors.push(`ruledOut: unknown shortcut ${JSON.stringify(shortcut)}, expected one of ${SHORTCUTS.join(", ")}`);
  if (new Set(ruledOut).size !== ruledOut.length) errors.push("ruledOut must not repeat a shortcut");
  return errors;
}

/** A gate's verdict: the word it ended with (or why it has none) and whether it passes. */
export type Verdict = { verdict: string; pass: boolean };
/**
 * Judges a gate's answer against its accepted pair: the last `VERDICT: X` line wins. It must contain just the status, with optional trailing sentence punctuation.
 */
export function parseVerdict(text: string | undefined, [pass, fail]: readonly [string, string]): Verdict {
  const line = [...(text ?? "").matchAll(/^[ \t>*_`#-]*VERDICT[*_` \t]*:(.*)$/gim)].at(-1)?.[1];
  const word = line?.match(/^[ \t*_`]*([A-Za-z]+)[*_`]*[.!;:]?[*_` \t]*$/)?.[1].toUpperCase();
  return { verdict: word === undefined ? "missing" : word === pass || word === fail ? word : `unknown ${word}`, pass: word === pass };
}

/** The line every gate ends with just before its VERDICT line, which names its blocking findings in one line, so a failed round's reason is not a heading of its output. */
export const SUMMARY_RULE = "Just before your VERDICT line, write one line `SUMMARY: <your blocking findings in one line, or none>`.";
/** A gate's SUMMARY: the last `SUMMARY:` line's text, control characters made spaces and cut to 300 characters; undefined when there is none or it is empty. */
export function parseSummary(text: string | undefined): string | undefined {
  const line = [...(text ?? "").matchAll(/^[\s>*_`#-]*SUMMARY\s*:[*_`]*[ \t]*(.*)$/gim)].at(-1)?.[1].replace(/[\u0000-\u001f\u007f-\u009f]/g, " ").replace(/[*_`\s.:;,]+$/, "").trim();
  return !line ? undefined : line.length > 300 ? `${line.slice(0, 299)}…` : line;
}

/**
 * The last line naming an item must start with an upper-case PASS or FAIL after its ID.
 * Evidence cannot override FAIL or make a contradictory PASS count. Missing or ambiguous statuses are "missing".
 */
export function parseItems(text: string | undefined, ids: readonly string[]): { id: string; verdict: string }[] {
  const lines = (text ?? "").split("\n");
  return ids.map((id) => {
    const label = new RegExp(`^[\\s>*_\`|#-]*${id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}[*_\`\\s]*[:|]`);
    const line = lines.findLast((line) => label.test(line));
    const status = line?.replace(label, "").match(/^[\s*_`]*(PASS|FAIL)[*_`]*(?=$|[\s,|;:]|[.!][*_`]*\s*$)/);
    const evidence = status?.input?.slice(status[0].length).replace(/^\s*[,|;:]?[*_`]*\s*/, "");
    const countOnly = /^\(\d+ tests?,\s*0 FAIL\)\s*$/.test(evidence ?? "");
    const ambiguous = status?.[1] === "PASS" && !countOnly && /\bFAIL\b|^[?/]/.test(evidence ?? "");
    return { id, verdict: ambiguous ? "missing" : status?.[1] ?? "missing" };
  });
}

/** One line of a table cell: pipes escaped, line breaks folded. */
export const cell = (text: string) => text.trim().replace(/\s*\n\s*/g, " ").replace(/\|/g, "\\|");

/** request.md: what the user approves and later phases are held to. */
export function requestMarkdown(brief: ProjectBrief, mode: IntegrityMode): string {
  return [
    `# ${brief.name}`, "",
    `**Objective:** ${brief.objective.trim()}`, "",
    `**Purpose:** ${brief.purpose}`, "",
    `**Audience:** ${brief.audience.trim()}`, "",
    `## Execution path: ${brief.path}`, "",
    `${PATHS[brief.path].label}: ${PATHS[brief.path].bestFor}. Gates: ${PATHS[brief.path].gates.join(", ")}, then the Success Auditor.`, "",
    "## Requirements", "",
    "| ID | Requirement | Check | How |", "| --- | --- | --- | --- |",
    ...brief.requirements.map((requirement) => `| ${requirement.id} | ${cell(requirement.text)} | ${requirement.verify.kind} | ${cell(requirement.verify.detail)} |`), "",
    "## Acceptance criteria", "",
    ...brief.acceptance.map((item) => `- [ ] ${cell(item)}`), "",
    `## Integrity mode: ${mode}`, "",
    MODE_RULES[mode], "",
    "## Ruled-out shortcuts", "",
    ...(brief.ruledOut.length ? brief.ruledOut.map((shortcut) => `- ${shortcut}: ${SHORTCUT_TEXT[shortcut]}`) : ["- none"]), "",
  ].join("\n");
}
