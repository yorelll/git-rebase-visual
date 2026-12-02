import assert from "node:assert/strict";
import test from "node:test";
import * as fs from "fs";
import * as path from "path";
import { createExtensionContext, installVscodeStub, resetStub, stub } from "./helpers/vscodeStub";

installVscodeStub();

const { RebaseViewProvider } = require("../src/ui/rebaseViewProvider") as typeof import("../src/ui/rebaseViewProvider");
const { LockStore } = require("../src/lock/lockStore") as typeof import("../src/lock/lockStore");
const { createGitContentRequestStore } = require("../src/ui/gitDiffRequestState") as typeof import("../src/ui/gitDiffRequestState");
const { createGeneratedDiffSnapshotStore } = require("../src/ui/generatedDiffDocument") as typeof import("../src/ui/generatedDiffDocument");
const { isRebaseInProgress, rebaseStoppedSha } =
  require("../src/git/commitLog") as typeof import("../src/git/commitLog");
const { reconcilePendingExtract } =
  require("../src/git/pendingRecovery") as typeof import("../src/git/pendingRecovery");
const { commitFile, createRepo, git, gitExit, removeRepo } =
  require("./helpers/gitTestRepo") as typeof import("./helpers/gitTestRepo");

const PENDING_EXTRACT_KEY = "gitRebaseVisual.pendingExtract";

interface Harness {
  cwd: string;
  ctx: ReturnType<typeof createExtensionContext>;
  provider: InstanceType<typeof RebaseViewProvider>;
}

/**
 * A provider wired to the real temp repository. The production class is used
 * (not a reimplementation), so the test exercises the actual Git sequence and
 * the actual pending-recovery bookkeeping.
 */
function createHarness(t: { after: (fn: () => Promise<void> | void) => void }): Harness {
  resetStub();
  const cwd = createRepo();
  stub.workspaceFolders = [{ uri: { fsPath: cwd } }];
  stub.config = { "gitRebaseVisual.commitRange": "all" };
  const ctx = createExtensionContext();
  const provider = new RebaseViewProvider(
    ctx as any,
    new LockStore(ctx.globalState as any),
    createGitContentRequestStore(),
    createGeneratedDiffSnapshotStore()
  );
  // Info toasts go through the webview sink, which has no view in a unit test.
  // Route them into the same capture the warning/info messages use, so a test
  // can assert on what the user would actually be told.
  (provider as any).postInlineToast = (message: string) => {
    stub.messages.push({ level: "info", text: message, items: [] });
  };
  t.after(async () => {
    // Let any recovery pass finish writing before the temp repo is deleted;
    // Windows refuses to unlink a directory a live Git child still holds.
    await (provider as any).recoveryPass?.catch?.(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 50));
    try {
      removeRepo(cwd);
    } catch {
      // A leftover temp dir is not a test failure.
    }
  });
  return { cwd, ctx, provider };
}

/** Refreshes the provider so its real commit snapshot validates the action. */
async function revert(
  harness: Harness,
  hash: string,
  action: "revertToWorktree" | "revertToIndex"
): Promise<void> {
  await (harness.provider as any).refresh();
  await (harness.provider as any).onMessage({ type: action, hash, source: "test" });
  // A completed mutation starts a deferred refresh; let it settle so recovery
  // writes are finished before assertions and temp-dir cleanup.
  await (harness.provider as any).refresh();
}

function pendingExtract(harness: Harness): any {
  const map = harness.ctx.workspaceState.get<Record<string, any>>(PENDING_EXTRACT_KEY, {}) ?? {};
  const key = Object.keys(map)[0];
  return key ? map[key] : undefined;
}

function stashSubjects(cwd: string): string[] {
  return git(cwd, ["stash", "list", "--format=%s"]).split("\n").filter(Boolean);
}

function status(cwd: string): string {
  return git(cwd, ["status", "--porcelain"]).replace(/\r\n/g, "\n");
}

function file(cwd: string, name: string): string {
  return fs.readFileSync(path.join(cwd, name), "utf8").replace(/\r\n/g, "\n");
}

function setupThreeCommits(cwd: string): { base: string; target: string; later: string } {
  const base = commitFile(cwd, "base.txt", "base\n", "base");
  const target = commitFile(cwd, "target.txt", "target\n", "target");
  const later = commitFile(cwd, "later.txt", "later\n", "later");
  return { base, target, later };
}

test("a middle commit reverts into the worktree, unstaged, while later commits are replayed", async (t) => {
  const harness = createHarness(t);
  const { cwd } = harness;
  const { base, target, later } = setupThreeCommits(cwd);
  stub.choice = "回退";

  await revert(harness, target, "revertToWorktree");

  assert.equal(await isRebaseInProgress(cwd), false, "the rebase completed");
  assert.equal(gitExit(cwd, ["merge-base", "--is-ancestor", target, "HEAD"]), 1, "the target is no longer in history");
  assert.equal(git(cwd, ["rev-parse", "HEAD^"]), base, "the ancestor before the target is untouched");
  assert.equal(git(cwd, ["log", "--format=%s"]).split("\n").join("|"), "later|base", "only the target was removed");
  assert.notEqual(git(cwd, ["rev-parse", "HEAD"]), later, "the later commit was replayed under a new hash");
  assert.equal(file(cwd, "target.txt"), "target\n", "the target's content is back on disk");
  assert.equal(status(cwd), "?? target.txt", "the content is unstaged/untracked, and nothing else is dirty");
  assert.equal(git(cwd, ["diff", "--cached", "--name-only"]), "", "nothing is staged in worktree mode");
  assert.deepEqual(stashSubjects(cwd), [], "the extension removed its own snapshot after verifying it");
  assert.ok(
    stub.messages.some((entry) => entry.level === "info" && entry.text.includes("内容已回退到工作区")),
    "the success message states where the content went"
  );
  assert.ok(
    stub.messages.some((entry) =>
      entry.level === "info" && entry.text.includes(`原 commit ${target.slice(0, 7)} 已不在分支历史中`)
    ),
    "the success message does not pretend the old hash still exists"
  );
});

test("a middle commit reverts into the index and appears under Changes to be committed", async (t) => {
  const harness = createHarness(t);
  const { cwd } = harness;
  const { target } = setupThreeCommits(cwd);
  stub.choice = "回退";

  await revert(harness, target, "revertToIndex");

  assert.equal(await isRebaseInProgress(cwd), false);
  assert.equal(gitExit(cwd, ["merge-base", "--is-ancestor", target, "HEAD"]), 1, "the target is gone");
  assert.equal(file(cwd, "target.txt"), "target\n");
  assert.equal(status(cwd), "A  target.txt", "Git reports the content as staged");
  assert.equal(git(cwd, ["diff", "--cached", "--name-only"]), "target.txt", "the index owns the change");
  assert.equal(git(cwd, ["diff", "--name-only"]), "", "the worktree has no unstaged counterpart");
  assert.deepEqual(stashSubjects(cwd), [], "the snapshot entry was cleaned up");
  assert.ok(stub.messages.some((entry) => entry.level === "info" && entry.text.includes("内容已回退到暂存区")));
});

test("a tip commit reverts without needing to replay anything", async (t) => {
  const harness = createHarness(t);
  const { cwd } = harness;
  const base = commitFile(cwd, "base.txt", "base\n", "base");
  const tip = commitFile(cwd, "tip.txt", "tip\n", "tip");
  stub.choice = "回退";

  await revert(harness, tip, "revertToWorktree");

  assert.equal(await isRebaseInProgress(cwd), false);
  assert.equal(git(cwd, ["rev-parse", "HEAD"]), base, "the branch is back at the predecessor");
  assert.equal(gitExit(cwd, ["merge-base", "--is-ancestor", tip, "HEAD"]), 1);
  assert.equal(file(cwd, "tip.txt"), "tip\n");
  assert.equal(status(cwd), "?? tip.txt");
  assert.deepEqual(stashSubjects(cwd), []);
  assert.ok(
    stub.messages.some((entry) =>
      entry.level === "info" && entry.text.includes("没有后续 commit 需要重放")
    ),
    "the success message does not claim descendants were replayed when there were none"
  );
});

test("a root commit reverts and its descendants are replayed as a new root", async (t) => {
  const harness = createHarness(t);
  const { cwd } = harness;
  const root = commitFile(cwd, "root.txt", "root\n", "root");
  const child = commitFile(cwd, "child.txt", "child\n", "child");
  stub.choice = "回退";

  await revert(harness, root, "revertToWorktree");

  assert.equal(await isRebaseInProgress(cwd), false);
  assert.equal(gitExit(cwd, ["merge-base", "--is-ancestor", root, "HEAD"]), 1, "the root is gone");
  assert.equal(git(cwd, ["log", "--format=%s"]), "child", "only the descendant remains");
  assert.notEqual(git(cwd, ["rev-parse", "HEAD"]), child, "the descendant was replayed");
  assert.equal(
    git(cwd, ["rev-list", "--max-parents=0", "HEAD"]),
    git(cwd, ["rev-parse", "HEAD"]),
    "the replayed descendant is a root"
  );
  assert.equal(file(cwd, "root.txt"), "root\n", "root content is back");
  assert.equal(file(cwd, "child.txt"), "child\n", "the replayed descendant still owns its file");
  assert.equal(status(cwd), "?? root.txt", "root content is untracked and nothing else is dirty");
  assert.deepEqual(stashSubjects(cwd), []);
});

test("reverting the sole root commit leaves an empty root commit, matching git rebase --root drop", async (t) => {
  const harness = createHarness(t);
  const { cwd } = harness;
  const root = commitFile(cwd, "root.txt", "root\n", "root");
  stub.choice = "回退";

  await revert(harness, root, "revertToWorktree");

  assert.equal(await isRebaseInProgress(cwd), false);
  assert.equal(git(cwd, ["rev-list", "--count", "HEAD"]), "1", "Git keeps one empty root commit");
  assert.equal(git(cwd, ["log", "--format=%s"]), "", "that commit has no message");
  assert.equal(git(cwd, ["ls-tree", "--name-only", "HEAD"]), "", "that commit has an empty tree");
  assert.equal(file(cwd, "root.txt"), "root\n");
  assert.equal(status(cwd), "?? root.txt");
  assert.deepEqual(stashSubjects(cwd), []);
  assert.ok(
    stub.messages.some((message) =>
      message.level === "info" && message.text.includes("历史中会保留一个空的 root commit 作为占位")
    ),
    "the success message explains the placeholder root instead of leaving it as a surprise"
  );
});

test("a replay conflict keeps the extract snapshot and warns instead of losing content", async (t) => {
  const harness = createHarness(t);
  const { cwd } = harness;
  commitFile(cwd, "shared.txt", "base\n", "base");
  const target = commitFile(cwd, "shared.txt", "target\n", "target");
  const later = commitFile(cwd, "shared.txt", "later\n", "later");
  stub.choice = "回退";

  await revert(harness, target, "revertToWorktree");

  assert.equal(await isRebaseInProgress(cwd), true, "the replay paused on a real conflict");
  assert.equal(await rebaseStoppedSha(cwd), later, "the conflicting descendant is the stopped commit");
  assert.notEqual(await rebaseStoppedSha(cwd), target, "the target itself was already skipped");
  const subjects = stashSubjects(cwd);
  assert.equal(subjects.length, 1, "exactly one recovery snapshot remains");
  assert.match(subjects[0], /git-rebase-visual extract/, "it is the extension's extract entry");
  assert.match(
    subjects[0],
    new RegExp(`extract ${target.slice(0, 12)}`),
    "the stash subject names the target commit, so even an orphaned entry is identifiable"
  );
  const records = harness.ctx.workspaceState.get<Record<string, any>>(PENDING_EXTRACT_KEY, {}) ?? {};
  assert.equal(Object.keys(records).length, 1, "the conflict leaves exactly one pending extract record");
  const record = pendingExtract(harness);
  assert.ok(record?.changeStash, "the pending extract record is persisted");
  assert.equal(record.targetHash, target);
  assert.ok(
    stub.messages.some((entry) =>
      entry.level === "warn" &&
      entry.text.includes("重放后续 commit 时发生冲突") &&
      entry.text.includes("回退内容保存在")
    ),
    "the user is told what conflicted and where the content is"
  );
  assert.match(status(cwd), /^UU shared\.txt$/m, "the conflict is a real unmerged path");

  // Abort must restore the original history and retire the now-redundant
  // extract entry, because the target commit is back in HEAD.
  stub.choice = "Abort";
  await (harness.provider as any).refresh();
  await (harness.provider as any).onMessage({ type: "abortRebase", source: "test" });
  assert.equal(await isRebaseInProgress(cwd), false, "Abort ended the rebase");
  assert.equal(await rebaseStoppedSha(cwd), undefined);
  assert.equal(gitExit(cwd, ["merge-base", "--is-ancestor", target, "HEAD"]), 0, "the target is back in history");
  assert.equal(git(cwd, ["rev-parse", "HEAD"]), later, "the original tip is restored");
  assert.equal(file(cwd, "shared.txt"), "later\n", "the worktree matches the restored tip");
  assert.equal(status(cwd), "", "Abort leaves no conflicted or dirty paths behind");
  assert.deepEqual(stashSubjects(cwd), [], "the redundant extract snapshot was removed");
  assert.equal(pendingExtract(harness), undefined, "the pending extract record was cleared");
});

test("Skip on the conflicting descendant ends the replay and restores the extract", async (t) => {
  const harness = createHarness(t);
  const { cwd } = harness;
  commitFile(cwd, "shared.txt", "base\n", "base");
  const target = commitFile(cwd, "shared.txt", "target\n", "target");
  const later = commitFile(cwd, "shared.txt", "later\n", "later");
  stub.choice = "回退";

  await revert(harness, target, "revertToWorktree");
  assert.equal(await isRebaseInProgress(cwd), true, "the replay is paused on the descendant");

  // Skipping the only conflicted descendant ends the rebase. The terminal
  // bookkeeping must run here, exactly as it does after Continue: apply the
  // user's autostash, apply the extract snapshot, and complete the Undo record.
  stub.choice = "丢弃 patch 并 Skip";
  await (harness.provider as any).refresh();
  await (harness.provider as any).onMessage({ type: "skipRebase", source: "test" });
  await (harness.provider as any).refresh();

  assert.equal(await isRebaseInProgress(cwd), false, "Skip ended the rebase");
  assert.equal(gitExit(cwd, ["merge-base", "--is-ancestor", target, "HEAD"]), 1, "the target stays removed");
  assert.equal(gitExit(cwd, ["merge-base", "--is-ancestor", later, "HEAD"]), 1, "the skipped patch is gone");
  assert.equal(file(cwd, "shared.txt"), "target\n", "the extract content is restored");
  assert.equal(git(cwd, ["diff", "--name-only"]), "shared.txt", "the restored content is unstaged");
  assert.equal(git(cwd, ["diff", "--cached", "--name-only"]), "", "the restored content is not staged");
  assert.deepEqual(stashSubjects(cwd), [], "the extract entry was verified and removed");
  assert.equal(pendingExtract(harness), undefined, "the pending extract record was cleared");
  assert.equal(
    // The journal records the repository as Git reports it (forward slashes on
    // Windows); ask without a repository filter to avoid a path-shape mismatch.
    (harness.provider as any).undo.latestCompleted()?.status,
    "completed",
    "the Undo checkpoint is no longer pending"
  );
});

test("a paused rebase keeps the extract even when the target is still an ancestor", async (t) => {
  // Crash window: the record is persisted just before `rebase --skip`. On the
  // next start HEAD is still the target edit stop, but the extraction has not
  // happened. Ancestry alone would call this an abort and delete the snapshot;
  // a manual Skip would then drop the target content with no recovery copy.
  const cwd = createRepo();
  t.after(() => {
    try {
      removeRepo(cwd);
    } catch {
      // A leftover temp dir is not a test failure.
    }
  });
  commitFile(cwd, "shared.txt", "base\n", "base");
  const target = commitFile(cwd, "shared.txt", "target\n", "target");
  fs.writeFileSync(path.join(cwd, "shared.txt"), "extracted\n", "utf8");
  git(cwd, ["stash", "push", "-u", "-m", "extract"]);
  const changeStash = git(cwd, ["rev-parse", "stash@{0}"]);
  // `isRebaseInProgress` only needs the state directory to exist. The point of
  // this fixture is the order of the two decisions, not a real replay.
  fs.mkdirSync(path.join(cwd, ".git", "rebase-merge"), { recursive: true });

  const outcome = await reconcilePendingExtract(cwd, { changeStash, targetHash: target });

  assert.equal(outcome.kind, "pending", "the live rebase defers recovery");
  assert.match(
    outcome.kind === "pending" ? outcome.reason : "",
    /变基仍在进行/,
    "the reason explains that the rebase must finish first"
  );
  assert.equal(git(cwd, ["rev-parse", "stash@{0}"]), changeStash, "the only snapshot is retained");
});

test("a crash after stash creation is recovered by adopting the labelled entry", async (t) => {
  const harness = createHarness(t);
  const { cwd, ctx } = harness;
  commitFile(cwd, "base.txt", "base\n", "base");
  const target = commitFile(cwd, "target.txt", "target\n", "target");
  // Simulate the interrupted transaction: the target has already been skipped,
  // and the only recovery copy is a stash created under the intent's label.
  git(cwd, ["reset", "--hard", "HEAD^"]);
  fs.writeFileSync(path.join(cwd, "target.txt"), "target\n", "utf8");
  const label = `git-rebase-visual extract ${target.slice(0, 12)} crashfixture`;
  git(cwd, ["stash", "push", "-u", "-m", label]);

  await (harness.provider as any).refresh();
  const root = (harness.provider as any).root as string;
  const map = ctx.workspaceState.get<Record<string, any>>(PENDING_EXTRACT_KEY, {}) ?? {};
  map[root] = { changeStash: "", targetHash: target, label };
  await ctx.workspaceState.update(PENDING_EXTRACT_KEY, map);

  const outcome = await (harness.provider as any).recoverPendingExtract(cwd, root);

  assert.equal(outcome, "restored", "the intent is adopted and the labelled stash is applied");
  assert.equal(file(cwd, "target.txt"), "target\n", "the extracted content is back");
  assert.equal(status(cwd), "?? target.txt", "the adopted content is untracked");
  assert.deepEqual(stashSubjects(cwd), [], "the adopted stash was consumed");
  assert.equal(pendingExtract(harness), undefined, "the completed intent record was cleared");
});

test("background recovery adopts the labelled stash while the rebase is paused", async (t) => {
  const harness = createHarness(t);
  const { cwd, ctx } = harness;
  commitFile(cwd, "shared.txt", "base\n", "base");
  const target = commitFile(cwd, "shared.txt", "target\n", "target");
  commitFile(cwd, "shared.txt", "later\n", "later");
  stub.choice = "回退";

  await revert(harness, target, "revertToWorktree");
  assert.equal(await isRebaseInProgress(cwd), true, "the replay is paused on the descendant");
  const original = pendingExtract(harness);
  assert.ok(original?.changeStash && original.label, "the normal path persisted the stash sha and label");

  const root = (harness.provider as any).root as string;
  const map = ctx.workspaceState.get<Record<string, any>>(PENDING_EXTRACT_KEY, {}) ?? {};
  map[root] = { changeStash: "", targetHash: target, label: original.label };
  await ctx.workspaceState.update(PENDING_EXTRACT_KEY, map);

  await (harness.provider as any).reconcilePendingState(root);

  const kept = pendingExtract(harness);
  assert.ok(kept, "the background pass keeps the intent record");
  assert.equal(kept.changeStash, original.changeStash, "the background pass adopts the matching stash sha");
  const notice = (harness.provider as any).recoveryNotice as string | undefined;
  assert.ok(notice, "the paused transaction still has a banner");
  assert.match(
    notice!,
    new RegExp(`sha ${String(original.changeStash).slice(0, 7)}`),
    "the banner names the adopted stash instead of printing an empty sha"
  );
  assert.doesNotMatch(notice!, /sha\s+（/, "the banner never prints a recovery command for an empty sha");
});

test("an unreadable stash list keeps the extract intent and never reports completion", async (t) => {
  const harness = createHarness(t);
  const { cwd, ctx } = harness;
  commitFile(cwd, "shared.txt", "base\n", "base");
  const target = commitFile(cwd, "shared.txt", "target\n", "target");
  commitFile(cwd, "shared.txt", "later\n", "later");
  stub.choice = "回退";

  await revert(harness, target, "revertToWorktree");
  assert.equal(await isRebaseInProgress(cwd), true, "the replay is paused on the descendant");
  const original = pendingExtract(harness);
  assert.ok(original?.changeStash && original.label, "the normal path persisted the stash sha and label");
  const stashSha = original.changeStash;

  const root = (harness.provider as any).root as string;
  const map = ctx.workspaceState.get<Record<string, any>>(PENDING_EXTRACT_KEY, {}) ?? {};
  map[root] = { changeStash: "", targetHash: target, label: original.label };
  await ctx.workspaceState.update(PENDING_EXTRACT_KEY, map);

  // Shape from the review: delete the stash reflog while refs/stash still
  // resolves. `git stash list` now exits 0 with empty output, but the stash
  // commit and its subject are still readable through the ref.
  const reflog = path.join(cwd, ".git", "logs", "refs", "stash");
  assert.equal(fs.existsSync(reflog), true, "the stash reflog exists before the corruption");
  fs.rmSync(reflog, { force: true });
  assert.equal(git(cwd, ["stash", "list"]).trim(), "", "the corrupted list looks empty");
  assert.equal(gitExit(cwd, ["rev-parse", "--verify", "--quiet", "refs/stash"]), 0, "refs/stash still resolves");

  stub.choice = "丢弃 patch 并 Skip";
  stub.messages.length = 0;
  await (harness.provider as any).refresh();
  await (harness.provider as any).onMessage({ type: "skipRebase", source: "test" });
  await (harness.provider as any).refresh();

  const kept = pendingExtract(harness);
  assert.ok(kept, "the unreadable list must not clear the only record");
  assert.equal(kept.changeStash, stashSha, "the label is adopted through refs/stash");
  assert.equal(file(cwd, "shared.txt"), "base\n", "the unreadable list prevents automatic content verification");
  assert.ok(
    !stub.messages.some((entry) =>
      entry.level === "info" && entry.text.includes("代码回退至工作区 已完成")
    ),
    "the operation never claims completion while the extract is pending"
  );
  assert.ok(
    stub.messages.some((entry) =>
      entry.level === "warn" &&
      (entry.text.includes("回退内容尚未恢复") || entry.text.includes("无法读取 stash 列表"))
    ),
    "the user is told that the content still needs recovery"
  );
});

test("an empty target reverts without inventing a stash or reporting a failure", async (t) => {
  const harness = createHarness(t);
  const { cwd } = harness;
  const base = commitFile(cwd, "base.txt", "base\n", "base");
  git(cwd, ["commit", "--allow-empty", "-qm", "empty"]);
  const empty = git(cwd, ["rev-parse", "HEAD"]);
  stub.choice = "回退";

  await revert(harness, empty, "revertToWorktree");

  assert.equal(await isRebaseInProgress(cwd), false);
  assert.equal(git(cwd, ["rev-parse", "HEAD"]), base, "the empty commit is gone");
  assert.equal(status(cwd), "", "the tree stays clean");
  assert.deepEqual(stashSubjects(cwd), [], "no empty stash was left behind");
  assert.ok(
    stub.messages.some((message) =>
      message.level === "info" && message.text.includes("该 commit 没有文件改动")
    ),
    "the success message says there was nothing to restore"
  );
});

test("a merge commit is refused because an interactive todo cannot replay it", async (t) => {
  const harness = createHarness(t);
  const { cwd } = harness;
  commitFile(cwd, "base.txt", "base\n", "base");
  const branch = git(cwd, ["symbolic-ref", "--short", "HEAD"]);
  git(cwd, ["checkout", "-q", "-b", "feature"]);
  commitFile(cwd, "feature.txt", "feature\n", "feature");
  git(cwd, ["checkout", "-q", branch]);
  commitFile(cwd, "main.txt", "main\n", "main");
  git(cwd, ["merge", "--no-ff", "-m", "merge feature", "feature"]);
  const merge = git(cwd, ["rev-parse", "HEAD"]);
  stub.choice = "回退";

  await revert(harness, merge, "revertToWorktree");

  assert.equal(await isRebaseInProgress(cwd), false, "no rebase was started");
  assert.equal(git(cwd, ["rev-parse", "HEAD"]), merge, "the merge commit is untouched");
  assert.deepEqual(stashSubjects(cwd), [], "nothing was stashed");
  assert.ok(
    stub.messages.some((message) => message.level === "warn" && message.text.includes("merge commit")),
    "the refusal names the unsupported shape"
  );
});

test("a descendant merge is refused before the rewrite starts", async (t) => {
  const harness = createHarness(t);
  const { cwd } = harness;
  commitFile(cwd, "base.txt", "base\n", "base");
  const target = commitFile(cwd, "target.txt", "target\n", "target");
  const branch = git(cwd, ["symbolic-ref", "--short", "HEAD"]);
  git(cwd, ["checkout", "-q", "-b", "side"]);
  commitFile(cwd, "side.txt", "side\n", "side");
  git(cwd, ["checkout", "-q", branch]);
  commitFile(cwd, "main.txt", "main\n", "main");
  git(cwd, ["merge", "--no-ff", "-m", "merge side", "side"]);
  const merge = git(cwd, ["rev-parse", "HEAD"]);
  stub.choice = "回退";

  await revert(harness, target, "revertToWorktree");

  assert.equal(await isRebaseInProgress(cwd), false, "no rebase was started");
  assert.equal(git(cwd, ["rev-parse", "HEAD"]), merge, "the history is untouched");
  assert.equal(gitExit(cwd, ["merge-base", "--is-ancestor", target, "HEAD"]), 0, "the target remains in history");
  assert.deepEqual(stashSubjects(cwd), [], "nothing was stashed");
  assert.ok(
    stub.messages.some((message) =>
      message.level === "warn" && message.text.includes("范围内包含 merge commit")
    ),
    "the refusal names the descendant merge and the range"
  );
});

test("a locked target is refused before any Git write", async (t) => {
  const harness = createHarness(t);
  const { cwd } = harness;
  const { target } = setupThreeCommits(cwd);
  await (harness.provider as any).refresh();
  const root = (harness.provider as any).root as string;
  const patchId = await (harness.provider as any).locks.computePatchId(cwd, target);
  await (harness.provider as any).locks.lock(root, target, patchId);
  stub.choice = "回退";

  await revert(harness, target, "revertToWorktree");

  assert.equal(await isRebaseInProgress(cwd), false, "no rebase was started");
  assert.equal(gitExit(cwd, ["merge-base", "--is-ancestor", target, "HEAD"]), 0, "the locked target remains");
  assert.deepEqual(stashSubjects(cwd), [], "nothing was stashed");
  assert.ok(
    stub.messages.some((message) => message.level === "warn" && message.text.includes("目标 commit 已锁定")),
    "the refusal names the lock"
  );
});

test("pre-existing staged, unstaged and untracked changes survive and combine with the extract", async (t) => {
  const harness = createHarness(t);
  const { cwd } = harness;
  const { target } = setupThreeCommits(cwd);

  // The user's own dirty state before invoking the action: one unstaged edit,
  // one staged new file and one untracked file.
  fs.writeFileSync(path.join(cwd, "base.txt"), "user-unstaged\n", "utf8");
  fs.writeFileSync(path.join(cwd, "staged.txt"), "staged\n", "utf8");
  git(cwd, ["add", "staged.txt"]);
  fs.writeFileSync(path.join(cwd, "untracked.txt"), "untracked\n", "utf8");
  stub.choice = "回退";

  await revert(harness, target, "revertToWorktree");

  assert.equal(await isRebaseInProgress(cwd), false);
  assert.equal(gitExit(cwd, ["merge-base", "--is-ancestor", target, "HEAD"]), 1, "the target is gone");
  assert.equal(file(cwd, "base.txt"), "user-unstaged\n", "the user's unstaged edit is restored");
  assert.equal(file(cwd, "staged.txt"), "staged\n", "the user's staged file is restored");
  assert.equal(file(cwd, "untracked.txt"), "untracked\n", "the user's untracked file is restored");
  assert.equal(file(cwd, "target.txt"), "target\n", "the extracted content is also restored");
  assert.equal(git(cwd, ["diff", "--name-only"]), "base.txt", "the user's edit is still unstaged");
  assert.match(status(cwd), /^A {2}staged\.txt$/m, "the user's staged split is preserved");
  assert.match(status(cwd), /^\?\? target\.txt$/m, "the extracted content is untracked in worktree mode");
  assert.match(status(cwd), /^\?\? untracked\.txt$/m, "the user's untracked file stays untracked");
  assert.equal(git(cwd, ["diff", "--cached", "--name-only"]), "staged.txt", "only the user's file is staged");
  assert.deepEqual(stashSubjects(cwd), [], "both recovery entries were verified and removed");
});
