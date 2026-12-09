import type { JsonValue } from "@earendil-works/chord/json";
import { defineDoc, defineExtension, hook, ToolTask, type ConversationId, type Extension, type Tx } from "@earendil-works/pi-durable";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Exclusive file ownership for teamwork tasks. A task's `owns` lists the repo-relative files, and directories written
 * with a trailing `/`, it alone may edit; parallel tasks may not overlap. A durable `beforeTool` hook blocks `edit` and
 * `write` outside them and the task's scratch directory, also when a code-mode script makes the call, since nested
 * calls run the same `ToolTask` hooks.
 * shortcut: `bash` is not enforced, as a command's writes cannot be told from its text; the instructions name the
 * owned paths, and the critic and auditor roles check the result.
 * shortcut: paths are compared as written, after resolving `.` and `..`; a symlink inside an owned directory can point elsewhere.
 */

const GLOB = /[*?[\]{}]/;
/** `paths` as owned paths relative to `cwd`, a directory keeping its trailing `/`; refuses globs and paths that leave `cwd`. */
export function normalizeOwned(cwd: string, paths: readonly string[]): string[] {
  return [...new Set(paths.map((path) => {
    if (GLOB.test(path)) throw new Error(`owns takes paths, not globs: ${path}`);
    const inside = relative(resolve(cwd), resolve(cwd, path));
    if (!inside || inside === ".." || inside.startsWith(`..${sep}`) || isAbsolute(inside)) throw new Error(`owns must name a file or directory inside ${cwd}: ${path}`);
    return `${inside.split(sep).join("/")}${/[\\/]$/.test(path) ? "/" : ""}`;
  }))];
}

const bare = (path: string) => path.replace(/\/$/, "");
/** True when the two owned paths are the same or one lies inside the other. */
export function overlaps(a: string, b: string): boolean {
  const x = bare(a), y = bare(b);
  return x === y || y.startsWith(`${x}/`) || x.startsWith(`${y}/`);
}

/** Every pair of tasks whose owned paths overlap, with the first two paths that do. */
export function ownershipConflicts(tasks: readonly { name: string; owns?: readonly string[] }[]): { a: string; b: string; pathA: string; pathB: string }[] {
  const conflicts = [];
  for (const [i, one] of tasks.entries()) for (const other of tasks.slice(i + 1)) {
    const hit = (one.owns ?? []).flatMap((pathA) => (other.owns ?? []).filter((pathB) => overlaps(pathA, pathB)).map((pathB) => ({ pathA, pathB })))[0];
    if (hit) conflicts.push({ a: one.name, b: other.name, ...hit });
  }
  return conflicts;
}

const within = (path: string, parent: string) => path === parent || path.startsWith(parent.endsWith(sep) ? parent : parent + sep);
/** True when the absolute `path` is inside one of the absolute `owned` paths or inside `scratch`. */
export const mayWrite = (path: string, owned: readonly string[], scratch: string) => [...owned, scratch].some((parent) => within(resolve(path), resolve(parent)));

/** Resolves a tool's path argument as pi-durable's `edit` and `write` do: a leading `@`, `~` and `file://` included. */
function toolPath(cwd: string, path: string): string {
  let normalized = path.replace(/[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g, " ").replace(/^@/, "");
  if (normalized === "~") normalized = homedir();
  else if (normalized.startsWith("~/")) normalized = join(homedir(), normalized.slice(2));
  else if (normalized.startsWith("file://")) { try { normalized = fileURLToPath(normalized); } catch { /* an ordinary path, as the tools keep it */ } }
  return resolve(cwd, normalized);
}

/** Per-conversation limits, written when the worker's conversation is created; a fork keeps its parent's. `owns` unset: unrestricted. */
const Ownership = defineDoc<{ cwd?: string; scratch?: string; owns?: string[] } & Record<string, JsonValue>>({ kind: "teamwork.ownership", version: 1, scope: "conversation", history: "latest", fork: "current", initial: () => ({}), checkpointWhen: () => false });

export type OwnershipConfig = { cwd: string; scratch: string; owns?: readonly string[] };
/** For `createConversation()`'s `init`: `owns` repo-relative to `cwd`; `[]` allows only the scratch directory. */
export function ownershipInit(config: OwnershipConfig) {
  return async (tx: Tx, conversationId: ConversationId) => {
    const doc = await tx.doc(Ownership, conversationId);
    doc.cwd = config.cwd;
    doc.scratch = config.scratch;
    if (config.owns) doc.owns = [...config.owns]; else delete doc.owns;
  };
}

export function createOwnershipExtension(): Extension {
  return defineExtension({
    name: "teamwork.ownership",
    hooks: [hook(ToolTask, {
      beforeTool: async (call, api, context) => {
        if (call.name !== "edit" && call.name !== "write") return undefined;
        const config = await api.snapshot(Ownership, api.conversationId, context);
        if (!config?.owns || !config.cwd || !config.scratch) return undefined;
        const raw = (call.arguments as { path?: unknown }).path;
        if (typeof raw !== "string") return undefined;
        const path = toolPath(config.cwd, raw);
        if (mayWrite(path, config.owns.map((owned) => resolve(config.cwd!, owned)), config.scratch)) return undefined;
        return { block: `Blocked by teamwork ownership: ${raw} is outside ${config.owns.length ? `the paths this task owns (${config.owns.join(", ")}) and ` : ""}its scratch directory ${config.scratch}. Write only there; report what else needs changing instead.` };
      },
    })],
  });
}
