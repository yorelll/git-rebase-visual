/**
 * Host-level timing tests for the write lock, driven through the real provider.
 *
 * The reported defect: a file action completed (its success toast appeared) but
 * the row only moved once the post-write refresh returned. The lock was held
 * across that refresh, so a second click during it was rejected as busy — and
 * the rejection was only an editor notification, invisible in the sidebar.
 *
 * These tests use a real temporary Git repository and a real `MutationLock`.
 * The only test seam is `LockStore.computePatchId`: refresh computes a patch-id
 * per unlocked commit when locks exist, and gating that call holds a genuine
 * refresh open without mocking any provider method.
 */
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import test from "node:test";
import { createExtensionContext, installVscodeStub, resetStub, stub } from "./helpers/vscodeStub";
import { commitFile, createRepo, removeRepo } from "./helpers/gitTestRepo";

installVscodeStub();

const { RebaseViewProvider } = require("../src/ui/rebaseViewProvider") as typeof import("../src/ui/rebaseViewProvider");
const { LockStore } = require("../src/lock/lockStore") as typeof import("../src/lock/lockStore");
const { createGitContentRequestStore } = require("../src/ui/gitDiffRequestState") as typeof import("../src/ui/gitDiffRequestState");
const { createGeneratedDiffSnapshotStore } = require("../src/ui/generatedDiffDocument") as typeof import("../src/ui/generatedDiffDocument");
const { getWorktreeChanges } = require("../src/git/worktreeChanges") as typeof import("../src/git/worktreeChanges");
const { repoRoot } = require("../src/git/commitLog") as typeof import("../src/git/commitLog");

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate: () => boolean, label: string, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await sleep(5);
  }
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

interface Harness {
  cwd: string;
  provider: any;
  locks: any;
  posts: any[];
  close(): Promise<void>;
}

/**
 * Two committed files (`base.txt`, `one.txt`) plus a base commit that is locked
 * in the store. The lock makes refresh compute a patch-id for the unlocked
 * `one` commit, which is where the gated tests park the refresh.
 */
function createHarness(t: { after: (fn: () => void) => void }): Harness {
  resetStub();
  const cwd = createRepo();
  stub.workspaceFolders = [{ uri: { fsPath: cwd } }];
  // No upstream in a temp repo; without this the default range is an error and
  // the refresh returns before the commit loop.
  stub.config["gitRebaseVisual.commitRange"] = "all";
  const ctx = createExtensionContext();
  const locks = new LockStore(ctx.globalState as any);
  const provider = new RebaseViewProvider(
    ctx as any,
    locks,
    createGitContentRequestStore(),
    createGeneratedDiffSnapshotStore()
  ) as any;
  const posts: any[] = [];
  // A real webview view is not needed; only the post channel is observed.
  provider.view = {
    webview: {
      postMessage: (message: any) => {
        posts.push(message);
        return true;
      },
    },
  };
  // Recovery acquires the same lock on every refresh. It is out of scope here
  // and would make the busy observations racy, so park it for the test.
  provider.recoveryNotBefore = Date.now() + 60_000;

  t.after(async () => {
    await provider.recoveryPass?.catch?.(() => undefined);
    await sleep(50);
    try {
      removeRepo(cwd);
    } catch {
      // A leftover temp directory is not a test failure.
    }
  });

  return {
    cwd,
    provider,
    locks,
    posts,
    async close() {
      await waitFor(() => !provider.refreshInFlight, "refresh loop to go idle", 60_000);
    },
  };
}

/**
 * Commits base + one, edits `one.txt` and adds an untracked `two.txt`.
 *
 * When `lock` is set, the base commit gets a lock in the store so refresh has
 * to compute a patch-id for the unlocked `one` commit — the place the gated
 * tests park a refresh.
 */
async function seed(harness: Harness, options: { lock?: boolean } = {}): Promise<{ base: string; root: string }> {
  const { cwd } = harness;
  const base = commitFile(cwd, "base.txt", "base\n", "base");
  commitFile(cwd, "one.txt", "one\n", "one");
  fs.writeFileSync(path.join(cwd, "one.txt"), "one edited\n", "utf8");
  fs.writeFileSync(path.join(cwd, "two.txt"), "two\n", "utf8");
  const root = (await repoRoot(cwd)) ?? cwd;
  if (options.lock !== false) {
    await harness.locks.lock(root, base, "pid-base");
  }
  return { base, root };
}

function stage(provider: any, file: string): Promise<void> {
  return provider.onMessage({ type: "stageFile", path: file, source: "webview:worktree" });
}

function inlineToast(posts: any[], pattern: RegExp): any | undefined {
  return posts.find((message) => message?.type === "inlineToast" && pattern.test(String(message.message)));
}

test("the write lock is released before the post-write refresh runs", async (t) => {
  const harness = createHarness(t);
  const { cwd, provider, locks, posts } = harness;
  await seed(harness);

  // Park the next refresh inside a patch-id lookup.
  const entered = deferred();
  const gate = deferred();
  let gateOpen = false;
  const realCompute = locks.computePatchId.bind(locks);
  locks.computePatchId = async (repo: string, hash: string) => {
    entered.resolve();
    await gate.promise;
    return realCompute(repo, hash);
  };

  // Observe the exact moment the write lock is released.
  const lock = provider.mutations;
  const realRelease = lock.release.bind(lock);
  let releasedAt = -1;
  const startedAt = Date.now();
  lock.release = (owner: any) => {
    const released = realRelease(owner);
    if (released && releasedAt < 0) releasedAt = Date.now() - startedAt;
    return released;
  };

  let first: Promise<void>;
  try {
    first = stage(provider, "one.txt");
    assert.equal(lock.isBusy(), true, "the write acquires the lock synchronously");

    await entered.promise;
    const refreshEnteredAt = Date.now() - startedAt;
    const busyWhenRefreshReachedGit = lock.isBusy();
    t.diagnostic(
      `releasedAt=${releasedAt}ms refreshEnteredAt=${refreshEnteredAt}ms busy=${busyWhenRefreshReachedGit}`
    );

    assert.equal(
      busyWhenRefreshReachedGit,
      false,
      `the refresh reached Git while the write lock was still held (releasedAt=${releasedAt}ms, refreshEnteredAt=${refreshEnteredAt}ms)`
    );
    assert.ok(
      releasedAt >= 0 && releasedAt <= refreshEnteredAt,
      `release (${releasedAt}ms) must happen no later than the refresh (${refreshEnteredAt}ms)`
    );

    // The refresh is still parked. A second write must be accepted now, not
    // rejected as busy, and must not wait for the refresh.
    await stage(provider, "two.txt");
    assert.equal(gateOpen, false, "the second write completed while the refresh was still parked in Git");
    const staged = (await getWorktreeChanges(cwd)).filter((change) => change.staged).map((change) => change.path);
    assert.deepEqual(staged.sort(), ["one.txt", "two.txt"], "both writes landed while the refresh was parked");
    assert.equal(
      inlineToast(posts, /上一个操作还在进行/),
      undefined,
      "the second write was not rejected as busy"
    );
  } finally {
    gateOpen = true;
    gate.resolve();
    await first!.catch(() => undefined);
  }
  await harness.close();
});

test("two writes issued together stay serialized: the second is rejected and the sidebar says why", async (t) => {
  const harness = createHarness(t);
  const { cwd, provider, posts } = harness;
  await seed(harness, { lock: false });

  // The first call holds the lock from its first await; the second call runs in
  // the same tick and must see it busy.
  const first = stage(provider, "one.txt");
  assert.equal(provider.mutations.isBusy(), true, "the first write owns the lock");
  const second = stage(provider, "two.txt");
  await second;
  await first;
  await harness.close();

  const staged = (await getWorktreeChanges(cwd)).filter((change) => change.staged).map((change) => change.path);
  assert.deepEqual(staged, ["one.txt"], "the concurrent second write never touched the index");

  const rejection = inlineToast(posts, /上一个操作还在进行.*请稍候/);
  assert.ok(rejection, "the busy rejection is posted through the webview inline-toast channel");
  assert.ok(rejection.level === "warn", "and is marked as a warning");
  assert.ok(
    stub.messages.some((entry) => entry.level === "warn" && entry.text.includes("正在执行")),
    "the actionable editor warning is still emitted"
  );
});

test("a failed write still releases the lock and refreshes", async (t) => {
  const harness = createHarness(t);
  const { cwd, provider, posts } = harness;
  await seed(harness, { lock: false });

  await stage(provider, "missing.txt");
  assert.equal(provider.mutations.isBusy(), false, "the lock is released on the failure path");
  // The failure-path refresh is real Git work; under the full suite's
  // concurrent load a fixed 5 s window was too tight. `close()` waits for the
  // single-flight loop itself (up to 60 s) instead of sampling posts.
  await harness.close();
  assert.ok(
    posts.some((message) => message?.type === "state"),
    "the failure-path refresh published a state"
  );
  assert.ok(
    stub.messages.some((entry) => entry.level === "error"),
    "the failed write is reported"
  );

  // And the lock is genuinely free afterwards.
  await stage(provider, "one.txt");
  await harness.close();
  const staged = (await getWorktreeChanges(cwd)).filter((change) => change.staged).map((change) => change.path);
  assert.deepEqual(staged, ["one.txt"], "a later write is accepted");
});

test("refresh requests never run concurrently; an overlapping request becomes one follow-up run", async (t) => {
  const harness = createHarness(t);
  const { provider, locks } = harness;
  await seed(harness);

  const entered = deferred();
  const gate = deferred();
  const realCompute = locks.computePatchId.bind(locks);
  let computeEntries = 0;
  locks.computePatchId = async (repo: string, hash: string) => {
    computeEntries += 1;
    if (computeEntries === 1) entered.resolve();
    await gate.promise;
    return realCompute(repo, hash);
  };

  // Count refresh-body runs. Conditional polling on this counter replaces the
  // fixed sleep: when refreshes are serialized the second body cannot start
  // while the first is parked, and the decision only costs the poll window.
  const realOnce = provider.refreshOnce.bind(provider);
  let runs = 0;
  provider.refreshOnce = async () => {
    runs += 1;
    await realOnce();
  };

  const first = provider.refresh();
  await entered.promise;
  // Request a second refresh while the first is parked inside Git.
  const second = provider.refresh();
  let secondStartedWhileParked = false;
  const deadline = Date.now() + 1000;
  while (Date.now() < deadline) {
    if (runs >= 2) {
      secondStartedWhileParked = true;
      break;
    }
    await sleep(5);
  }
  gate.resolve();
  await Promise.all([first, second]);
  await harness.close();

  assert.equal(secondStartedWhileParked, false, "a second refresh must not run while the first is still reading Git");
  assert.ok(runs >= 2, `the overlapping request ran once afterwards (runs=${runs})`);
  assert.ok(computeEntries >= 2, `the overlapping request reached Git afterwards (entries=${computeEntries})`);
});

test("a refresh queued behind a settled-but-unreleased owner is not dropped by the read path", async (t) => {
  const harness = createHarness(t);
  const { provider, posts } = harness;
  await seed(harness, { lock: false });
  posts.length = 0;

  const acquired = provider.mutations.tryAcquire({
    action: "rebaseTo",
    label: "停靠变基",
    source: "webview:test",
  });
  assert.equal(acquired.ok, true);
  if (!acquired.ok) return;
  // The owner's task promise settled, but its `finally` release was lost. A
  // refresh was deferred while that owner still made the lock look busy.
  provider.mutations.markSettled(acquired.owner);
  provider.refreshQueued = true;
  assert.equal(provider.mutations.isBusy(), true, "the stale owner still looks busy");

  // A read-only message reaps the settled owner. It has no mutation `finally`
  // and must still run the queued refresh.
  await provider.onMessage({ type: "copyText", text: "x", source: "webview:test" });
  await harness.close();

  assert.equal(provider.mutations.isBusy(), false, "the stale lock is gone");
  assert.equal(provider.refreshQueued, false, "the queued refresh was consumed");
  assert.ok(
    posts.some((message) => message?.type === "state"),
    "the queued refresh ran instead of waiting for the next 1.5 s poll"
  );
});

test("repeated busy clicks produce one inline toast and one warning per owner", async (t) => {
  const harness = createHarness(t);
  const { provider, posts } = harness;
  await seed(harness, { lock: false });
  stub.messages.length = 0;
  posts.length = 0;

  const owner = provider.mutations.tryAcquire({
    action: "rebaseTo",
    label: "停靠变基",
    source: "webview:test",
  });
  assert.equal(owner.ok, true);
  if (!owner.ok) return;

  for (let index = 0; index < 3; index++) {
    await stage(provider, "one.txt");
  }

  const busyInline = () =>
    posts.filter((message) => message?.type === "inlineToast" && /上一个操作还在进行/.test(message.message));
  const busyWarnings = () =>
    stub.messages.filter((entry) => entry.level === "warn" && entry.text.includes("正在执行"));
  assert.equal(busyInline().length, 1, "one sidebar toast for three clicks on the same owner");
  assert.equal(busyWarnings().length, 1, "one editor warning for three clicks on the same owner");

  // A new owner is a new operation, so its rejection is surfaced again.
  provider.mutations.release(owner.owner);
  const next = provider.mutations.tryAcquire({
    action: "drop",
    label: "删除 commit",
    source: "webview:test",
  });
  assert.equal(next.ok, true);
  await stage(provider, "one.txt");
  assert.equal(busyInline().length, 2, "the new owner gets fresh feedback");
  assert.equal(busyWarnings().length, 2, "the new owner gets one fresh warning");
});

test("a read-only message between busy clicks does not reset the feedback window", async (t) => {
  const harness = createHarness(t);
  const { provider, posts } = harness;
  await seed(harness, { lock: false });
  stub.messages.length = 0;
  posts.length = 0;

  const owner = provider.mutations.tryAcquire({
    action: "rebaseTo",
    label: "停靠变基",
    source: "webview:test",
  });
  assert.equal(owner.ok, true);
  if (!owner.ok) return;

  const busyInline = () =>
    posts.filter((message) => message?.type === "inlineToast" && /上一个操作还在进行/.test(message.message));
  const busyWarnings = () =>
    stub.messages.filter((entry) => entry.level === "warn" && entry.text.includes("正在执行"));

  await stage(provider, "one.txt");
  // Hovering a commit or copying a message is read-only, but it passes through
  // the same deferred-refresh tail. It must not re-arm the same owner's window.
  await provider.onMessage({ type: "copyText", text: "x", source: "webview:test" });
  await stage(provider, "one.txt");
  await stage(provider, "one.txt");

  assert.equal(busyInline().length, 1, "the read message did not re-arm the sidebar toast");
  assert.equal(busyWarnings().length, 1, "the read message did not re-arm the editor warning");

  // A genuinely new operation still gets its own feedback.
  provider.mutations.release(owner.owner);
  const next = provider.mutations.tryAcquire({
    action: "drop",
    label: "删除 commit",
    source: "webview:test",
  });
  assert.equal(next.ok, true);
  await stage(provider, "one.txt");
  assert.equal(busyInline().length, 2, "the new owner gets fresh feedback");
  assert.equal(busyWarnings().length, 2, "the new owner gets one fresh warning");
});

test("a late older refresh result is discarded by the generation guard", async (t) => {
  const harness = createHarness(t);
  const { cwd, provider, locks, posts } = harness;
  await seed(harness);

  // Park only the first refresh body inside Git.
  const aEntered = deferred();
  const aGate = deferred();
  const realCompute = locks.computePatchId.bind(locks);
  let computeEntries = 0;
  locks.computePatchId = async (repo: string, hash: string) => {
    computeEntries += 1;
    if (computeEntries === 1) {
      aEntered.resolve();
      await aGate.promise;
    }
    return realCompute(repo, hash);
  };

  posts.length = 0;
  // Drive `refreshOnce` directly, bypassing the single-flight pump, because
  // that pump makes two concurrent reads unreachable through `refresh()`. This
  // is the defense-in-depth check: even then, an older generation's result
  // must not be published.
  const a = provider.refreshOnce();
  await aEntered.promise;
  // A read the new commit after A already captured its commit list.
  commitFile(cwd, "three.txt", "three\n", "three");
  const b = provider.refreshOnce();
  await b;

  const afterB = posts.filter((message) => message?.type === "state");
  assert.equal(afterB.length, 1, "B published its state");
  assert.equal(afterB[0].commits.length, 3, "B's snapshot has the new commit");

  aGate.resolve();
  await a;

  const states = posts.filter((message) => message?.type === "state");
  assert.equal(states.length, 1, "A's late result is dropped instead of overwriting B's");
  assert.equal(states[0].commits.length, 3, "the published state is still B's snapshot");
});
