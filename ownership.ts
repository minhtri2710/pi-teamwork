import type { JsonValue } from "@earendil-works/chord/json";
import { defineDoc, defineExtension, hook, ToolResultEntry, ToolTask, type ConversationId, type EntryRecord, type Extension, type ToolDiagnostic, type Tx } from "@earendil-works/pi-durable";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, readlinkSync, realpathSync } from "node:fs";
import { lstat, readFile, readlink } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

/**
 * Exclusive file ownership for teamwork tasks. A task's `owns` lists the repo-relative files, and directories written
 * with a trailing `/`, it alone may edit; parallel tasks may not overlap. A durable `beforeTool` hook blocks `edit` and
 * `write` outside them and the task's scratch directory, also when a code-mode script makes the call, since nested
 * calls run the same `ToolTask` hooks. Paths are compared after resolving symlinks, so a link inside an owned directory
 * that points outside it is outside.
 * A model-issued `bash` or `codemode` call is checked after it ran: the git dirty set before and after it, compared, names
 * the paths it changed; one outside the task's owns, its scratch directory and every peer's owns is flagged in the
 * result and in the report, not undone. Git-ignored files and a cwd outside a git work tree are not checked.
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

/** `path` with every symlink resolved, also a dangling one and in the part that does not exist yet: the nearest existing ancestor's real path with the rest appended. */
export function realPath(path: string, hops = 0): string {
  const absolute = resolve(path);
  try { return realpathSync(absolute); } catch { /* missing, dangling or a loop */ }
  try { if (hops < 40 && lstatSync(absolute).isSymbolicLink()) return realPath(resolve(dirname(absolute), readlinkSync(absolute)), hops + 1); } catch { /* missing */ }
  const parent = dirname(absolute);
  return parent === absolute ? absolute : join(realPath(parent, hops), basename(absolute));
}

const within = (path: string, parent: string) => path === parent || path.startsWith(parent.endsWith(sep) ? parent : parent + sep);
/** True when the absolute `path`, symlinks resolved, is inside one of the absolute `owned` paths or inside `scratch`, resolved the same way. */
export const mayWrite = (path: string, owned: readonly string[], scratch: string) => inside(realPath(path), [...owned, scratch]);
/** True when the real path `real` is inside one of `parents`, each resolved to its real path. */
const inside = (real: string, parents: readonly string[]) => parents.some((parent) => within(real, realPath(parent)));

const execFileAsync = promisify(execFile);
const OWNERSHIP_GIT_TIMEOUT_MS = 30_000;
const git = (args: readonly string[], options?: { maxBuffer?: number; signal?: AbortSignal }) =>
  execFileAsync("git", args, { encoding: "utf8", timeout: OWNERSHIP_GIT_TIMEOUT_MS, ...options });
/** A path's content as a short hash: a file's bytes, a link's target, `d` for a directory (a submodule), `-` when gone. */
async function contentHash(path: string): Promise<string> {
  try {
    const stat = await lstat(path);
    const data = stat.isSymbolicLink() ? `l:${await readlink(path)}` : stat.isFile() ? await readFile(path) : "d";
    return createHash("sha1").update(data).digest("hex").slice(0, 16);
  } catch { return "-"; }
}
/** The paths of `git status --porcelain -z` output: `XY path`, and for a rename or copy the source as the next field, when there is one. */
export function porcelainPaths(stdout: string): string[] {
  const fields = stdout.split("\0"), paths: string[] = [];
  for (let i = 0; i < fields.length; i++) {
    if (fields[i].length <= 3) continue;
    paths.push(fields[i].slice(3));
    if (/[RC]/.test(fields[i].slice(0, 2)) && fields[i + 1]) paths.push(fields[++i]);
  }
  return paths;
}
/** The paths `git status` lists in `cwd`'s work tree, absolute and real, each with its content hash; undefined outside a git work tree. */
export async function dirtySet(cwd: string, signal?: AbortSignal): Promise<Record<string, string> | undefined> {
  let top: string;
  try { top = realPath((await git(["-C", cwd, "rev-parse", "--show-toplevel"], { signal })).stdout.trim()); } catch { return undefined; }
  const { stdout } = await git(["--no-optional-locks", "-C", top, "status", "--porcelain", "-uall", "-z"], { maxBuffer: 64 * 1024 * 1024, signal });
  const paths = porcelainPaths(stdout);
  const set: Record<string, string> = {};
  await Promise.all(paths.map(async (path) => { set[join(top, path)] = await contentHash(join(top, path)); }));
  return set;
}
/** The paths whose content differs between two dirty sets, sorted: changed, created, deleted or reverted. */
export const changedPaths = (before: Readonly<Record<string, string>>, after: Readonly<Record<string, string>>) => [...new Set([...Object.keys(before), ...Object.keys(after)])].filter((path) => before[path] !== after[path]).sort();

/** The diagnostic code of a checked call that changed paths outside the task's owns. */
export const OWNERSHIP_CODE = "teamwork_ownership";
const ownershipWarning = (paths: readonly string[]): ToolDiagnostic => ({ severity: "warn", code: OWNERSHIP_CODE, message: `Teamwork ownership: this command changed ${paths.join(", ")} outside the paths you own. Revert them or report why.` });
const FLAGGED = /^Teamwork ownership: this command changed (.*) outside the paths you own\./;
/** The report's note for the ownership warnings among a run's tool results, every path once; undefined without one. */
export function ownershipNote(entries: readonly EntryRecord[]): string | undefined {
  const paths = new Set(entries.flatMap((entry) => ToolResultEntry.is(entry) ? entry.data.diagnostics.flatMap((diagnostic) => diagnostic.code === OWNERSHIP_CODE ? FLAGGED.exec(diagnostic.message)?.[1].split(", ") ?? [] : []) : []));
  return paths.size ? `OWNERSHIP: wrote ${[...paths].join(", ")} outside owns` : undefined;
}

/** Resolves a tool's path argument as pi-durable's `edit` and `write` do: a leading `@`, `~` and `file://` included. */
function toolPath(cwd: string, path: string): string {
  let normalized = path.replace(/[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g, " ").replace(/^@/, "");
  if (normalized === "~") normalized = homedir();
  else if (normalized.startsWith("~/")) normalized = join(homedir(), normalized.slice(2));
  else if (normalized.startsWith("file://")) { try { normalized = fileURLToPath(normalized); } catch { /* an ordinary path, as the tools keep it */ } }
  return resolve(cwd, normalized);
}

/** Per-conversation limits, written when the worker's conversation is created; a fork keeps its parent's. `owns` unset: unrestricted. `peers`: the absolute owned paths of the workflow's other tasks. */
const Ownership = defineDoc<{ cwd?: string; scratch?: string; owns?: string[]; peers?: string[] } & Record<string, JsonValue>>({ kind: "teamwork.ownership", version: 1, scope: "conversation", history: "latest", fork: "current", initial: () => ({}), checkpointWhen: () => false });

export type OwnershipConfig = { cwd: string; scratch: string; owns?: readonly string[]; peers?: readonly string[] };
/** For `createConversation()`'s `init`: `owns` repo-relative to `cwd`, `[]` allows only the scratch directory; `peers` absolute. */
export function ownershipInit(config: OwnershipConfig) {
  return async (tx: Tx, conversationId: ConversationId) => {
    const doc = await tx.doc(Ownership, conversationId);
    doc.cwd = config.cwd;
    doc.scratch = config.scratch;
    if (config.owns) doc.owns = [...config.owns]; else delete doc.owns;
    if (config.peers?.length) doc.peers = [...config.peers]; else delete doc.peers;
  };
}

/** The task-scoped memo the dirty set before a checked call is kept in, until its result is settled. */
const BEFORE = "teamwork.ownership.before";
/** Model-issued calls whose writes are checked after they ran; a nested `bash` is checked with the script that made it. */
const checked = (call: { name: string; parent?: unknown }) => (call.name === "bash" || call.name === "codemode") && !call.parent;

export function createOwnershipExtension(): Extension {
  return defineExtension({
    name: "teamwork.ownership",
    hooks: [hook(ToolTask, {
      beforeTool: async (call, api, context) => {
        if (call.name !== "edit" && call.name !== "write" && !checked(call)) return undefined;
        const config = await api.snapshot(Ownership, api.conversationId, context);
        if (!config?.owns || !config.cwd || !config.scratch) return undefined;
        if (checked(call)) {
          // The first snapshot wins, so a call that parks or restarts compares with the state before it first ran.
          const before = await dirtySet(config.cwd, context.abortSignal);
          if (before) await api.memo(BEFORE, before, context);
          return undefined;
        }
        const raw = (call.arguments as { path?: unknown }).path;
        if (typeof raw !== "string") return undefined;
        const path = toolPath(config.cwd, raw);
        if (mayWrite(path, config.owns.map((owned) => resolve(config.cwd!, owned)), config.scratch)) return undefined;
        return { block: `Blocked by teamwork ownership: ${raw} is outside ${config.owns.length ? `the paths this task owns (${config.owns.join(", ")}) and ` : ""}its scratch directory ${config.scratch}. Write only there; report what else needs changing instead.` };
      },
      afterTool: async (call, result, api, context) => {
        if (!checked(call)) return undefined;
        const before = await api.memo<Record<string, string>>(BEFORE, context);
        const config = await api.snapshot(Ownership, api.conversationId, context);
        if (!before || !config?.owns || !config.cwd || !config.scratch) return undefined;
        const after = await dirtySet(config.cwd, context.abortSignal);
        if (!after) return undefined;
        // A peer's owned paths are its own writes, made meanwhile in the shared directory: not this task's.
        const allowed = [...config.owns.map((owned) => resolve(config.cwd!, owned)), ...(config.peers ?? [])];
        // A changed path is the entry itself: a symlink that changed is not followed to where it points.
        const outside = changedPaths(before, after).filter((path) => !inside(join(realPath(dirname(path)), basename(path)), [...allowed, config.scratch!]));
        if (!outside.length) return undefined;
        const base = realPath(config.cwd);
        return { ...result, diagnostics: [...(result.diagnostics ?? []), ownershipWarning(outside.map((path) => relative(base, path) || path))] };
      },
    })],
  });
}
