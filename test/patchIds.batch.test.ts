import assert from "node:assert/strict";
import * as fs from "fs";
import * as path from "path";
import test from "node:test";
import { commitFile, createRepo, git, removeRepo } from "./helpers/gitTestRepo";
import { clearPatchIdCache, patchId, patchIds } from "../src/git/commitLog";

test("batched patch-ids match the per-commit path for normal, root, merge, and empty commits", async () => {
  const cwd = createRepo();
  try {
    // Root, normal, merge, and empty-diff commits are the four shapes the audit
    // meets. The batch path must return exactly what `diff-tree` + `patch-id`
    // returns for each, including `undefined` for commits Git gives no patch.
    const root = commitFile(cwd, "root.txt", "root\n", "root");
    const normal = commitFile(cwd, "normal.txt", "normal\n", "normal");

    const branch = git(cwd, ["rev-parse", "--abbrev-ref", "HEAD"]);
    git(cwd, ["checkout", "-qb", "side"]);
    const side = commitFile(cwd, "side.txt", "side\n", "side");
    git(cwd, ["checkout", "-q", branch]);
    const mainSide = commitFile(cwd, "main.txt", "main\n", "main side");
    git(cwd, ["merge", "--no-ff", "-qm", "merge side", "side"]);
    const merge = git(cwd, ["rev-parse", "HEAD"]);
    git(cwd, ["commit", "--allow-empty", "-qm", "empty"]);
    const empty = git(cwd, ["rev-parse", "HEAD"]);

    const hashes = [root, normal, side, mainSide, merge, empty];
    const perCommit = new Map<string, string | undefined>();
    for (const hash of hashes) {
      perCommit.set(hash, await patchId(cwd, hash));
    }

    clearPatchIdCache();
    const batched = await patchIds(cwd, hashes);

    for (const hash of hashes) {
      assert.equal(
        batched.get(hash),
        perCommit.get(hash),
        `batch and per-commit patch-id differ for ${hash}`
      );
    }
    assert.ok(perCommit.get(root), "a root commit must have a patch-id");
    assert.ok(perCommit.get(normal), "a normal commit must have a patch-id");
    assert.equal(perCommit.get(merge), undefined, "a merge commit has no patch-id");
    assert.equal(perCommit.get(empty), undefined, "an empty commit has no patch-id");
  } finally {
    removeRepo(cwd);
    clearPatchIdCache();
  }
});

test("batched patch-ids match the single path for renames, rename+modify, binary, and mode changes", async () => {
  const cwd = createRepo();
  try {
    const root = commitFile(cwd, "root.txt", "root\n", "root");
    commitFile(cwd, "before-rename.txt", "first line\nsecond line\n", "before rename");

    git(cwd, ["mv", "before-rename.txt", "pure-rename.txt"]);
    git(cwd, ["commit", "-qm", "pure rename"]);
    const pureRename = git(cwd, ["rev-parse", "HEAD"]);

    git(cwd, ["mv", "pure-rename.txt", "renamed-and-modified.txt"]);
    fs.appendFileSync(path.join(cwd, "renamed-and-modified.txt"), "third line\n", "utf8");
    git(cwd, ["add", "."]);
    git(cwd, ["commit", "-qm", "rename and modify"]);
    const renameAndModify = git(cwd, ["rev-parse", "HEAD"]);

    // Git's diff-tree disables rename detection by default; `git log` enables it
    // unless `--no-renames` is explicit. These shapes are exactly where the two
    // paths can otherwise disagree.
    fs.writeFileSync(path.join(cwd, "binary.dat"), Buffer.from([0, 1, 2, 0, 255, 10]));
    git(cwd, ["add", "binary.dat"]);
    git(cwd, ["commit", "-qm", "binary change"]);
    const binaryChange = git(cwd, ["rev-parse", "HEAD"]);

    fs.writeFileSync(path.join(cwd, "script.sh"), "#!/bin/sh\nexit 0\n", "utf8");
    git(cwd, ["add", "script.sh"]);
    git(cwd, ["commit", "-qm", "add script"]);
    git(cwd, ["update-index", "--chmod=+x", "script.sh"]);
    git(cwd, ["commit", "-qm", "mode change"]);
    const modeChange = git(cwd, ["rev-parse", "HEAD"]);

    const hashes = [root, pureRename, renameAndModify, binaryChange, modeChange];
    const perCommit = new Map<string, string | undefined>();
    for (const hash of hashes) {
      perCommit.set(hash, await patchId(cwd, hash));
    }
    clearPatchIdCache();
    const batched = await patchIds(cwd, hashes);

    for (const hash of hashes) {
      assert.equal(
        batched.get(hash),
        perCommit.get(hash),
        `batch and per-commit patch-id differ for ${hash}`
      );
    }
    assert.ok(perCommit.get(pureRename), "a pure rename has a patch-id");
  } finally {
    removeRepo(cwd);
    clearPatchIdCache();
  }
});

test("batched patch-ids reuse the per-commit cache without changing answers", async () => {
  const cwd = createRepo();
  try {
    const first = commitFile(cwd, "first.txt", "first\n", "first");
    const second = commitFile(cwd, "second.txt", "second\n", "second");
    clearPatchIdCache();

    const cached = await patchId(cwd, first);
    const batched = await patchIds(cwd, [first, second]);

    assert.equal(batched.get(first), cached, "a cached hash keeps its value");
    assert.ok(batched.get(second), "an uncached hash is still computed");
  } finally {
    removeRepo(cwd);
    clearPatchIdCache();
  }
});
