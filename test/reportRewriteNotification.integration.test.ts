import assert from "node:assert/strict";
import test from "node:test";
import { createExtensionContext, installVscodeStub, resetStub, stub } from "./helpers/vscodeStub";
import { commitChainFast, commitFile, createRepo, git, removeRepo } from "./helpers/gitTestRepo";

installVscodeStub();

const { RebaseViewProvider, LOCK_AUDIT_SCAN_LIMIT } =
  require("../src/ui/rebaseViewProvider") as typeof import("../src/ui/rebaseViewProvider");
const { LockStore } = require("../src/lock/lockStore") as typeof import("../src/lock/lockStore");
const { createGitContentRequestStore } =
  require("../src/ui/gitDiffRequestState") as typeof import("../src/ui/gitDiffRequestState");
const { createGeneratedDiffSnapshotStore } =
  require("../src/ui/generatedDiffDocument") as typeof import("../src/ui/generatedDiffDocument");
const { clearPatchIdCache } =
  require("../src/git/commitLog") as typeof import("../src/git/commitLog");

interface Harness {
  cwd: string;
  provider: InstanceType<typeof RebaseViewProvider>;
  locks: InstanceType<typeof LockStore>;
}

function createHarness(t: { after: (fn: () => void | Promise<void>) => void }): Harness {
  resetStub();
  const cwd = createRepo();
  stub.workspaceFolders = [{ uri: { fsPath: cwd } }];
  // "all" avoids depending on an upstream; every commit must be in the
  // provider's rendered snapshot so the webview mutation guard accepts it.
  stub.config["gitRebaseVisual.commitRange"] = "all";
  const ctx = createExtensionContext();
  const locks = new LockStore(ctx.globalState as any);
  const provider = new RebaseViewProvider(
    ctx as any,
    locks,
    createGitContentRequestStore(),
    createGeneratedDiffSnapshotStore()
  );
  t.after(async () => {
    // A red test can leave the old awaited notification holding the lock. Free
    // it so the resolved promise and the watchdog timer cannot keep the test
    // process alive after the assertion has already failed.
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
  return { cwd, provider, locks };
}

async function waitFor(check: () => boolean, label: string, timeoutMs = 60_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`timed out waiting for ${label}`);
}

/** Resolves to `undefined` when the promise has not settled within `ms`. */
async function settlesWithin<T>(promise: Promise<T>, ms = 60_000): Promise<T | undefined> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** Collects unhandled rejections for the lifetime of one test. */
function collectUnhandledRejections(t: {
  after: (fn: () => void | Promise<void>) => void;
}): unknown[] {
  const seen: unknown[] = [];
  const handler = (reason: unknown) => {
    seen.push(reason);
  };
  process.on("unhandledRejection", handler);
  t.after(() => {
    process.off("unhandledRejection", handler);
  });
  return seen;
}

/**
 * Builds the same state the second test models: a real completed Undo record
 * whose locked patch is no longer reachable from HEAD, so `reportRewrite` shows
 * the missing-lock warning. The warning is what offers the Undo action.
 */
async function setupMissingLockWarning(harness: Harness): Promise<{
  base: string;
  lost: string;
  undoRecord: any;
}> {
  const { cwd, provider, locks } = harness;
  const base = commitFile(cwd, "f.txt", "line1\nline2\n", "base");
  const lost = commitFile(cwd, "f.txt", "line1\nline2\nlocked\n", "locked");
  await provider.refresh();

  const root = (provider as any).root as string;
  const patchId = await locks.computePatchId(cwd, lost);
  assert.ok(patchId, "the locked commit must have a patch-id");
  await locks.lock(root, lost, patchId);

  const undoRecord = await (provider as any).undo.start(cwd, {
    operation: "删除 commit (drop)",
    beforeTip: lost,
    branch: git(cwd, ["rev-parse", "--abbrev-ref", "HEAD"]),
    repository: root,
    affectedHashes: [lost],
    affectedSteps: 1,
  });
  git(cwd, ["reset", "--hard", base]);
  return { base, lost, undoRecord };
}

test("an ignored success notification does not keep the mutation lock", async (t) => {
  const harness = createHarness(t);
  const { cwd, provider } = harness;
  commitFile(cwd, "base.txt", "base\n", "base");
  commitFile(cwd, "one.txt", "one\n", "one");
  const tip = commitFile(cwd, "two.txt", "two\n", "two");
  await provider.refresh();

  const before = git(cwd, ["rev-parse", "HEAD"]);
  // The drop confirmation is modal and resolves; the success notification is
  // non-modal, so the simulated user never dismisses it.
  stub.pendingMessages = true;
  stub.choice = "删除所选 commit";
  const handled = (provider as any).onMessage({
    type: "drop",
    source: "webview:test",
    hash: tip,
  }) as Promise<void>;
  void handled.catch(() => undefined);

  await waitFor(() => git(cwd, ["rev-parse", "HEAD"]) !== before, "the drop rewrite");
  await waitFor(
    () => stub.messages.some((entry) => entry.level === "info" && entry.text.includes("已完成")),
    "the success notification"
  );
  // `onMessage` releases the lock only after `handleMessage` returns, so wait
  // for the whole mutation to settle. With the old awaited notification this
  // never happens because the notification promise is deliberately pending.
  const settled = await settlesWithin(handled.then(() => true));
  assert.equal(
    settled,
    true,
    "an ignored notification must not keep the mutation unsettled (the reported 156 s hang)"
  );
  assert.equal(
    (provider as any).mutations.isBusy(),
    false,
    "an ignored notification must not leave the mutation lock held"
  );
  const success = stub.messages
    .filter((entry) => entry.level === "info" && entry.text.includes("已完成"))
    .at(-1)!;
  assert.match(success.text, /删除 commit \(drop\) 已完成/);
  assert.deepEqual(success.items, [], "success is a notification, not a prompt: no Undo button");
  assert.equal(git(cwd, ["log", "-1", "--format=%s"]), "one");
});

test("an ignored missing-lock warning does not keep the mutation lock", async (t) => {
  const harness = createHarness(t);
  const { cwd, provider, locks } = harness;
  const base = commitFile(cwd, "f.txt", "line1\nline2\n", "base");
  const lost = commitFile(cwd, "f.txt", "line1\nline2\nlocked\n", "locked");
  await provider.refresh();

  const root = (provider as any).root as string;
  const patchId = await locks.computePatchId(cwd, lost);
  assert.ok(patchId, "the locked commit must have a patch-id");
  await locks.lock(root, lost, patchId);

  // Model the post-rewrite state `reportRewrite` audits: the locked commit is
  // no longer reachable from HEAD, so its locked patch-id is missing. The undo
  // record is real, so the warning offers Undo.
  const undoRecord = await (provider as any).undo.start(cwd, {
    operation: "删除 commit (drop)",
    beforeTip: lost,
    branch: git(cwd, ["rev-parse", "--abbrev-ref", "HEAD"]),
    repository: root,
    affectedHashes: [lost],
    affectedSteps: 1,
  });
  git(cwd, ["reset", "--hard", base]);

  // Hold the lock exactly as `onMessage` does around a real mutation, then run
  // the post-success audit with the warning notification left pending.
  const acquired = (provider as any).mutations.tryAcquire({
    action: "drop",
    label: "删除 commit",
    source: "webview:test",
  });
  assert.equal(acquired.ok, true);
  stub.pendingMessages = true;
  try {
    const audit = (provider as any).reportRewrite(
      cwd,
      "删除 commit (drop)",
      lost,
      1,
      undoRecord
    ) as Promise<boolean>;
    const settled = await settlesWithin(
      audit.then((warned): { settled: true; warned: boolean } => ({ settled: true, warned }))
    );
    assert.ok(
      settled,
      "the warning must settle even though the user ignores the non-modal notification"
    );
    assert.equal(settled.warned, true, "the missing-lock warning replaces the success notification");
  } finally {
    (provider as any).mutations.release(acquired.owner);
    (provider as any).disarmWatchdog();
  }

  assert.equal(
    (provider as any).mutations.isBusy(),
    false,
    "the caller's finally can release the lock because the audit did not await the warning"
  );
  const warning = stub.messages
    .filter((entry) => entry.level === "warn" && entry.text.includes("改写后未找到"))
    .at(-1)!;
  assert.ok(warning, "the missing-lock warning was shown");
  assert.match(
    warning.text,
    /^删除 commit \(drop\)：改写后未找到/,
    "the warning names which rewrite lost the locked patch"
  );
  assert.deepEqual(warning.items, ["Undo"], "the data-integrity warning keeps its Undo action");
  assert.equal(
    stub.messages.some((entry) => entry.level === "info" && entry.text.includes("已完成")),
    false,
    "the warning already reports the outcome; a second success notification is noise"
  );
});

test("Undo on the missing-lock warning is refused with a user-visible warning while the lock is busy", async (t) => {
  const harness = createHarness(t);
  const { cwd, provider } = harness;
  const { base, lost, undoRecord } = await setupMissingLockWarning(harness);

  // Another mutation owns the lock. Clicking Undo must neither run the work nor
  // steal or release that lock.
  const held = (provider as any).mutations.tryAcquire({
    action: "drop",
    label: "删除 commit",
    source: "webview:test",
  });
  assert.equal(held.ok, true);
  const owner = (held as any).owner;

  let undoRuns = 0;
  (provider as any).undoLatest = async () => {
    undoRuns += 1;
  };
  const unhandled = collectUnhandledRejections(t);
  stub.choice = "Undo";

  const audit = (provider as any).reportRewrite(
    cwd,
    "删除 commit (drop)",
    lost,
    1,
    undoRecord
  ) as Promise<boolean>;
  assert.equal(await audit, true, "the warning replaced the success notification");

  await waitFor(
    () => stub.outputLines.some((line) => line.includes("Undo 未执行")),
    "the busy-lock log line"
  );
  await waitFor(
    () => stub.messages.some((entry) => entry.level === "warn" && entry.text.includes("撤销未执行")),
    "the user-visible busy warning"
  );
  await new Promise((resolve) => setTimeout(resolve, 50));

  assert.equal(undoRuns, 0, "the undo must not run while another mutation owns the lock");
  assert.equal(git(cwd, ["rev-parse", "HEAD"]), base, "history must be untouched");
  assert.equal((provider as any).mutations.isBusy(), true, "the busy lock must still be held");
  assert.equal(
    (provider as any).mutations.current(),
    owner,
    "the other mutation's lock must be the one that is still held"
  );
  assert.equal(stub.outputLines.some((line) => line.includes("Undo 失败")), false);
  assert.deepEqual(unhandled, [], "a refused undo must not escape as an unhandled rejection");

  (provider as any).mutations.release(owner);
  (provider as any).disarmWatchdog();
});

test("a failing Undo from the missing-lock warning is logged without an unhandled rejection", async (t) => {
  const harness = createHarness(t);
  const { cwd, provider } = harness;
  const { base, lost, undoRecord } = await setupMissingLockWarning(harness);

  let undoCalls = 0;
  (provider as any).undoLatest = async () => {
    undoCalls += 1;
    throw new Error("probe-boom");
  };
  const unhandled = collectUnhandledRejections(t);
  stub.choice = "Undo";

  const audit = (provider as any).reportRewrite(
    cwd,
    "删除 commit (drop)",
    lost,
    1,
    undoRecord
  ) as Promise<boolean>;
  assert.equal(await audit, true, "the warning replaced the success notification");

  await waitFor(
    () => stub.outputLines.some((line) => line.includes("Undo 失败：probe-boom")),
    "the failure log line"
  );
  await new Promise((resolve) => setTimeout(resolve, 50));

  assert.equal(undoCalls, 1, "the undo work runs once under its own lock");
  assert.equal(
    stub.outputLines.some((line) => line.includes("Undo 未执行")),
    false,
    "a failing undo must not be misreported as a busy lock"
  );
  assert.equal((provider as any).mutations.isBusy(), false, "the fresh lock is released after the failure");
  assert.equal(git(cwd, ["rev-parse", "HEAD"]), base, "the failing undo did not touch history");
  assert.deepEqual(unhandled, [], "a rejected undo must not escape as an unhandled rejection");
});

test("the post-rewrite lock audit scans only the rewritten segment", async (t) => {
  const harness = createHarness(t);
  const { cwd, provider, locks } = harness;

  // A shared history several times larger than the rewrite. On 0.9.3 the audit
  // walked all of it on both sides; this test asserts by work done, not
  // wall-clock time. The sizes are kept modest because every commit is a real
  // Git process; the ratio, not the absolute number, is what makes the old
  // all-history walk exceed the bound.
  const shared: string[] = [];
  for (let i = 0; i < 30; i++) {
    shared.push(commitFile(cwd, `shared-${i}.txt`, `shared ${i}\n`, `shared ${i}`));
  }
  const base = commitFile(cwd, "base.txt", "base\n", "base");
  await provider.refresh();
  const root = (provider as any).root as string;

  const segment: string[] = [];
  for (let i = 0; i < 10; i++) {
    segment.push(commitFile(cwd, `segment-${i}.txt`, `segment ${i}\n`, `segment ${i}`));
  }
  const oldTip = segment[segment.length - 1];

  // The commit this rewrite loses: a locked patch that existed before the drop.
  const lostPatchId = await locks.computePatchId(cwd, oldTip);
  assert.ok(lostPatchId, "the dropped commit has a patch-id");
  await locks.lock(root, oldTip, lostPatchId);
  // A lock below the rewrite base must not be re-audited by patch-id either;
  // its hash was never replayed and is still present after the drop.
  const untouched = shared[10];
  await locks.lock(root, untouched, await locks.computePatchId(cwd, untouched));

  git(cwd, ["reset", "--hard", "HEAD~1"]);

  const original = locks.computePatchIds.bind(locks);
  let scanned = 0;
  (locks as any).computePatchIds = async (repo: string, hashes: readonly string[]) => {
    scanned += hashes.length;
    return original(repo, hashes);
  };
  let warned: boolean;
  try {
    warned = await (provider as any).reportRewrite(
      cwd,
      "删除 commit (drop)",
      oldTip,
      1,
      undefined,
      { root: false, base }
    );
  } finally {
    (locks as any).computePatchIds = original;
  }

  assert.equal(warned, true, "a genuinely lost locked patch is still reported");
  const warning = stub.messages
    .filter((entry) => entry.level === "warn" && entry.text.includes("改写后未找到"))
    .at(-1)!;
  assert.ok(warning, "the missing-lock warning names the lost patch");
  assert.match(warning.text, /^删除 commit \(drop\)：改写后未找到/);
  // The warning points at the lost patch-id, not at an out-of-range lock the
  // rebase never touched. The untouched hash is checked by presence instead of
  // being re-enumerated, so it must not appear as lost.
  assert.match(warning.text, new RegExp(`patch ${lostPatchId.slice(0, 10)}`));
  assert.doesNotMatch(
    warning.text,
    new RegExp(`commit ${untouched.slice(0, 10)}`),
    "an out-of-range lock whose hash is still reachable must not be reported as lost"
  );
  // 10 commits before the tip and 9 after the drop. The shared history must not
  // be touched: a full walk would be ~2x that plus 19.
  assert.ok(
    scanned <= 2 * segment.length,
    `the audit scanned ${scanned} commits; it must stay inside the rewritten ${segment.length}-commit segment`
  );
  assert.ok(
    scanned < shared.length,
    `the audit scanned ${scanned} commits, which means it still walked the ${shared.length}-commit shared history`
  );
});

test("a root-commit upstream is audited as a bounded fallback, not an unbounded exact range", async (t) => {
  const harness = createHarness(t);
  const { cwd, provider, locks } = harness;

  // `resolveBase` reports the root commit as a normal base when upstream is the
  // root, because the root itself is not in the rendered range. Treating that
  // as an exact boundary made the "bounded" audit walk the entire branch.
  // The chain is larger than the scan cap, so an unbounded audit and a capped
  // one are distinguishable by work done as well as by the truncation notice.
  const chain = commitChainFast(cwd, 520, "root");
  const rootCommit = chain[0];
  await provider.refresh();
  const root = (provider as any).root as string;

  const oldTip = chain[chain.length - 1];
  const lostPatchId = await locks.computePatchId(cwd, oldTip);
  assert.ok(lostPatchId, "the dropped commit has a patch-id");
  await locks.lock(root, oldTip, lostPatchId);
  git(cwd, ["reset", "--hard", "HEAD~1"]);

  const original = locks.computePatchIds.bind(locks);
  let scanned = 0;
  (locks as any).computePatchIds = async (repo: string, hashes: readonly string[]) => {
    scanned += hashes.length;
    return original(repo, hashes);
  };
  let warned: boolean;
  try {
    warned = await (provider as any).reportRewrite(
      cwd,
      "删除 commit (drop)",
      oldTip,
      1,
      undefined,
      { root: false, base: rootCommit }
    );
  } finally {
    (locks as any).computePatchIds = original;
  }

  assert.equal(warned, true, "a bounded but incomplete audit must not report success");
  const warning = stub.messages
    .filter((entry) => entry.level === "warn" && entry.text.includes("审计未完成"))
    .at(-1);
  assert.ok(warning, "the truncated audit is reported as incomplete");
  assert.match(
    warning.text,
    /rebase 起点是仓库根 commit/,
    "the warning explains why the audit could not cover the whole branch"
  );
  assert.doesNotMatch(
    warning.text,
    /改写后未找到/,
    "a truncated scan must not claim a confirmed loss"
  );
  assert.ok(
    stub.outputLines.some((line) => line.includes("锁定 patch 审计被截断：rebase 起点是仓库根 commit")),
    "the truncation is logged with the structural reason"
  );
  assert.ok(
    scanned <= 2 * LOCK_AUDIT_SCAN_LIMIT,
    `the audit patch-id'd ${scanned} commits; each side must stay within the ${LOCK_AUDIT_SCAN_LIMIT}-commit cap`
  );
  assert.ok(
    scanned < chain.length + (chain.length - 1),
    `the audit patch-id'd ${scanned} commits; the whole-branch shape would cover ${chain.length + chain.length - 1}`
  );
});

test("a truncated lock audit cannot report the rewrite as success", async (t) => {
  const harness = createHarness(t);
  const { cwd, provider, locks } = harness;

  // A hash-only lock on a commit well below the scan window. The audit
  // truncates, skips the out-of-range hash probes (an unscanned hash cannot be
  // distinguished from a lost one), and used to return false: the caller then
  // showed "已完成" even though the lost lock was never looked for.
  const commits = commitChainFast(cwd, LOCK_AUDIT_SCAN_LIMIT + 8, "many");
  const oldTip = commits[commits.length - 1];
  const lost = commits[2];
  await provider.refresh();
  const root = (provider as any).root as string;
  await locks.lock(root, lost);

  // Remove the locked commit and everything above it; it is genuinely gone.
  git(cwd, ["reset", "--hard", commits[1]]);

  let warned: boolean;
  warned = await (provider as any).reportRewrite(
    cwd,
    "删除 commit (drop)",
    oldTip,
    commits.length - 2,
    undefined,
    { root: true }
  );

  assert.equal(warned, true, "an incomplete audit replaces the success notification");
  const warning = stub.messages
    .filter((entry) => entry.level === "warn" && entry.text.includes("审计未完成"))
    .at(-1);
  assert.ok(warning, "the user is told that the audit did not complete");
  assert.match(warning.text, /改写已完成，但锁定 patch 审计未完成/);
  assert.match(warning.text, /无法确认没有锁定 patch 丢失/);
  assert.doesNotMatch(
    warning.text,
    /改写后未找到/,
    "the unscanned hash must not be presented as a confirmed loss"
  );
  assert.ok(
    stub.outputLines.some((line) => line.includes("锁定 patch 审计被截断")),
    "the truncation is logged"
  );
  assert.equal(
    stub.messages.some((entry) => entry.level === "info" && entry.text.includes("已完成")),
    false,
    "only two complete scans may lead to a success notification"
  );
});

test("a rewrite longer than the old 32-commit cap no longer warns when every locked patch survives", async (t) => {
  const harness = createHarness(t);
  const { cwd, provider, locks } = harness;

  // A normal replay of 40 commits: same contents, different commit ids. The
  // old 32-commit scan cap covered only part of each side and therefore raised
  // "audit incomplete" even though every patch was preserved.
  commitFile(cwd, "p21-root.txt", "root\n", "root");
  const base = commitFile(cwd, "p21-base.txt", "base\n", "base");
  const before = commitChainFast(cwd, 40, "p21-seg");
  const oldTip = before[before.length - 1];
  await provider.refresh();
  const root = (provider as any).root as string;

  const locked = before[20];
  const lockedPatchId = await locks.computePatchId(cwd, locked);
  assert.ok(lockedPatchId, "the locked commit has a patch-id");
  await locks.lock(root, locked, lockedPatchId);

  // Replay the same diffs with different commit timestamps, as a rebase does.
  git(cwd, ["reset", "--hard", base]);
  const after = commitChainFast(cwd, 40, "p21-seg", 1700010000);
  assert.notEqual(after[20], locked, "the replay must produce new commit ids");

  const warned = await (provider as any).reportRewrite(
    cwd,
    "rebase",
    oldTip,
    after.length,
    undefined,
    { root: false, base }
  );

  assert.equal(warned, false, "a complete audit with no lost patch must not warn");
  assert.equal(
    stub.messages.some((entry) => entry.level === "warn" && entry.text.includes("审计未完成")),
    false,
    "40 replayed commits must fit inside the scan cap"
  );
  assert.equal(
    stub.messages.some((entry) => entry.level === "info" && entry.text.includes("已完成")),
    true,
    "the rewrite is reported as successful"
  );
});

test("all out-of-range lock hashes are checked instead of stopping at the old 16-hash limit", async (t) => {
  const harness = createHarness(t);
  const { cwd, provider, locks } = harness;

  const rootCommit = commitFile(cwd, "p22-root.txt", "root\n", "root");
  const base = commitFile(cwd, "p22-base.txt", "base\n", "base");
  const shared = commitChainFast(cwd, 20, "p22-shared");
  const segment = commitChainFast(cwd, 4, "p22-seg");
  const oldTip = segment[segment.length - 1];
  await provider.refresh();
  const root = (provider as any).root as string;

  // All 20 locks are outside the rewritten segment (base..tip) but still
  // reachable from both tips, so none of them is lost. The old hard limit of 16
  // turned this into "audit incomplete" without checking the last four.
  const patchIds = await locks.computePatchIds(cwd, shared);
  for (const hash of shared) {
    const patchId = patchIds.get(hash);
    assert.ok(patchId, "each shared commit has a patch-id");
    await locks.lock(root, hash, patchId);
  }
  assert.equal(locks.lockedHashes(root).size, 20, "the fixture has 20 out-of-range locks");

  git(cwd, ["reset", "--hard", "HEAD~1"]);

  const realCheck = locks.checkCommitObjects.bind(locks);
  let checkCalls = 0;
  let checkedHashes = 0;
  (locks as any).checkCommitObjects = async (repo: string, hashes: readonly string[]) => {
    checkCalls += 1;
    checkedHashes += hashes.length;
    return realCheck(repo, hashes);
  };
  let warned: boolean;
  try {
    warned = await (provider as any).reportRewrite(
      cwd,
      "删除 commit (drop)",
      oldTip,
      1,
      undefined,
      { root: false, base }
    );
  } finally {
    (locks as any).checkCommitObjects = realCheck;
  }

  assert.equal(warned, false, "20 reachable out-of-range locks must not make the audit incomplete");
  assert.equal(checkCalls, 1, "all out-of-range locks share one cat-file process");
  assert.equal(checkedHashes, 20, "the single process checks every out-of-range lock");
  assert.equal(
    stub.messages.some((entry) => entry.level === "warn"),
    false,
    "no warning is shown when all out-of-range locks are still reachable"
  );
  assert.equal(
    stub.messages.some((entry) => entry.level === "info" && entry.text.includes("已完成")),
    true,
    "the rewrite is reported as successful"
  );
});

test("a 120-lock out-of-range set stays one batch process and remains fast", async (t) => {
  const harness = createHarness(t);
  const { cwd, provider, locks } = harness;

  commitFile(cwd, "p22b-root.txt", "root\n", "root");
  const base = commitFile(cwd, "p22b-base.txt", "base\n", "base");
  const shared = commitChainFast(cwd, 120, "p22b-shared");
  const segment = commitChainFast(cwd, 4, "p22b-seg");
  const oldTip = segment[segment.length - 1];
  await provider.refresh();
  const root = (provider as any).root as string;

  const patchIds = await locks.computePatchIds(cwd, shared);
  for (const hash of shared) {
    const patchId = patchIds.get(hash);
    assert.ok(patchId, "each shared commit has a patch-id");
    await locks.lock(root, hash, patchId);
  }
  assert.equal(locks.lockedHashes(root).size, 120, "the fixture has 120 out-of-range locks");

  git(cwd, ["reset", "--hard", "HEAD~1"]);

  const realCheck = locks.checkCommitObjects.bind(locks);
  let checkCalls = 0;
  let checkedHashes = 0;
  (locks as any).checkCommitObjects = async (repo: string, hashes: readonly string[]) => {
    checkCalls += 1;
    checkedHashes += hashes.length;
    return realCheck(repo, hashes);
  };
  let warned: boolean;
  const startedAt = Date.now();
  try {
    warned = await (provider as any).reportRewrite(
      cwd,
      "删除 commit (drop)",
      oldTip,
      1,
      undefined,
      { root: false, base }
    );
  } finally {
    (locks as any).checkCommitObjects = realCheck;
  }
  const auditMs = Date.now() - startedAt;
  t.diagnostic(`120-lock out-of-range audit: ${auditMs} ms`);

  assert.equal(warned, false, "120 reachable out-of-range locks must not make the audit incomplete");
  assert.equal(checkCalls, 1, "the lock count must not change the number of cat-file processes");
  assert.equal(checkedHashes, 120, "the single process covers all 120 locks");
  assert.ok(auditMs < 60_000, `120-lock audit took ${auditMs} ms, too close to the 90 s watchdog`);
  assert.equal(
    stub.messages.some((entry) => entry.level === "info" && entry.text.includes("已完成")),
    true,
    "the rewrite is reported as successful"
  );
});

test("an unreadable out-of-range lock is reported as indeterminate, never as a confirmed loss", async (t) => {
  const harness = createHarness(t);
  const { cwd, provider, locks } = harness;

  commitFile(cwd, "p22c-root.txt", "root\n", "root");
  const base = commitFile(cwd, "p22c-base.txt", "base\n", "base");
  commitChainFast(cwd, 4, "p22c-seg");
  const oldTip = git(cwd, ["rev-parse", "HEAD"]);
  await provider.refresh();
  const root = (provider as any).root as string;

  const missingHash = "f".repeat(40);
  await locks.lock(root, missingHash);
  git(cwd, ["reset", "--hard", "HEAD~1"]);

  const warned = await (provider as any).reportRewrite(
    cwd,
    "删除 commit (drop)",
    oldTip,
    1,
    undefined,
    { root: false, base }
  );

  assert.equal(warned, true, "an unreadable out-of-range lock must not report success");
  const warning = stub.messages
    .filter((entry) => entry.level === "warn" && entry.text.includes("审计未完成"))
    .at(-1);
  assert.ok(warning, "the audit is reported as incomplete");
  assert.match(warning.text, /范围外锁定 commit 无法读取/);
  assert.doesNotMatch(warning.text, /改写后未找到/, "a missing object is not a confirmed loss");
  assert.equal(
    stub.messages.some((entry) => entry.level === "info" && entry.text.includes("已完成")),
    false,
    "an inconclusive check cannot produce the success notification"
  );
});

test("a cold cache still matches a persisted lock on a rename commit and warns when it is dropped", async (t) => {
  const harness = createHarness(t);
  const { cwd, provider, locks } = harness;

  commitFile(cwd, "cold-root.txt", "root\n", "root");
  const base = commitFile(cwd, "cold-base.txt", "base\n", "base");
  commitFile(cwd, "cold-before-rename.txt", "rename payload\nsecond line\n", "before rename");
  git(cwd, ["mv", "cold-before-rename.txt", "cold-after-rename.txt"]);
  git(cwd, ["commit", "-qm", "pure rename"]);
  const rename = git(cwd, ["rev-parse", "HEAD"]);

  await provider.refresh();
  const root = (provider as any).root as string;
  const storedPatchId = await locks.computePatchId(cwd, rename);
  assert.ok(storedPatchId, "the rename commit has a single-path patch-id");
  await locks.lock(root, rename, storedPatchId);

  // Cold cache, persisted lock: the audit must recompute the rename commit's
  // patch-id through the batch path and still recognize the stored identity.
  git(cwd, ["reset", "--hard", base]);
  clearPatchIdCache();

  try {
    const warned = await (provider as any).reportRewrite(
      cwd,
      "删除 commit (drop)",
      rename,
      1,
      undefined,
      { root: false, base }
    );

    assert.equal(warned, true, "a dropped locked rename must warn, not report success");
    const warning = stub.messages
      .filter((entry) => entry.level === "warn" && entry.text.includes("改写后未找到"))
      .at(-1);
    assert.ok(warning, "the warning names the lost locked rename patch");
    assert.match(warning.text, new RegExp(`patch ${storedPatchId.slice(0, 10)}`));
    assert.equal(
      stub.messages.some((entry) => entry.level === "info" && entry.text.includes("已完成")),
      false,
      "batch/single disagreement must not silently report the rewrite as successful"
    );
  } finally {
    clearPatchIdCache();
  }
});

test("Undo on the missing-lock warning runs once under a free lock", async (t) => {
  const harness = createHarness(t);
  const { cwd, provider } = harness;
  const { base, lost, undoRecord } = await setupMissingLockWarning(harness);

  let undoCalls = 0;
  (provider as any).undoLatest = async () => {
    undoCalls += 1;
  };
  const unhandled = collectUnhandledRejections(t);
  stub.choice = "Undo";

  const audit = (provider as any).reportRewrite(
    cwd,
    "删除 commit (drop)",
    lost,
    1,
    undoRecord
  ) as Promise<boolean>;
  assert.equal(await audit, true, "the warning replaced the success notification");

  await waitFor(() => undoCalls === 1, "the undo work to run");
  await new Promise((resolve) => setTimeout(resolve, 50));

  assert.equal(undoCalls, 1, "the undo work runs exactly once");
  assert.equal(
    stub.outputLines.some((line) => line.includes("Undo 未执行")),
    false,
    "a successful undo must not be reported as a busy lock"
  );
  assert.equal(
    stub.outputLines.some((line) => line.includes("Undo 失败")),
    false,
    "a successful undo must not be reported as a failure"
  );
  assert.equal((provider as any).mutations.isBusy(), false, "the fresh lock is released after the undo");
  assert.equal(git(cwd, ["rev-parse", "HEAD"]), base, "the stubbed undo does not touch history");
  assert.deepEqual(unhandled, []);
});
