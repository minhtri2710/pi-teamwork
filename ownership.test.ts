import assert from "node:assert/strict";
import test from "node:test";
import { mayWrite, normalizeOwned, overlaps, ownershipConflicts } from "./ownership.ts";

test("normalizeOwned keeps repo-relative files and directories, and refuses escapes, outside paths and globs", () => {
  assert.deepEqual(normalizeOwned("/repo", ["a.txt", "./src/", "src/x/../y.ts", "/repo/docs/", "a.txt"]), ["a.txt", "src/", "src/y.ts", "docs/"]);
  for (const path of ["../a", "src/../../a", "/etc/passwd", "/repo", ".", "src/*.ts", "a?.txt", "{a,b}", "[ab].ts"]) assert.throws(() => normalizeOwned("/repo", [path]), /owns/, path);
});

test("overlaps is true for the same path or one inside the other, not for a shared prefix", () => {
  assert.equal(overlaps("src/", "src/a.ts"), true);
  assert.equal(overlaps("src/a.ts", "src/"), true);
  assert.equal(overlaps("a.txt", "a.txt"), true);
  assert.equal(overlaps("src", "src/"), true);
  assert.equal(overlaps("src/", "src2/a.ts"), false);
  assert.equal(overlaps("a.txt", "b.txt"), false);
});

test("ownershipConflicts names each overlapping pair once, with the paths that overlap", () => {
  assert.deepEqual(ownershipConflicts([{ name: "worker-1", owns: ["src/"] }, { name: "worker-2", owns: ["docs/", "src/a.ts"] }, { name: "explorer-3" }, { name: "worker-4", owns: ["b.txt"] }]), [{ a: "worker-1", b: "worker-2", pathA: "src/", pathB: "src/a.ts" }]);
  assert.deepEqual(ownershipConflicts([{ name: "a", owns: ["x/"] }, { name: "b", owns: ["y/"] }]), []);
});

test("mayWrite allows only the owned paths and the scratch directory", () => {
  const owned = ["/repo/a.txt", "/repo/src/"], scratch = "/repo/.teamwork/scratch/w-1";
  for (const path of ["/repo/a.txt", "/repo/src/x/y.ts", "/repo/.teamwork/scratch/w-1/t.test.ts", "/repo/src/../a.txt"]) assert.equal(mayWrite(path, owned, scratch), true, path);
  for (const path of ["/repo/b.txt", "/repo/a.txt.bak", "/repo/src2/x.ts", "/repo/.teamwork/scratch/w-2/x", "/repo/src/../b.txt"]) assert.equal(mayWrite(path, owned, scratch), false, path);
  assert.equal(mayWrite("/repo/a.txt", [], scratch), false, "no owned paths: only scratch");
});
