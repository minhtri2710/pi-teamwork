import assert from "node:assert/strict";
import test from "node:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { changedPaths, mayWrite, normalizeOwned, ownershipConflicts, porcelainPaths, realPath } from "./ownership.ts";

test("normalizeOwned keeps repo-relative files and directories, and refuses escapes, outside paths and globs", () => {
  assert.deepEqual(normalizeOwned("/repo", ["a.txt", "./src/", "src/x/../y.ts", "/repo/docs/", "a.txt"]), ["a.txt", "src/", "src/y.ts", "docs/"]);
  for (const path of ["../a", "src/../../a", "/etc/passwd", "/repo", ".", "src/*.ts", "a?.txt", "{a,b}", "[ab].ts"]) assert.throws(() => normalizeOwned("/repo", [path]), /owns/, path);
});

test("ownershipConflicts respects the case sensitivity of the target volume", () => {
  const dir = mkdtempSync(join(tmpdir(), "ownership-"));
  try {
    writeFileSync(join(dir, "Probe"), "");
    const clashes = ownershipConflicts(dir, [{ name: "a", owns: ["Config.txt"] }, { name: "b", owns: ["config.txt"] }]);
    const insensitive = existsSync(join(dir, "probe"));
    assert.equal(clashes.length, Number(insensitive));
    const owner = join(dir, "Config.txt"), alias = join(dir, "config.txt");
    assert.equal(mayWrite(alias, [owner], join(dir, "scratch")), insensitive);
    writeFileSync(owner, "");
    assert.equal(mayWrite(alias, [owner], join(dir, "scratch")), insensitive);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("ownershipConflicts names each overlapping pair once, with the paths that overlap", () => {
  assert.deepEqual(ownershipConflicts("/repo", [{ name: "worker-1", owns: ["src/"] }, { name: "worker-2", owns: ["docs/", "src/a.ts"] }, { name: "explorer-3" }, { name: "worker-4", owns: ["b.txt"] }]), [{ a: "worker-1", b: "worker-2", pathA: "src/", pathB: "src/a.ts" }]);
  assert.deepEqual(ownershipConflicts("/repo", [{ name: "a", owns: ["x/"] }, { name: "b", owns: ["x2/a.ts"] }]), []);
});

test("mayWrite allows only the owned paths and the scratch directory", () => {
  const owned = ["/repo/a.txt", "/repo/src/"], scratch = "/repo/.teamwork/scratch/w-1";
  for (const path of ["/repo/a.txt", "/repo/src/x/y.ts", "/repo/.teamwork/scratch/w-1/t.test.ts", "/repo/src/../a.txt"]) assert.equal(mayWrite(path, owned, scratch), true, path);
  for (const path of ["/repo/b.txt", "/repo/a.txt.bak", "/repo/src2/x.ts", "/repo/.teamwork/scratch/w-2/x", "/repo/src/../b.txt"]) assert.equal(mayWrite(path, owned, scratch), false, path);
  assert.equal(mayWrite("/repo/a.txt", [], scratch), false, "no owned paths: only scratch");
});

test("mayWrite compares real paths: a symlink in an owned directory that points outside it is outside, and a symlinked root still matches", () => {
  const root = mkdtempSync(join(tmpdir(), "teamwork-symlink-"));
  try {
    const repo = join(root, "repo"), outside = join(root, "outside");
    mkdirSync(join(repo, "src"), { recursive: true });
    mkdirSync(outside);
    symlinkSync(outside, join(repo, "src", "out"));
    symlinkSync(join(outside, "gone.txt"), join(repo, "src", "dangling.txt"));
    symlinkSync(repo, join(root, "alias"));
    const owned = [join(repo, "src/")], scratch = join(repo, ".teamwork", "scratch", "w-1");
    for (const path of [join(repo, "src", "out", "x.ts"), join(repo, "src", "out", "new", "deep.ts"), join(repo, "src", "dangling.txt")]) assert.equal(mayWrite(path, owned, scratch), false, path);
    for (const path of [join(repo, "src", "a.ts"), join(repo, "src", "new", "b.ts"), join(root, "alias", "src", "a.ts"), join(scratch, "t.ts")]) assert.equal(mayWrite(path, owned, scratch), true, path);
    assert.equal(mayWrite(join(repo, "src", "a.ts"), [join(root, "alias", "src/")], scratch), true, "an owned path given through a link resolves too");
    assert.equal(realPath(join(repo, "src", "out", "new", "deep.ts")), join(realpathSync(outside), "new", "deep.ts"));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("mayWrite follows a link whose target has .. after another link to the file a write changes, existing or not", () => {
  const repo = realpathSync(mkdtempSync(join(tmpdir(), "teamwork-hop-")));
  try {
    mkdirSync(join(repo, ".git", "x"), { recursive: true });
    writeFileSync(join(repo, ".git", "probe"), "marker");
    symlinkSync(join(".git", "x"), join(repo, "dir"));
    const scratch = join(repo, ".teamwork", "scratch", "w-1");
    for (const name of ["probe", "absent"]) {
      const hop = join(repo, `@${name}`);
      symlinkSync(`dir/../${name}`, hop);
      assert.equal(mayWrite(hop, [join(repo, name)], scratch), false, name);
      assert.equal(mayWrite(hop, [join(repo, ".git", name)], scratch), true, name);
      writeFileSync(hop, "X");
      assert.equal(readFileSync(join(repo, ".git", name), "utf8"), "X", "the write went where it was judged");
      assert.equal(existsSync(join(repo, name)), false);
    }
    symlinkSync("loop", join(repo, "loop"));
    assert.equal(realPath(join(repo, "loop", "x")), join(repo, "loop", "x"), "a loop ends");
  } finally { rmSync(repo, { recursive: true, force: true }); }
});

test("porcelainPaths reads a rename's source from the next field, and a rename cut off before its source names only the target", () => {
  assert.deepEqual(porcelainPaths("R  new.txt\0old.txt\0 M a.txt\0?? b.txt\0"), ["new.txt", "old.txt", "a.txt", "b.txt"]);
  assert.deepEqual(porcelainPaths(" M a.txt\0R  new.txt"), ["a.txt", "new.txt"]);
  assert.deepEqual(porcelainPaths(" M a.txt\0C  copy.txt\0"), ["a.txt", "copy.txt"]);
});

test("changedPaths lists every path whose content differs between two dirty sets", () => {
  assert.deepEqual(changedPaths({ "/r/a": "1", "/r/b": "2", "/r/c": "3" }, { "/r/a": "1", "/r/b": "9", "/r/d": "4" }), ["/r/b", "/r/c", "/r/d"]);
  assert.deepEqual(changedPaths({ "/r/a": "1" }, { "/r/a": "1" }), []);
});
