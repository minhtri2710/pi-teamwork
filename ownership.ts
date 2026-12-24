import type { JsonValue } from "@earendil-works/chord/json";
import { defineDoc, defineExtension, hook, ToolResultEntry, ToolTask, type ConversationId, type EntryRecord, type Extension, type ToolDiagnostic, type Tx } from "@earendil-works/pi-durable";
import { readPaths, writtenPath } from "@minhtri2710/pi-durable-shared/tool-paths";
import { bashMayWrite } from "./shell-effects.ts";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, readdirSync, readlinkSync, statSync } from "node:fs";
import { lstat, readFile, readlink } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, parse, relative, resolve, sep } from "node:path";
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
 * A `pi-background` job writes after its call returned, where no check sees it, so a command that may write is refused.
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

/** Every pair of tasks whose effective owned paths overlap, with the first two declared paths that do. */
export function ownershipConflicts(cwd: string, tasks: readonly { name: string; owns?: readonly string[] }[]): { a: string; b: string; pathA: string; pathB: string }[] {
  const resolved = tasks.map((task) => ({ name: task.name, paths: (task.owns ?? []).map((declared) => ({ declared, real: realPath(resolve(cwd, declared)) })) }));
  const conflicts = [];
  for (const [i, one] of resolved.entries()) for (const other of resolved.slice(i + 1)) {
    const hit = one.paths.flatMap((a) => other.paths.filter((b) => within(a.real, b.real) || within(b.real, a.real)).map((b) => ({ pathA: a.declared, pathB: b.declared })))[0];
    if (hit) conflicts.push({ a: one.name, b: other.name, ...hit });
  }
  return conflicts;
}

/**
 * `path` with every symlink resolved as the system opens it, also a dangling one and in the part that does not exist yet:
 * name by name, so a `..` in a link's target leaves the folder reached so far, which `realpathSync` gets wrong after a link.
 */
export function realPath(path: string): string {
  const absolute = resolve(path);
  let real = parse(absolute).root, hops = 0;
  const names = absolute.slice(real.length).split(sep);
  while (names.length) {
    const name = names.shift()!, next = join(real, name);
    let target: string | undefined;
    // Past 40 links the system refuses to open the path: a loop stays as it is.
    if (name && name !== "." && name !== ".." && hops < 40) try { target = readlinkSync(next); hops++; } catch { /* not a link, or missing */ }
    if (target === undefined) { real = next; continue; }
    if (isAbsolute(target)) real = parse(target).root;
    names.unshift(...target.slice(isAbsolute(target) ? real.length : 0).split(sep));
  }
  return real;
}

/** Infer lookup behavior without creating a probe. Stay on the same device when looking at parents. */
function ignoresCase(directory: string): boolean {
  let device: number | undefined;
  for (let dir = directory;; dir = dirname(dir)) {
    try {
      const stat = statSync(dir);
      if (device !== undefined && stat.dev !== device) return false;
      device ??= stat.dev;
      const entries = new Set(readdirSync(dir));
      for (const name of entries) {
        const alternate = name.replace(/[a-zA-Z]/, (letter) => letter === letter.toLowerCase() ? letter.toUpperCase() : letter.toLowerCase());
        if (alternate === name) continue;
        if (entries.has(alternate)) return false;
        const other = lstatSync(join(dir, alternate), { throwIfNoEntry: false });
        const original = lstatSync(join(dir, name), { throwIfNoEntry: false });
        if (original) return other?.ino === original.ino && other?.dev === original.dev;
      }
    } catch (error) {
      if (!["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
    }
    if (dir === dirname(dir)) return false;
  }
}

function within(path: string, parent: string): boolean {
  if (path === parent || path.startsWith(parent.endsWith(sep) ? parent : parent + sep)) return true;
  const root = parse(parent).root;
  if (parse(path).root !== root) return false;
  const names = path.slice(root.length).split(sep), owners = parent.slice(root.length).split(sep);
  if (owners.length > names.length) return false;
  let directory = root;
  for (const [i, name] of owners.entries()) {
    if (name !== names[i] && (name.toLowerCase() !== names[i]!.toLowerCase() || !ignoresCase(directory))) return false;
    directory = join(directory, name);
  }
  return true;
}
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
/** The paths of `git status --porcelain -z` output: `XY path`, and for a rename or copy the source as the next field, when there is one. A nested repository is listed as `dir/` and returned as `dir`, as git diff names it. */
export function porcelainPaths(stdout: string): string[] {
  const fields = stdout.split("\0"), paths: string[] = [];
  for (let i = 0; i < fields.length; i++) {
    if (fields[i].length <= 3) continue;
    paths.push(fields[i].slice(3).replace(/\/$/, ""));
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
const ownershipWarning = (paths: readonly string[]): ToolDiagnostic => ({
  severity: "warn",
  code: OWNERSHIP_CODE,
  message: `Teamwork ownership: this command changed ${paths.join(", ")} outside the paths you own. Revert them or report why.`
});
const FLAGGED = /^Teamwork ownership: this command changed (.*) outside the paths you own\./;
/** The report's note for the ownership warnings among a run's tool results, every path once; undefined without one. */
export function ownershipNote(entries: readonly EntryRecord[]): string | undefined {
  const paths = new Set(entries.flatMap((entry) => ToolResultEntry.is(entry) ? entry.data.diagnostics.flatMap((diagnostic) => diagnostic.code === OWNERSHIP_CODE ? FLAGGED.exec(diagnostic.message)?.[1].split(", ") ?? [] : []) : []));
  return paths.size ? `OWNERSHIP: wrote ${[...paths].join(", ")} outside owns` : undefined;
}

/** True when `path` names an entry, a dangling symlink included, as pi-durable's `exists` counts it. */
const present = (path: string) => { try { lstatSync(path); return true; } catch { return false; } };
/** The path pi-durable's tool `name` changes: `write` the one written, `edit` the first spelling that exists, else the one written. */
const toolPath = (name: string, path: string, cwd: string) => (name === "edit" ? readPaths(path, cwd).find(present) : undefined) ?? writtenPath(path, cwd);

/** Per-conversation limits, written when the worker's conversation is created; a fork keeps its parent's. `owns` unset: unrestricted. `peers`: the absolute owned paths of the workflow's other tasks. */
const Ownership = defineDoc<{ cwd?: string; scratch?: string; owns?: string[]; peers?: string[] } & Record<string, JsonValue>>({
  kind: "teamwork.ownership",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "current",
  initial: () => ({}),
  checkpointWhen: () => false
});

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
        if (call.name !== "edit" && call.name !== "write" && call.name !== "pi-background" && !checked(call)) return undefined;
        const config = await api.snapshot(Ownership, api.conversationId, context);
        if (!config?.owns || !config.cwd || !config.scratch) return undefined;
        if (checked(call)) {
          // The first snapshot wins, so a call that parks or restarts compares with the state before it first ran.
          const before = await dirtySet(config.cwd, context.abortSignal);
          if (before) await api.memo(BEFORE, before, context);
          return undefined;
        }
        if (call.name === "pi-background") {
          const { command } = call.arguments as { command?: unknown };
          if (typeof command === "string" && !bashMayWrite(command)) return undefined;
          return { block: "Blocked by teamwork ownership: this background command may write files after its call returns, where writes outside the paths this task owns cannot be checked. Run it with bash, with a larger timeout if it is long." };
        }
        const raw = (call.arguments as { path?: unknown }).path;
        if (typeof raw !== "string") return undefined;
        const path = toolPath(call.name, raw, config.cwd);
        if (mayWrite(path, config.owns.map((owned) => resolve(config.cwd!, owned)), config.scratch)) return undefined;
        return {
          block: `Blocked by teamwork ownership: ${raw} is outside ${config.owns.length ? `the paths this task owns (${config
            .owns.join(", ")}) and ` : ""}its scratch directory ${config.scratch}. Write only there; report what else needs changing instead.`
        };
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
