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
  demo: `Demo: flag ${FABRICATION}. In addition, the core logic is written for this project: no copying core logic from open source, no delegating core work to external tools, and no reading test source to reverse-engineer expected behavior. Prebuilt libraries and frameworks are allowed.`,
  benchmark: `Benchmark: flag ${FABRICATION}. In addition, no copying core logic from open source, no delegating core work to external tools, and no reading test source to reverse-engineer expected behavior; and the implementation is fully independent, written from scratch with the language's standard library only, with no prebuilt libraries or frameworks.`,
};

export type Purpose = "demo" | "production" | "eval" | "exploration";
export const PURPOSES: readonly Purpose[] = ["demo", "production", "eval", "exploration"];
export type VerifyKind = "tests" | "benchmark" | "rubric";
export const VERIFY_KINDS: readonly VerifyKind[] = ["tests", "benchmark", "rubric"];
export type Requirement = { id: string; text: string; verify: { kind: VerifyKind; detail: string } };

/** How a project runs, chosen while scoping from the prompt's signals: the team its orchestrator delegates to and the gates its milestones pass. */
export const EXECUTION_PATHS = ["general", "iterative"] as const;
export type ExecutionPath = (typeof EXECUTION_PATHS)[number];
export type TeamRole = "explorer" | "worker" | "critic" | "challenger" | "auditor";
/** What each team role does, as the orchestrator is told. */
export const ROLE_SUMMARY: Record<TeamRole, string> = { explorer: "read-only exploration", worker: "implements its track", critic: "read-only review", challenger: "adversarial tests in its scratch directory", auditor: "re-runs claimed commands" };
export type GateRole = "critic" | "challenger" | "auditor";
/**
 * Each path as the docs describe it (label, what it is best for, the prompt signal that selects it), the roles its
 * orchestrator delegates to, its gate chain in order, who writes the milestones (the orchestrator with project_plan, or
 * the runtime: one milestone M1 covering every requirement), and what one delegated workflow may hold: parallel mode, and
 * at most `writers` tasks that can write to the repository (unbounded when absent).
 */
export type PathSpec = { id: ExecutionPath; label: string; bestFor: string; signal: string; roles: readonly TeamRole[]; gates: readonly GateRole[]; plan: "orchestrator" | "single"; delegate: { parallel: boolean; writers?: number } };
export const PATHS: Record<ExecutionPath, PathSpec> = {
  "general": { id: "general", label: "General (distributed coding)", bestFor: "multi-file software work, large-scale refactoring, systems simulation and research", signal: "the default", roles: ["explorer", "worker", "critic", "challenger", "auditor"], gates: ["critic", "challenger", "auditor"], plan: "orchestrator", delegate: { parallel: true } },
  "iterative": { id: "iterative", label: "Iterative coding", bestFor: "one self-contained change: a bug fix, a small feature or a contained refactor, which is not decomposed", signal: "an explicit ask to keep it small or focused, or one self-contained change", roles: ["explorer", "worker", "critic", "challenger", "auditor"], gates: ["critic", "challenger", "auditor"], plan: "single", delegate: { parallel: false, writers: 1 } },
};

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
 * Judges a gate's answer against its accepted pair: the last `VERDICT: X` line wins, and only `pass` passes. `fail`, an
 * unknown word or no verdict at all (also no answer, as a failed or aborted task leaves) fails: gates fail closed.
 */
export function parseVerdict(text: string | undefined, [pass, fail]: readonly [string, string]): Verdict {
  const word = [...(text ?? "").matchAll(/^[\s>*_`#-]*VERDICT\s*:\s*[*_`]*\s*([A-Za-z]+)/gim)].at(-1)?.[1].toUpperCase();
  return { verdict: word === undefined ? "missing" : word === pass || word === fail ? word : `unknown ${word}`, pass: word === pass };
}

/** Each item's `ID: PASS` or `ID: FAIL` from an audit's per-item lines (the last line naming it wins), `missing` for one it skipped. */
export function parseItems(text: string | undefined, ids: readonly string[]): { id: string; verdict: string }[] {
  const lines = (text ?? "").split("\n");
  return ids.map((id) => ({ id, verdict: lines.map((line) => new RegExp(`^[\\s>*_\`|#-]*${id}\\b[^\\n]*?\\b(PASS|FAIL)\\b`).exec(line)?.[1]).filter(Boolean).at(-1) ?? "missing" }));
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
