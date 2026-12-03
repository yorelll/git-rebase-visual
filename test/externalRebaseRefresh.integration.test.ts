/**
 * A rebase started outside the extension (a terminal, another Git UI) is the
 * normal case the 1.5 s poll has to survive. This drives the real provider
 * against a real repository paused on a replay conflict, then completes the
 * rebase externally and refreshes again.
 *
 * It exercises the same public entry point the status poll uses — `refresh()` —
 * rather than calling the state helpers directly, so the refresh path's range
 * resolution (HEAD is detached on the branch being rebased), pause detection,
 * conflict list and post-rebase recovery are all covered.
 */
import assert from "node:assert/strict";
import test from "node:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { createExtensionContext, installVscodeStub, resetStub, stub } from "./helpers/vscodeStub";
import { cleanupRepo, commitFile, createRepo, git, gitExit } from "./helpers/gitTestRepo";

installVscodeStub();

const { RebaseViewProvider } = require("../src/ui/rebaseViewProvider") as typeof import("../src/ui/rebaseViewProvider");
const { LockStore } = require("../src/lock/lockStore") as typeof import("../src/lock/lockStore");
const { createGitContentRequestStore } =
  require("../src/ui/gitDiffRequestState") as typeof import("../src/ui/gitDiffRequestState");
const { createGeneratedDiffSnapshotStore } =
  require("../src/ui/generatedDiffDocument") as typeof import("../src/ui/generatedDiffDocument");

test("a refresh reflects an externally started conflict rebase and recovers after it is continued", async (t) => {
  resetStub();
  const cwd = createRepo();
  stub.workspaceFolders = [{ uri: { fsPath: cwd } }];
  stub.config["gitRebaseVisual.commitRange"] = "all";

  t.after(async () => {
    await new Promise((resolve) => setTimeout(resolve, 50));
    try {
      cleanupRepo(cwd);
    } catch {
      // A leftover temp directory is not a test failure.
    }
  });

  const baseBranch = git(cwd, ["symbolic-ref", "--short", "HEAD"]);
  commitFile(cwd, "shared.txt", "base\n", "base");
  git(cwd, ["checkout", "-q", "-b", "topic"]);
  const topicSha = commitFile(cwd, "shared.txt", "topic\n", "topic changes shared");
  git(cwd, ["checkout", "-q", baseBranch]);
  commitFile(cwd, "shared.txt", "main\n", "main changes shared");
  git(cwd, ["checkout", "-q", "topic"]);

  const ctx = createExtensionContext();
  const provider = new RebaseViewProvider(
    ctx as any,
    new LockStore(ctx.globalState as any),
    createGitContentRequestStore(),
    createGeneratedDiffSnapshotStore()
  );
  t.after(async () => {
    (provider as any).disarmWatchdog();
    (provider as any).mutations.forceRelease();
    await (provider as any).recoveryPass?.catch?.(() => undefined);
  });
  const posted: any[] = [];
  (provider as any).view = {
    webview: {
      postMessage: async (message: any) => {
        posted.push(message);
        return true;
      },
    },
  };

  await provider.refresh();
  const idle = posted.filter((message) => message.type === "state").at(-1);
  assert.equal(idle.rebaseInProgress, false, "the panel starts from a normal topic checkout");

  // Start the rebase the way a user would in a terminal; it must stop on the
  // conflicting pick, not finish.
  assert.notEqual(gitExit(cwd, ["rebase", baseBranch]), 0, "the external rebase conflicts");
  const rebaseMerge = path.join(cwd, git(cwd, ["rev-parse", "--git-path", "rebase-merge"]));
  assert.equal(fs.existsSync(rebaseMerge), true, "Git left a rebase in progress");

  await provider.refresh();
  const paused = posted.filter((message) => message.type === "state").at(-1);
  assert.ok(paused, "the refresh publishes state");
  assert.equal(paused.error, undefined, "a legitimate paused rebase is not an error");
  assert.equal(paused.rebaseInProgress, true, "the refresh sees the external rebase");
  assert.equal(paused.pausedReason, "conflict", "the conflict reason reaches the webview");
  assert.deepEqual(paused.conflictFiles, ["shared.txt"], "the unmerged path is named");
  assert.equal(paused.conflictCount, 1);
  assert.equal(paused.stoppedAt, topicSha, "stoppedAt identifies the original commit");
  assert.equal(paused.activeHash, topicSha);
  assert.equal(paused.branchName, "topic", "the range is resolved against the branch being rebased");
  assert.deepEqual(
    paused.commits.map((commit: any) => commit.subject),
    ["base", "topic changes shared"],
    "the range follows the branch being rebased, not the detached HEAD on main"
  );

  // Resolve and continue outside the extension, exactly as the terminal user
  // would. `core.editor=true` keeps the original commit message.
  fs.writeFileSync(path.join(cwd, "shared.txt"), "resolved\n", "utf8");
  git(cwd, ["add", "shared.txt"]);
  git(cwd, ["-c", "core.editor=true", "rebase", "--continue"]);
  assert.equal(fs.existsSync(rebaseMerge), false, "the rebase really finished");
  const rewritten = git(cwd, ["rev-parse", "HEAD"]);
  assert.notEqual(rewritten, topicSha, "the commit was replayed onto the new base");

  await provider.refresh();
  const recovered = posted.filter((message) => message.type === "state").at(-1);
  assert.ok(recovered, "the post-continue refresh publishes state");
  assert.equal(recovered.rebaseInProgress, false, "the finished rebase is no longer reported");
  assert.equal(recovered.pausedReason, undefined);
  assert.deepEqual(recovered.conflictFiles, []);
  assert.equal(recovered.conflictCount, 0);
  assert.deepEqual(recovered.pendingHashes, []);
  assert.equal(recovered.stoppedAt, undefined, "no stale stopped commit survives the continue");
  assert.equal(recovered.branchName, "topic", "the panel returns to the real branch");
  assert.deepEqual(
    recovered.commits.map((commit: any) => commit.subject),
    ["base", "main changes shared", "topic changes shared"],
    "the refreshed history contains the rebased commit"
  );
  assert.equal(recovered.commits.at(-1).hash, rewritten, "and points at the rewritten tip");
  assert.equal(fs.readFileSync(path.join(cwd, "shared.txt"), "utf8").replace(/\r\n/g, "\n"), "resolved\n");
  assert.equal(git(cwd, ["status", "--porcelain"]).trim(), "", "the repository is clean after the recovery refresh");
});
