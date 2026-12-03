import assert from "node:assert/strict";
import test from "node:test";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { createExtensionContext, installVscodeStub, resetStub, stub, vscodeStub } from "./helpers/vscodeStub";

installVscodeStub();

const { RebaseViewProvider } = require("../src/ui/rebaseViewProvider") as typeof import("../src/ui/rebaseViewProvider");
const { LockStore } = require("../src/lock/lockStore") as typeof import("../src/lock/lockStore");
const { createGitContentRequestStore } =
  require("../src/ui/gitDiffRequestState") as typeof import("../src/ui/gitDiffRequestState");
const { createGeneratedDiffSnapshotStore } =
  require("../src/ui/generatedDiffDocument") as typeof import("../src/ui/generatedDiffDocument");
const { commitFile, createRepo, git, removeRepo } =
  require("./helpers/gitTestRepo") as typeof import("./helpers/gitTestRepo");
const { executeRebase, resolveBase } =
  require("../src/git/rebaseEngine") as typeof import("../src/git/rebaseEngine");

const SELECTED_REPOSITORY_KEY = "gitRebaseVisual.selectedRepository";

type Provider = InstanceType<typeof RebaseViewProvider>;

interface Harness {
  provider: Provider;
  posted: any[];
}

function createProvider(ctx: ReturnType<typeof createExtensionContext>): Harness {
  const provider = new RebaseViewProvider(
    ctx as any,
    new LockStore(ctx.globalState as any),
    createGitContentRequestStore(),
    createGeneratedDiffSnapshotStore()
  );
  const posted: any[] = [];
  (provider as any).view = {
    webview: { postMessage: (msg: any) => posted.push(msg) },
    visible: true,
    onDidChangeVisibility: () => ({ dispose() {} }),
    onDidDispose: () => ({ dispose() {} }),
  };
  return { provider, posted };
}

function lastState(posted: any[]): any {
  const states = posted.filter((message) => message?.type === "state");
  assert.ok(states.length > 0, "the provider posted a state frame");
  return states[states.length - 1];
}

function folder(fsPath: string, name: string): { uri: { fsPath: string }; name: string } {
  return { uri: { fsPath }, name };
}

function createPlainFolder(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "grv-plain-"));
}

function makeRepo(branch: string, subjects: string[]): string {
  const repo = createRepo();
  for (const subject of subjects) {
    commitFile(repo, `${subject}.txt`, `${subject}\n`, subject);
  }
  git(repo, ["branch", "-m", branch]);
  // Git reports the canonical (long, forward-slash) path on Windows while
  // `os.tmpdir()` can hand back the 8.3 form. Tests compare roots, so use the
  // same canonical answer the provider receives from `rev-parse`.
  return git(repo, ["rev-parse", "--show-toplevel"]);
}

async function settle(provider: Provider): Promise<void> {
  await (provider as any).recoveryPass?.catch?.(() => undefined);
  (provider as any).view = undefined;
}

/**
 * Pauses a rebase through the provider, exactly like a real drop/edit: the
 * Undo checkpoint and the per-repository pending record are created by the
 * production path, not seeded by the test.
 */
async function pauseThroughProvider(provider: Provider, repo: string): Promise<void> {
  const items = [...(provider as any).commits].reverse().map((commit: any, index: number) => ({
    hash: commit.hash,
    action: index === 0 ? ("edit" as const) : ("pick" as const),
    subject: commit.subject,
  }));
  const outcome = await (provider as any).runRebase(repo, {
    items,
    operation: "测试停靠",
    affectedCount: 1,
  });
  assert.equal(outcome?.stopped, true, "the provider rebase pauses at the edit stop");
}

/** Pauses a rebase that this extension did not start (e.g. one run in a terminal). */
async function pauseExternally(repo: string): Promise<void> {
  const hashes = git(repo, ["rev-list", "--reverse", "HEAD"]).split("\n").filter(Boolean);
  const outcome = await executeRebase(repo, {
    items: hashes.map((hash, index) => ({
      hash,
      action: index === 0 ? ("edit" as const) : ("pick" as const),
      subject: `external commit ${index}`,
    })),
    onto: await resolveBase(repo, hashes[0]),
  });
  assert.equal(outcome.stopped, true, `the external rebase pauses: ${outcome.message}`);
}

function pendingUndo(provider: Provider, repo: string): any {
  return (provider as any).undo
    .records()
    .find((record: any) => record.repository === repo && record.status === "pending");
}

async function removeTree(...paths: string[]): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 50));
  for (const value of paths) {
    try {
      removeRepo(value);
    } catch {
      // A live child holding a temp directory is not a test failure.
    }
  }
}

test("resolves a repository behind a non-repository folder 0 and lists every folder's repo", async () => {
  resetStub();
  const plain = createPlainFolder();
  const alpha = makeRepo("alpha-branch", ["alpha-1", "alpha-2"]);
  const beta = makeRepo("beta-branch", ["beta-1"]);
  stub.workspaceFolders = [folder(plain, "folder-a"), folder(alpha, "folder-b"), folder(beta, "folder-c")];
  stub.config["gitRebaseVisual.commitRange"] = "all";
  const ctx = createExtensionContext();
  const { provider, posted } = createProvider(ctx);
  try {
    await provider.refresh();
    const state = lastState(posted);
    assert.equal(state.error, undefined, `no error; got ${JSON.stringify(state.error)}`);
    assert.equal(state.workspaceFolderCount, 3);
    assert.deepEqual(state.repositories.map((repo: any) => repo.root), [alpha, beta]);
    assert.deepEqual(state.repositories.map((repo: any) => repo.label), ["folder-b", "folder-c"]);
    assert.equal(state.selectedRepository, alpha, "folder 0 is not a repo, so the first resolving folder wins");
    assert.equal(state.branchName, "alpha-branch");
    assert.ok(state.commits.some((commit: any) => commit.subject === "alpha-1"));
    assert.ok(!state.commits.some((commit: any) => commit.subject === "beta-1"));
    assert.equal(ctx.workspaceState.get(SELECTED_REPOSITORY_KEY), alpha);
  } finally {
    await settle(provider);
    await removeTree(plain, alpha, beta);
  }
});

test("shows one entry when two folders resolve to the same repository root", async () => {
  resetStub();
  const repo = makeRepo("alpha-branch", ["alpha-1"]);
  const subdir = path.join(repo, "sub");
  fs.mkdirSync(subdir);
  stub.workspaceFolders = [folder(repo, "alpha"), folder(subdir, "alpha-sub")];
  stub.config["gitRebaseVisual.commitRange"] = "all";
  const ctx = createExtensionContext();
  const { provider, posted } = createProvider(ctx);
  try {
    await provider.refresh();
    const state = lastState(posted);
    assert.equal(state.error, undefined);
    assert.equal(state.repositories.length, 1, "same root is deduped, including a subdirectory folder");
    assert.equal(state.repositories[0].root, repo);
    assert.equal(state.repositories[0].label, "alpha + alpha-sub");
    assert.equal(state.selectedRepository, repo);
  } finally {
    await settle(provider);
    await removeTree(repo);
  }
});

test("switching repositories rebinds branch, commits, and the persisted root", async () => {
  resetStub();
  const alpha = makeRepo("alpha-branch", ["alpha-1", "alpha-2"]);
  const beta = makeRepo("beta-branch", ["beta-1", "beta-2"]);
  stub.workspaceFolders = [folder(alpha, "alpha"), folder(beta, "beta")];
  stub.config["gitRebaseVisual.commitRange"] = "all";
  const ctx = createExtensionContext();
  const { provider, posted } = createProvider(ctx);
  try {
    await provider.refresh();
    assert.equal(lastState(posted).selectedRepository, alpha);
    assert.equal(lastState(posted).branchName, "alpha-branch");

    posted.length = 0;
    await (provider as any).onMessage({ type: "selectRepository", root: beta, source: "webview:ui" });
    let state = lastState(posted);
    assert.equal(state.selectedRepository, beta);
    assert.equal(state.branchName, "beta-branch");
    assert.ok(state.commits.some((commit: any) => commit.subject === "beta-1"));
    assert.ok(!state.commits.some((commit: any) => commit.subject === "alpha-1"));
    assert.equal(ctx.workspaceState.get(SELECTED_REPOSITORY_KEY), beta);
    assert.ok(stub.mementoWrites.some((write) => write.key === SELECTED_REPOSITORY_KEY && write.value === beta));

    posted.length = 0;
    await (provider as any).onMessage({ type: "selectRepository", root: alpha, source: "webview:ui" });
    state = lastState(posted);
    assert.equal(state.selectedRepository, alpha);
    assert.equal(state.branchName, "alpha-branch");
    assert.ok(state.commits.some((commit: any) => commit.subject === "alpha-1"));
  } finally {
    await settle(provider);
    await removeTree(alpha, beta);
  }
});

test("a persisted choice survives a simulated reload with a fresh provider", async () => {
  resetStub();
  const alpha = makeRepo("alpha-branch", ["alpha-1"]);
  const beta = makeRepo("beta-branch", ["beta-1"]);
  stub.workspaceFolders = [folder(alpha, "alpha"), folder(beta, "beta")];
  stub.config["gitRebaseVisual.commitRange"] = "all";
  const firstCtx = createExtensionContext();
  const first = createProvider(firstCtx);
  try {
    await first.provider.refresh();
    await (first.provider as any).onMessage({ type: "selectRepository", root: beta, source: "webview:ui" });
    assert.equal(firstCtx.workspaceState.get(SELECTED_REPOSITORY_KEY), beta);
    await settle(first.provider);

    // New host objects, new provider, same workspace memento: this is the state
    // VS Code restores after a window reload.
    const secondCtx = createExtensionContext();
    (secondCtx as any).workspaceState = firstCtx.workspaceState;
    const second = createProvider(secondCtx);
    try {
      await second.provider.refresh();
      const state = lastState(second.posted);
      assert.equal(state.selectedRepository, beta, "persisted root wins over folder order");
      assert.equal(state.branchName, "beta-branch");
      assert.ok(state.commits.some((commit: any) => commit.subject === "beta-1"));
    } finally {
      await settle(second.provider);
    }
  } finally {
    await removeTree(alpha, beta);
  }
});

test("a valid stored selection is not reported as missing on later polls", async () => {
  resetStub();
  const alpha = makeRepo("alpha-branch", ["alpha-1"]);
  const beta = makeRepo("beta-branch", ["beta-1"]);
  stub.workspaceFolders = [folder(alpha, "alpha"), folder(beta, "beta")];
  stub.config["gitRebaseVisual.commitRange"] = "all";
  const ctx = createExtensionContext();
  const { provider, posted } = createProvider(ctx);
  const missingLogs = () => stub.outputLines.filter((line) => line.includes("已保存的仓库"));
  try {
    await provider.refresh();
    await (provider as any).onMessage({ type: "selectRepository", root: beta, source: "webview:ui" });
    assert.equal(ctx.workspaceState.get(SELECTED_REPOSITORY_KEY), beta);
    assert.equal(missingLogs().length, 0, "a confirmed switch is not a fallback from a missing repository");

    // The 1.5 s poll must be silent while the stored root and the live root are
    // the same repository. The bug this locks: `storedMissing` was set to the
    // stored root unconditionally, so every refresh logged
    // "已保存的仓库 <beta> 不在当前工作区，改选 <beta>".
    for (let index = 0; index < 4; index += 1) {
      await provider.refresh();
      assert.equal(
        missingLogs().length,
        0,
        `poll ${index + 1} did not report the saved repository as missing`
      );
    }
    assert.equal(lastState(posted).selectedRepository, beta);
    assert.equal((provider as any).root, beta);
  } finally {
    await settle(provider);
    await removeTree(alpha, beta);
  }
});

test("a stored root that disappeared falls back, updates the memento, and never reuses the stale root", async () => {
  resetStub();
  const alpha = makeRepo("alpha-branch", ["alpha-1"]);
  const beta = makeRepo("beta-branch", ["beta-1"]);
  stub.workspaceFolders = [folder(alpha, "alpha"), folder(beta, "beta")];
  stub.config["gitRebaseVisual.commitRange"] = "all";
  const ctx = createExtensionContext();
  const { provider, posted } = createProvider(ctx);
  try {
    await provider.refresh();
    await (provider as any).onMessage({ type: "selectRepository", root: beta, source: "webview:ui" });
    assert.equal((provider as any).root, beta);

    // The beta workspace folder is removed (as when a user closes a root).
    stub.workspaceFolders = [folder(alpha, "alpha")];
    posted.length = 0;
    await provider.refresh();
    const state = lastState(posted);
    assert.equal(state.error, undefined);
    assert.equal(state.selectedRepository, alpha, "falls back to the remaining repository");
    assert.equal(state.branchName, "alpha-branch");
    assert.equal((provider as any).root, alpha, "the stale beta root is cleared");
    assert.equal((provider as any).cwd(), alpha);
    assert.equal(ctx.workspaceState.get(SELECTED_REPOSITORY_KEY), alpha);
    const missingLogs = () => stub.outputLines.filter((line) => line.includes("已保存的仓库"));
    assert.equal(missingLogs().length, 1, "a genuine stale stored root is reported exactly once");
    assert.ok(missingLogs()[0].includes(beta), "the missing stored root is logged");

    // The fallback persisted the new root, so a later poll has nothing stale to
    // report; the diagnostic must not repeat on the 1.5 s timer.
    posted.length = 0;
    await provider.refresh();
    assert.equal(missingLogs().length, 1, "later polls do not repeat the stale-root diagnostic");
    assert.equal(lastState(posted).selectedRepository, alpha);

    // Removing every repository must clear both the root and the action-visible
    // commit list instead of leaving the old repository runnable.
    const plain = createPlainFolder();
    try {
      stub.workspaceFolders = [folder(plain, "folder-a")];
      posted.length = 0;
      await provider.refresh();
      const empty = lastState(posted);
      assert.equal(empty.error, "Not a git repository.");
      assert.deepEqual(empty.repositories, []);
      assert.equal(empty.selectedRepository, undefined);
      assert.equal((provider as any).root, undefined);
      assert.deepEqual((provider as any).commits, []);
      assert.notEqual((provider as any).cwd(), alpha);
    } finally {
      removeRepo(plain);
    }
  } finally {
    await settle(provider);
    await removeTree(alpha, beta);
  }
});

test("a repository whose .git disappeared is treated as gone, not reused through the root cache", async () => {
  resetStub();
  const alpha = makeRepo("alpha-branch", ["alpha-1"]);
  const beta = makeRepo("beta-branch", ["beta-1"]);
  stub.workspaceFolders = [folder(alpha, "alpha"), folder(beta, "beta")];
  stub.config["gitRebaseVisual.commitRange"] = "all";
  const ctx = createExtensionContext();
  const { provider, posted } = createProvider(ctx);
  try {
    await provider.refresh();
    await (provider as any).onMessage({ type: "selectRepository", root: beta, source: "webview:ui" });
    assert.equal((provider as any).root, beta);

    // The folder still exists in the workspace, but it no longer is a Git
    // repository. `repoRoot`'s session cache would otherwise keep returning it.
    fs.rmSync(path.join(beta, ".git"), { recursive: true, force: true });
    posted.length = 0;
    await provider.refresh();
    const state = lastState(posted);
    assert.equal(state.error, undefined, `fallback repo renders; got ${JSON.stringify(state.error)}`);
    assert.deepEqual(state.repositories.map((repo: any) => repo.root), [alpha]);
    assert.equal(state.selectedRepository, alpha);
    assert.equal((provider as any).root, alpha, "the deleted repository's cached root is not reused");
    assert.equal(ctx.workspaceState.get(SELECTED_REPOSITORY_KEY), alpha);
  } finally {
    await settle(provider);
    await removeTree(alpha, beta);
  }
});

test("no workspace folders reports a clear empty state", async () => {
  resetStub();
  const ctx = createExtensionContext();
  const { provider, posted } = createProvider(ctx);
  try {
    stub.workspaceFolders = [];
    await provider.refresh();
    const state = lastState(posted);
    assert.equal(state.error, "No workspace folder open.");
    assert.deepEqual(state.repositories, []);
    assert.equal(state.workspaceFolderCount, 0);
  } finally {
    await settle(provider);
  }
});

test("all non-repository folders report a clear empty state and drop the stale selection", async () => {
  resetStub();
  const first = createPlainFolder();
  const second = createPlainFolder();
  stub.workspaceFolders = [folder(first, "folder-a"), folder(second, "folder-c")];
  const ctx = createExtensionContext();
  // A previous workspace shape selected a repository that is not reachable now.
  await ctx.workspaceState.update(SELECTED_REPOSITORY_KEY, path.join(first, "removed-repo"));
  const { provider, posted } = createProvider(ctx);
  try {
    await provider.refresh();
    const state = lastState(posted);
    assert.equal(state.error, "Not a git repository.");
    assert.deepEqual(state.repositories, []);
    assert.equal(state.selectedRepository, undefined, "a stale root is not kept for actions");
    assert.equal(state.workspaceFolderCount, 2);
    assert.equal((provider as any).root, undefined);
    assert.deepEqual((provider as any).commits, []);
  } finally {
    await settle(provider);
    await removeTree(first, second);
  }
});

test("the default prefers the active editor's repository, while a persisted choice still wins", async () => {
  resetStub();
  const alpha = makeRepo("alpha-branch", ["alpha-1"]);
  const beta = makeRepo("beta-branch", ["beta-1"]);
  const nested = path.join(beta, "nested");
  fs.mkdirSync(nested);
  stub.workspaceFolders = [folder(alpha, "alpha"), folder(beta, "beta")];
  stub.activeTextEditor = { document: { uri: { fsPath: path.join(nested, "file.ts"), scheme: "file" } } };
  stub.config["gitRebaseVisual.commitRange"] = "all";
  const ctx = createExtensionContext();
  const { provider, posted } = createProvider(ctx);
  try {
    await provider.refresh();
    assert.equal(lastState(posted).selectedRepository, beta, "active editor outranks folder order");

    // The first refresh persisted beta. Opening a file in alpha must not steal
    // the selection on the next poll; only an explicit switch changes it.
    stub.activeTextEditor = { document: { uri: { fsPath: path.join(alpha, "file.ts"), scheme: "file" } } };
    posted.length = 0;
    await provider.refresh();
    assert.equal(lastState(posted).selectedRepository, beta, "the persisted choice survives an active-editor change");
  } finally {
    await settle(provider);
    await removeTree(alpha, beta);
  }
});

test("a switch is rejected while a Git mutation owns the lock", async () => {
  resetStub();
  const alpha = makeRepo("alpha-branch", ["alpha-1"]);
  const beta = makeRepo("beta-branch", ["beta-1"]);
  stub.workspaceFolders = [folder(alpha, "alpha"), folder(beta, "beta")];
  stub.config["gitRebaseVisual.commitRange"] = "all";
  const ctx = createExtensionContext();
  const { provider, posted } = createProvider(ctx);
  try {
    await provider.refresh();
    const acquired = (provider as any).mutations.tryAcquire({
      action: "reorder",
      label: "变基重排",
      source: "webview:reorder",
    });
    assert.equal(acquired.ok, true);
    if (!acquired.ok) return;
    posted.length = 0;
    await (provider as any).onMessage({ type: "selectRepository", root: beta, source: "webview:ui" });
    assert.equal((provider as any).root, alpha, "the busy switch did not rebind the root");
    assert.ok(posted.some((message) => message.type === "inlineToast" && /正在进行/.test(message.message)));
    (provider as any).mutations.forceRelease();
  } finally {
    await settle(provider);
    await removeTree(alpha, beta);
  }
});

test("the default prefers a vscode-remote active editor's repository", async () => {
  resetStub();
  const alpha = makeRepo("alpha-branch", ["alpha-1"]);
  const beta = makeRepo("beta-branch", ["beta-1"]);
  const nested = path.join(beta, "nested");
  fs.mkdirSync(nested);
  stub.workspaceFolders = [folder(alpha, "alpha"), folder(beta, "beta")];
  // Remote-SSH / remote Linux documents are `vscode-remote`, not `file`, but
  // their `fsPath` is the absolute path on that host. The default must not fall
  // back to folder 0 just because the scheme differs.
  stub.activeTextEditor = {
    document: { uri: vscodeStub.Uri.from({ scheme: "vscode-remote", path: path.join(nested, "file.ts") }) },
  };
  stub.config["gitRebaseVisual.commitRange"] = "all";
  const ctx = createExtensionContext();
  const { provider, posted } = createProvider(ctx);
  try {
    await provider.refresh();
    assert.equal(lastState(posted).selectedRepository, beta, "a remote active editor selects its repository");
  } finally {
    await settle(provider);
    await removeTree(alpha, beta);
  }
});

test("a failed selection write keeps the live choice and surfaces a visible notice", async () => {
  resetStub();
  const alpha = makeRepo("alpha-branch", ["alpha-1"]);
  const beta = makeRepo("beta-branch", ["beta-1"]);
  stub.workspaceFolders = [folder(alpha, "alpha"), folder(beta, "beta")];
  stub.config["gitRebaseVisual.commitRange"] = "all";
  const ctx = createExtensionContext();
  const { provider, posted } = createProvider(ctx);
  try {
    await provider.refresh();
    assert.equal(ctx.workspaceState.get(SELECTED_REPOSITORY_KEY), alpha);

    stub.mementoUpdateHook = (key) => {
      if (key === SELECTED_REPOSITORY_KEY) throw new Error("simulated storage failure");
    };
    posted.length = 0;
    await (provider as any).onMessage({ type: "selectRepository", root: beta, source: "webview:ui" });

    assert.equal((provider as any).root, beta, "the live session keeps the chosen root");
    assert.equal(lastState(posted).selectedRepository, beta);
    assert.ok(
      posted.some((message) => message.type === "inlineToast" && message.level === "warn"),
      "the failed write is visible in the sidebar, not only in the log"
    );
    assert.equal(ctx.workspaceState.get(SELECTED_REPOSITORY_KEY), alpha, "the failed write left the old value");

    // The next poll must not let the stale stored root win over the live choice.
    posted.length = 0;
    await provider.refresh();
    assert.equal(lastState(posted).selectedRepository, beta, "a poll cannot revert the switch");
    assert.equal((provider as any).cwd(), beta, "actions stay bound to the live repository");
    const frames = posted.filter((message) => message.type === "state");
    assert.ok(frames.length > 0);
    assert.ok(
      frames.every((frame) => frame.selectedRepository === beta),
      "no published frame falls back to the old repository"
    );
  } finally {
    await settle(provider);
    await removeTree(alpha, beta);
  }
});

test("a lagging selection write cannot let the stored root win", async () => {
  resetStub();
  const alpha = makeRepo("alpha-branch", ["alpha-1"]);
  const beta = makeRepo("beta-branch", ["beta-1"]);
  stub.workspaceFolders = [folder(alpha, "alpha"), folder(beta, "beta")];
  stub.config["gitRebaseVisual.commitRange"] = "all";
  const ctx = createExtensionContext();
  const { provider, posted } = createProvider(ctx);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let entered!: () => void;
  const writeStarted = new Promise<void>((resolve) => { entered = resolve; });
  try {
    await provider.refresh();
    assert.equal(ctx.workspaceState.get(SELECTED_REPOSITORY_KEY), alpha);

    stub.mementoUpdateHook = async (key) => {
      if (key !== SELECTED_REPOSITORY_KEY) return;
      entered();
      await gate;
    };
    posted.length = 0;
    const switching = (provider as any).onMessage({
      type: "selectRepository",
      root: beta,
      source: "webview:ui",
    }) as Promise<void>;
    await writeStarted;

    // A poll lands while the write is still in flight: `get` still returns the
    // old stored root. The in-memory choice must outrank it in every frame.
    await provider.refresh();
    assert.equal((provider as any).root, beta);
    const frames = posted.filter((message) => message.type === "state");
    assert.ok(frames.length > 0, "the poll published a frame");
    assert.ok(
      frames.every((frame) => frame.selectedRepository === beta),
      "every frame during the in-flight write names the live repository"
    );
    assert.equal(ctx.workspaceState.get(SELECTED_REPOSITORY_KEY), alpha, "the write has not landed yet");

    release();
    await switching;
    assert.equal(ctx.workspaceState.get(SELECTED_REPOSITORY_KEY), beta, "the serialized write lands");
    posted.length = 0;
    await provider.refresh();
    assert.equal(lastState(posted).selectedRepository, beta);
  } finally {
    release();
    await settle(provider);
    await removeTree(alpha, beta);
  }
});

test("Continue in another repository cannot complete a paused rewrite that belongs elsewhere", async () => {
  resetStub();
  const alpha = makeRepo("alpha-branch", ["alpha-1", "alpha-2"]);
  const beta = makeRepo("beta-branch", ["beta-1", "beta-2"]);
  stub.workspaceFolders = [folder(alpha, "alpha"), folder(beta, "beta")];
  stub.config["gitRebaseVisual.commitRange"] = "all";
  const ctx = createExtensionContext();
  const { provider, posted } = createProvider(ctx);
  try {
    await provider.refresh();
    await pauseThroughProvider(provider, alpha);
    const alphaUndo = pendingUndo(provider, alpha);
    assert.ok(alphaUndo, "alpha's pause created an Undo checkpoint");

    // Beta is independently paused (as if started in a terminal), so the panel
    // really does show Continue for beta.
    await pauseExternally(beta);
    posted.length = 0;
    await (provider as any).onMessage({ type: "selectRepository", root: beta, source: "webview:ui" });
    assert.equal((provider as any).root, beta, "switching while a rewrite is paused is allowed");

    await (provider as any).onMessage({ type: "continueRebase", source: "webview:ui" });

    const alphaRecord = (provider as any).undo.records().find((record: any) => record.id === alphaUndo.id);
    assert.equal(alphaRecord.status, "pending", "beta's Continue must not complete alpha's Undo record");
    assert.equal(alphaRecord.afterTip, undefined, "alpha's checkpoint is not completed to beta's tip");
    const alphaPending = (provider as any).pendingRewriteFor?.(alpha);
    assert.ok(alphaPending, "alpha's paused rewrite survives while beta is current");
    assert.equal(alphaPending.oldTip, alphaUndo.beforeTip);

    await (provider as any).onMessage({ type: "selectRepository", root: alpha, source: "webview:ui" });
    assert.equal((provider as any).root, alpha);
    assert.ok((provider as any).pendingRewriteFor?.(alpha), "switching back preserves alpha's paused rewrite");
  } finally {
    await settle(provider);
    await removeTree(alpha, beta);
  }
});

test("Abort in another repository cannot retire a paused rewrite that belongs elsewhere", async () => {
  resetStub();
  const alpha = makeRepo("alpha-branch", ["alpha-1", "alpha-2"]);
  const beta = makeRepo("beta-branch", ["beta-1", "beta-2"]);
  stub.workspaceFolders = [folder(alpha, "alpha"), folder(beta, "beta")];
  stub.config["gitRebaseVisual.commitRange"] = "all";
  const ctx = createExtensionContext();
  const { provider } = createProvider(ctx);
  try {
    await provider.refresh();
    await pauseThroughProvider(provider, alpha);
    const alphaUndo = pendingUndo(provider, alpha);
    assert.ok(alphaUndo, "alpha's pause created an Undo checkpoint");

    await pauseExternally(beta);
    await (provider as any).onMessage({ type: "selectRepository", root: beta, source: "webview:ui" });
    stub.choice = "Abort";
    await (provider as any).onMessage({ type: "abortRebase", source: "webview:ui" });

    const alphaRecord = (provider as any).undo.records().find((record: any) => record.id === alphaUndo.id);
    assert.equal(alphaRecord.status, "pending", "beta's Abort must not retire alpha's Undo record");
    assert.ok((provider as any).pendingRewriteFor?.(alpha), "alpha's paused rewrite survives beta's Abort");
  } finally {
    stub.choice = undefined;
    await settle(provider);
    await removeTree(alpha, beta);
  }
});

test("cwd does not fall back to folder 0 when another repository is selected or several exist", async () => {
  resetStub();
  const alpha = makeRepo("alpha-branch", ["alpha-1"]);
  const beta = makeRepo("beta-branch", ["beta-1"]);
  stub.workspaceFolders = [folder(alpha, "alpha"), folder(beta, "beta")];
  stub.config["gitRebaseVisual.commitRange"] = "all";
  const ctx = createExtensionContext();
  const { provider } = createProvider(ctx);
  try {
    await provider.refresh();
    (provider as any).root = undefined;
    (provider as any).selectedRepository = beta;
    assert.equal((provider as any).cwd(), beta, "the live selection wins");

    (provider as any).selectedRepository = undefined;
    assert.equal(
      (provider as any).cwd(),
      undefined,
      "with several workspace folders and no selection there is no safe default"
    );

    stub.workspaceFolders = [folder(alpha, "alpha")];
    assert.equal((provider as any).cwd(), alpha, "a single-folder workspace has exactly one candidate");
  } finally {
    await settle(provider);
    await removeTree(alpha, beta);
  }
});

test("the webview template exposes the repository bar before the banner", () => {
  resetStub();
  const ctx = createExtensionContext();
  const { provider } = createProvider(ctx);
  const html = (provider as any).html({ asWebviewUri: (uri: unknown) => uri, cspSource: "" });
  assert.match(html, /id="repository-bar"/);
  assert.match(html, /id="repository-select"/);
  assert.match(html, /aria-label="选择 Git 仓库"/);
  assert.ok(html.indexOf('id="repository-bar"') < html.indexOf('id="banner"'));
});
