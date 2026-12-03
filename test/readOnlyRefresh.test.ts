/**
 * The panel must keep publishing read-only state while a mutation owns the
 * write lock. Before this, `refresh()` deferred itself whenever the lock was
 * busy, so a multi-minute post-Continue audit left the sidebar on the paused
 * frame; the recovery half of refresh must still wait, because it writes.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { createExtensionContext, installVscodeStub, resetStub, stub } from "./helpers/vscodeStub";
import { commitFile, createRepo, git, removeRepo } from "./helpers/gitTestRepo";

installVscodeStub();

const { RebaseViewProvider } = require("../src/ui/rebaseViewProvider") as typeof import("../src/ui/rebaseViewProvider");
const { LockStore } = require("../src/lock/lockStore") as typeof import("../src/lock/lockStore");
const { createGitContentRequestStore } =
  require("../src/ui/gitDiffRequestState") as typeof import("../src/ui/gitDiffRequestState");
const { createGeneratedDiffSnapshotStore } =
  require("../src/ui/generatedDiffDocument") as typeof import("../src/ui/generatedDiffDocument");

async function waitFor(check: () => boolean, label: string, timeoutMs = 60_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`timed out waiting for ${label}`);
}

test("a read-only refresh publishes state while a mutation holds the lock, without running recovery", async (t) => {
  resetStub();
  const cwd = createRepo();
  stub.workspaceFolders = [{ uri: { fsPath: cwd } }];
  stub.config["gitRebaseVisual.commitRange"] = "all";
  commitFile(cwd, "one.txt", "one\n", "one");
  commitFile(cwd, "two.txt", "two\n", "two");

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
    await new Promise((resolve) => setTimeout(resolve, 50));
    try {
      removeRepo(cwd);
    } catch {
      // A leftover temp directory is not a test failure.
    }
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
  assert.ok(
    posted.some((message) => message.type === "state" && message.commits?.length === 2),
    "the baseline snapshot is rendered"
  );

  const revisionBefore = (provider as any).canonicalRevision;
  let recoveryPasses = 0;
  (provider as any).scheduleRecovery = () => {
    recoveryPasses += 1;
    return Promise.resolve();
  };

  const acquired = (provider as any).mutations.tryAcquire({
    action: "test",
    label: "测试操作",
    source: "test",
  });
  assert.ok(acquired, "the test owns the lock");
  const owner = acquired.owner;

  posted.length = 0;
  await provider.refresh();
  assert.equal(posted.length, 0, "a full refresh still defers while the lock is busy");

  await (provider as any).refreshReadOnly();
  const state = posted.filter((message) => message.type === "state").at(-1);
  assert.ok(state, "the read-only refresh published a state frame");
  assert.equal(state.rebaseInProgress, false);
  assert.deepEqual(
    state.commits.map((commit: any) => commit.subject).sort(),
    ["one", "two"],
    "the commit list is current"
  );
  assert.equal(
    recoveryPasses,
    0,
    "stash recovery is write-capable and must not run under the mutation lock"
  );

  // A commit can appear outside the extension while a mutation is parked on a
  // modal (Git in a terminal, another window). The webview must see it, but the
  // action-visible snapshot must not move underneath the mutation.
  commitFile(cwd, "three.txt", "three\n", "three");
  posted.length = 0;
  await (provider as any).refreshReadOnly();
  const refreshed = posted.filter((message) => message.type === "state").at(-1);
  assert.ok(refreshed, "the poll published the new commit");
  assert.deepEqual(
    refreshed.commits.map((commit: any) => commit.subject).sort(),
    ["one", "three", "two"],
    "the rendered frame is current"
  );
  assert.equal(
    (provider as any).commits.length,
    2,
    "a read-only refresh must not replace the snapshot a parked action validated"
  );
  assert.equal(
    (provider as any).canonicalRevision,
    revisionBefore,
    "the actionable revision does not advance while the mutation is parked"
  );

  // Releasing the lock starts the deferred full refresh, which is the only
  // path allowed to adopt the new snapshot and run recovery.
  posted.length = 0;
  (provider as any).mutations.release(owner);
  (provider as any).flushDeferredRefresh();
  await (provider as any).refreshInFlight;
  assert.equal((provider as any).commits.length, 3, "the full refresh adopts the new commit");
  assert.ok(
    posted.some((message) => message.type === "state" && message.commits?.length === 3),
    "the post-release frame is rendered"
  );
  assert.equal(recoveryPasses, 1, "the write-capable half runs once the lock is released");
});

test("a failed read-only publish is logged instead of suppressing the recovery that follows Continue", async (t) => {
  resetStub();
  const cwd = createRepo();
  stub.workspaceFolders = [{ uri: { fsPath: cwd } }];
  stub.config["gitRebaseVisual.commitRange"] = "all";
  commitFile(cwd, "one.txt", "one\n", "one");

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
    await new Promise((resolve) => setTimeout(resolve, 50));
    try {
      removeRepo(cwd);
    } catch {
      // A leftover temp directory is not a test failure.
    }
  });

  (provider as any).refreshReadOnly = async () => {
    throw new Error("probe-boom");
  };
  await (provider as any).tryRefreshReadOnly("continue");

  assert.ok(
    stub.outputLines.some((line) => line.includes("只读刷新失败（continue）：probe-boom")),
    "the failure is visible in the Output channel"
  );
});

test("a rebase-to action uses the snapshot it confirmed, not a refresh that landed while the modal was open", async (t) => {
  resetStub();
  const cwd = createRepo();
  stub.workspaceFolders = [{ uri: { fsPath: cwd } }];
  stub.config["gitRebaseVisual.commitRange"] = "all";
  commitFile(cwd, "one.txt", "one\n", "one");
  const tip = commitFile(cwd, "two.txt", "two\n", "two");

  const ctx = createExtensionContext();
  const provider = new RebaseViewProvider(
    ctx as any,
    new LockStore(ctx.globalState as any),
    createGitContentRequestStore(),
    createGeneratedDiffSnapshotStore()
  );
  const vscode = require("./helpers/vscodeStub").vscodeStub as any;
  const originalShowWarning = vscode.window.showWarningMessage;
  t.after(async () => {
    vscode.window.showWarningMessage = originalShowWarning;
    (provider as any).disarmWatchdog();
    (provider as any).mutations.forceRelease();
    await (provider as any).recoveryPass?.catch?.(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, 50));
    try {
      removeRepo(cwd);
    } catch {
      // A leftover temp directory is not a test failure.
    }
  });

  await provider.refresh();
  const posted: any[] = [];
  (provider as any).view = {
    webview: {
      postMessage: async (message: any) => {
        posted.push(message);
        return true;
      },
    },
  };

  let answerModal: ((choice: string | undefined) => void) | undefined;
  vscode.window.showWarningMessage = (text: string, ...args: any[]) => {
    if (!args.some((item) => item && typeof item === "object" && item.modal === true)) {
      return Promise.resolve(undefined);
    }
    stub.messages.push({ level: "warn", text, items: args });
    return new Promise<string | undefined>((resolve) => {
      answerModal = resolve;
    });
  };

  let captured: { items: { hash: string }[]; affectedCount?: number } | undefined;
  (provider as any).runRebase = async (_cwd: string, plan: any) => {
    captured = plan;
  };

  const handled = (provider as any).onMessage({
    type: "rebaseTo",
    source: "webview:test",
    hash: tip,
  }) as Promise<void>;
  void handled.catch(() => undefined);
  await waitFor(() => !!answerModal, "the rebase-to confirmation");
  assert.ok(answerModal, "the rebase-to confirmation is parked");

  // A third commit appears while the user is still reading the modal.
  commitFile(cwd, "three.txt", "three\n", "three");
  await (provider as any).refreshReadOnly();
  const frame = posted.filter((message) => message.type === "state").at(-1);
  assert.equal(frame.commits.length, 3, "the read-only frame reflects the outside commit");
  assert.equal((provider as any).commits.length, 2, "the action snapshot stayed pinned");

  answerModal!("开始变基");
  await handled;

  assert.ok(captured, "the confirmed action still runs");
  assert.equal(
    captured.items.length,
    2,
    "the rebase plan contains the two commits the confirmation described"
  );
  assert.deepEqual(
    captured.items.map((item) => item.hash),
    [git(cwd, ["rev-parse", "HEAD~2"]), tip],
    "the plan is the confirmed oldest-first snapshot"
  );
});

test("a manual refresh says 已刷新 only when the read actually ran, not when the lock queues it", async (t) => {
  resetStub();
  const cwd = createRepo();
  stub.workspaceFolders = [{ uri: { fsPath: cwd } }];
  stub.config["gitRebaseVisual.commitRange"] = "all";
  commitFile(cwd, "one.txt", "one\n", "one");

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
    await new Promise((resolve) => setTimeout(resolve, 50));
    try {
      removeRepo(cwd);
    } catch {
      // A leftover temp directory is not a test failure.
    }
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
  posted.length = 0;

  await provider.refreshFromCommand();
  const idleToasts = posted.filter((message) => message.type === "inlineToast");
  assert.deepEqual(
    idleToasts.map((message) => message.message),
    ["已刷新"],
    "an idle manual refresh reports that the state was actually read"
  );
  assert.ok(
    idleToasts.every((message) => !message.message.includes("排队")),
    "the idle path never reports a queued refresh"
  );

  const acquired = (provider as any).mutations.tryAcquire({
    action: "test",
    label: "测试操作",
    source: "test",
  });
  assert.ok(acquired, "the test owns the lock");
  posted.length = 0;

  await provider.refreshFromCommand();
  const busyToasts = posted.filter((message) => message.type === "inlineToast");
  assert.deepEqual(
    busyToasts.map((message) => message.message),
    ["刷新已排队，当前操作完成后会自动更新"],
    "a busy manual refresh reports the queue instead of claiming success"
  );
  assert.ok(
    busyToasts.every((message) => message.message !== "已刷新"),
    "the busy path must not say 已刷新"
  );
  assert.equal(posted.filter((message) => message.type === "state").length, 0, "nothing was rendered while busy");

  // The release path is what actually runs the queued read. It must publish the
  // state but must not produce a second, belated "已刷新" toast for the request
  // that already told the user it was queued.
  (provider as any).mutations.release(acquired.owner);
  (provider as any).flushDeferredRefresh();
  await (provider as any).refreshInFlight;
  await new Promise((resolve) => setTimeout(resolve, 50));

  const toastsAfterRelease = posted.filter((message) => message.type === "inlineToast");
  assert.deepEqual(
    toastsAfterRelease.map((message) => message.message),
    ["刷新已排队，当前操作完成后会自动更新"],
    "the release-path pump does not add another toast"
  );
  assert.ok(
    toastsAfterRelease.every((message) => message.message !== "已刷新"),
    "the automatic pump never claims a manual refresh it did not serve"
  );
  assert.ok(
    posted.some((message) => message.type === "state"),
    "the release-path pump still publishes the state"
  );
});
