import * as vscode from "vscode";
import * as fs from "fs";
import * as path from "path";
import {
  Commit,
  getCommits,
  rangeArgvKey,
  resolveRange,
  isRebaseInProgress,
  rebaseStoppedSha,
  rebaseAtEditStop,
  rebaseTodoFiles,
  currentUserEmail,
  authorColorKey,
  rebasingBranch,
  currentBranch,
  repoRoot,
  fullMessage,
  commitDetail,
  workingStatus,
  isDirty,
  conflictedFiles,
  isAncestor,
  isRootCommit,
  checkGitFeature,
  knownGitVersion,
} from "../git/commitLog";
import {
  executeRebase,
  continueRebase,
  abortRebase,
  resolveBase,
  rebaseOntoHash,
  RebaseItem,
  RebaseBase,
} from "../git/rebaseEngine";
import { git, runGit, withPositionals } from "../git/gitRunner";
import {
  getUpstream,
  lockedInPush,
  resolveRefspec,
  pushRefspec,
} from "../git/pushGuard";
import { splitTrailers, applyTrailers } from "../git/message";
import {
  stashPush,
  stashPushKeepIndex,
  stashRestoreForAmend,
  stashRestoreWorktreeAfterAmend,
  stashPopManual,
  commitIndex,
  commitAll,
  readStashList,
} from "../git/worktree";
import { LockStore } from "../lock/lockStore";
import {
  generateMessage,
  generateFromDiff,
  normalizeCommitMessage,
  generatedTextSummary,
  getStagedDiff,
  getWorkingDiff,
} from "../llm/messageGen";
import {
  getRangeConfig,
  getLlmConfig,
  getLlmExtras,
  getPushRefspecTemplate,
  getAutoStash,
  getCollapseLockedRuns,
  isLlmConfigured,
} from "../config";
import {
  RepositoryEntry,
  chooseRepository,
  discoverWorkspaceRepositories,
  editorFileSystemPath,
  findRepository,
} from "../git/repositoryCatalog";
import { currentCommitSelection, rebaseProgressState } from "./rebaseState";
import { branchContext, upstreamNoteDetail } from "./rebasePresentation";
import { describeDeletion, describePush, isDeletionRefspec, pushDestination, pushSource, PushKind } from "./pushNotification";
import {
  deleteUntrackedWorktreeChange,
  discardAllWorktreeChanges,
  getWorktreeChanges,
  restoreWorktreeChange,
  stageAllWorktreeChanges,
  stageWorktreeChange,
  unstageAllWorktreeChanges,
} from "../git/worktreeChanges";
import { requiresCurrentCommitHash, webviewMessageIntent } from "./webviewProtocolState";
import { mutationGateDecision } from "./mutationGate";
import { openCommitFileDiff, openWorktreeDiff } from "./worktreeDiff";
import { GitContentRequestStore } from "./gitDiffRequestState";
import { GeneratedDiffSnapshotStore } from "./generatedDiffDocument";
import { generatedDiffUri } from "./generatedDiffProvider";
import {
  buildGeneratedDiffSnapshot,
  generatedDiffCommits,
  generatedDiffRequestIsCurrent,
} from "./generatedDiffState";
import { applyCommitBinaryStatus, commitDiffPlan, parseCommitChangedFiles } from "./commitDiffState";
import { ensureEditStopTarget, writeEditStopCommit } from "./editStopCommit";
import { validateReorderRequest } from "./rebaseReorderState";
import { nextCanonicalSnapshotRevision } from "./canonicalSnapshot";
import { ComposePanel } from "./composePanel";
import { type RefreshOutcome, refreshFeedback } from "./refreshFeedbackPolicy";
import {
  MutationLock,
  MutationOwner,
  MutationRejection,
  busyInlineMessage,
  busyRejectionMessage,
  mutationActionLabel,
  staleLockDiagnostic,
  staleLockMessage,
} from "./mutationLock";
import { UndoJournal, UndoRecord, undoPreflight } from "../git/undo";
import { redactLogLine } from "../diagnostics/fileLogger";
import { errorDiagnostic, logDiagnostic } from "../diagnostics/diagnostics";
import {
  PendingAppendRecord,
  PendingExtractRecord,
  PendingReconcile,
  reconcilePendingAppend,
  reconcilePendingExtract,
  reconcilePendingStash,
  recoveryCommands,
  resetDecision,
  stashNameForSha,
  stashPresence,
} from "../git/pendingRecovery";
import {
  EMPTY_PENDING_WARNINGS,
  PendingWarningState,
  RecoveryCoordinator,
  clearPendingWarnings,
  currentBannerText,
  dismissPendingWarning,
  observePendingWarning,
  runPendingRecovery,
} from "./pendingRecoveryPolicy";

const PENDING_STASH_KEY = "gitRebaseVisual.pendingStash";
const PENDING_APPEND_KEY = "gitRebaseVisual.pendingAppend";
const PENDING_EXTRACT_KEY = "gitRebaseVisual.pendingExtract";
/** Per-workspace selection, stored as the resolved repository root. */
const SELECTED_REPOSITORY_KEY = "gitRebaseVisual.selectedRepository";
let inlineToastSink: ((message: string, duration?: number) => void) | undefined;
/** One busy-feedback pair per owner per window, so repeated clicks stay quiet. */
const BUSY_FEEDBACK_WINDOW_MS = 2000;
/**
 * Hard cap for each side of the post-rewrite lock audit, exact base or not.
 *
 * An "exact" base is not a size bound: when upstream is the root commit,
 * `resolveBase` returns the root as a normal base, so the rewritten segment is
 * the whole branch. The cap makes the audit's worst case independent of
 * repository size.
 *
 * Patch-ids for a side are computed in one batched pass (`git log --stdin` piped
 * to one `git patch-id`), not two processes per commit. Without batching, a
 * 512-commit side would spawn about 1,024 Git processes; with it, two processes
 * cover the side, so the cap can support realistic multi-hundred-commit rebases
 * without approaching the 90-second mutation watchdog. Truncation beyond the cap
 * is reported as indeterminate, never as success.
 *
 * The original defect audited 3,664 commits in 531 s for a one-commit drop.
 */
export const LOCK_AUDIT_SCAN_LIMIT = 512;

type PendingAppend = PendingAppendRecord;
type PendingExtract = PendingExtractRecord;

interface FromWebview {
  type: string;
  [k: string]: any;
}

/**
 * Context retained while an edit/conflict stop awaits Continue or Abort.
 *
 * `repository` is part of the identity, not decoration: the panel can switch
 * repositories while a rewrite is paused. Continue/Abort must only ever act on
 * the record belonging to the repository they are running in, so a paused
 * rewrite in repo A can never complete A's Undo checkpoint against repo B's tip.
 */
interface PendingRewrite {
  repository: string;
  operation: string;
  oldTip: string | undefined;
  affectedCount: number;
  /** Base of the rebase that produced this pause, for the bounded lock audit. */
  base?: RebaseBase;
  undoRecord?: UndoRecord;
}

export class RebaseViewProvider implements vscode.WebviewViewProvider {
  public static readonly viewType = "gitRebaseVisual.commits";

  private view?: vscode.WebviewView;
  private commits: Commit[] = [];
  private root?: string;
  /** Every distinct repository reachable from the workspace folders, folder order. */
  private repositories: RepositoryEntry[] = [];
  /** Persisted/in-memory selection. `root` may be briefly clear after an error. */
  private selectedRepository?: string;
  /** Folder count is sent to the webview so the switcher can stay hidden when trivial. */
  private workspaceFolderCount = 0;
  /** Owner-identified write lock; replaces the old naked `busy` boolean. */
  private readonly mutations = new MutationLock();
  private watchdog?: NodeJS.Timeout;
  /** Owner the armed watchdog belongs to; guards late cleanup from older work. */
  private watchdogOwnerId?: number;
  /** Last observed rebase progress, used to log state transitions once each. */
  private lastRebaseState?: string;
  /**
   * Recovery performs Git writes, so it is single-flight per persisted record:
   * overlapping poll/event refreshes await the same promise instead of queueing
   * concurrent `stash apply` runs.
   */
  private readonly recovery = new RecoveryCoordinator();
  /** Warnings are emitted once per (stash sha, reason), never once per poll. */
  private pendingWarnings: PendingWarningState = EMPTY_PENDING_WARNINGS;
  /** Recovery banner text shown alongside the normal commit list. */
  private recoveryNotice?: string;
  /** Pending/aborted recovery pass; coalesces overlapping refreshes. */
  private recoveryPass?: Promise<void>;
  /** Backoff state so a record that cannot resolve stops re-probing every poll. */
  private recoveryFailures = 0;
  private recoveryNotBefore = 0;
  /**
   * A refresh requested while it cannot run now: either the write lock is held
   * (a mutation is in flight) or another refresh is already running. The
   * single-flight loop re-runs once with the latest Git state, so requests
   * coalesce instead of piling up and an older run can never overwrite a newer
   * one.
   */
  private refreshQueued = false;
  /** A full refresh (writes allowed) is pending; read-only requests do not set it. */
  private refreshQueuedFull = false;
  private refreshInFlight?: Promise<void>;
  private refreshGeneration = 0;
  /**
   * Request bookkeeping for the manual-refresh toast. A request is "completed"
   * only if a full pump run consumed it; if the write lock was held (or the
   * pump exited while it was), it is still queued and the toast must say so.
   */
  private refreshRequested = 0;
  private refreshSatisfied = 0;
  /**
   * Repeated busy clicks against the same owner must not stack notifications.
   * The id changes for every new operation, and the window is reset when an
   * operation releases the lock, so a new owner always gets its own feedback.
   */
  private busyFeedbackOwnerId?: number;
  private busyFeedbackAt = 0;
  /** Revision of the last fully published actionable commit snapshot. */
  private canonicalRevision = 0;
  /** Equality key for the current history/range/rebase/lock safety snapshot. */
  private canonicalSnapshotKey?: string;
  /** Stable IDs distinguish Compose targets without coupling them to refreshes. */
  private readonly composeTargetRevisions = new Map<string, number>();
  private nextComposeTargetRevision = 1;
  /** Hashes that are protected in the currently rendered canonical snapshot. */
  private lockedHashes = new Set<string>();
  private refreshTimer?: NodeJS.Timeout;
  private statusPoller?: NodeJS.Timeout;
  private statusPollerStarted = false;
  /**
   * Paused rewrites keyed by repository root, never one global slot.
   *
   * A switch is deliberately allowed while a rewrite is paused (browsing another
   * repository mid-rebase is legitimate), so several repositories can each have
   * a pause. A single slot would either lose the record when the next repository
   * pauses or, worse, let Continue/Abort in repo B complete A's record against
   * B's tip. Per-root keys make the isolation structural.
   */
  private readonly pendingRewrites = new Map<string, PendingRewrite>();
  /**
   * Last root this session asked to persist, so a failed write is not retried
   * on every 1.5 s poll. An explicit switch always forces one more attempt.
   */
  private selectionPersistAttempted?: string;
  /** Tail of the serialized selection writes; newest request wins. */
  private selectionPersistTail: Promise<void> = Promise.resolve();
  /** Latest root waiting for the serialized write. */
  private selectionPersistPending?: string;
  /** Root whose persistence failure was already surfaced to the user. */
  private selectionPersistFailureFor?: string;
  private readonly output: vscode.OutputChannel;
  private readonly undo: UndoJournal;
  private readonly statusBar: vscode.StatusBarItem;
  private readonly compose: ComposePanel;
  private generationCancel?: AbortController;
  private readonly commitDiffCache = new Map<string, ReturnType<typeof commitDiffPlan>>();

  constructor(
    private readonly ctx: vscode.ExtensionContext,
    private readonly locks: LockStore,
    private readonly diffRequests: GitContentRequestStore,
    private readonly generatedDiffSnapshots: GeneratedDiffSnapshotStore
  ) {
    this.output = vscode.window.createOutputChannel("Git Rebase Visual");
    // First line identifies the running build. Users can install a stale VSIX
    // from a repo checkout, so the version must be visible without scrolling.
    const buildVersion = String(ctx.extension?.packageJSON?.version ?? "0.0.0");
    this.output.appendLine(
      `Git Rebase Visual ${buildVersion} · git ${knownGitVersion() ?? "unknown"} · ${ctx.extension?.extensionPath ?? "unknown"} · vscode ${vscode.version} · pid ${process.pid}`
    );
    this.undo = new UndoJournal(ctx.workspaceState, ctx.globalState);
    this.statusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 100);
    this.statusBar.command = "gitRebaseVisual.reveal";
    this.statusBar.tooltip = "显示 Git Rebase Visual";
    this.compose = new ComposePanel(
      ctx.extensionUri,
      (message) => this.onMessage(message),
      // Covers a native tab close too, which never posts `closeCompose`.
      () => this.generationCancel?.abort()
    );
    inlineToastSink = (message, duration) => this.postInlineToast(message, duration);
    ctx.subscriptions.push(this.output, this.statusBar, this.compose, new vscode.Disposable(() => {
      if (inlineToastSink) inlineToastSink = undefined;
      this.commitDiffCache.clear();
      this.generatedDiffSnapshots.clear();
    }));
    ctx.subscriptions.push(
      vscode.workspace.onDidChangeConfiguration((event) => {
        if (event.affectsConfiguration("gitRebaseVisual")) this.scheduleRefresh();
      }),
      vscode.workspace.onDidChangeTextDocument(() => this.scheduleRefresh()),
      vscode.workspace.onDidCreateFiles(() => this.scheduleRefresh()),
      vscode.workspace.onDidDeleteFiles(() => this.scheduleRefresh()),
      vscode.workspace.onDidRenameFiles(() => this.scheduleRefresh()),
      vscode.workspace.onDidSaveTextDocument(() => this.scheduleRefresh()),
      vscode.workspace.onDidChangeWorkspaceFolders(() => this.scheduleRefresh()),
      // An editor click lives outside the webview document. Public window/editor
      // events are the only reliable bridge for dismissing an open webview menu.
      vscode.window.onDidChangeActiveTextEditor(() => this.post({ type: "closeMenu", source: "host:activeEditor" })),
      vscode.window.onDidChangeTextEditorSelection(() => this.post({ type: "closeMenu", source: "host:editorSelection" })),
      vscode.window.onDidChangeWindowState(() => this.post({ type: "closeMenu", source: "host:windowState" })),
      new vscode.Disposable(() => {
        if (this.refreshTimer) {
          clearTimeout(this.refreshTimer);
        }
        if (this.statusPoller) {
          clearInterval(this.statusPoller);
        }
        if (this.watchdog) {
          clearTimeout(this.watchdog);
        }
      })
    );
  }

  resolveWebviewView(view: vscode.WebviewView): void {
    this.view = view;
    this.startStatusPolling();
    const stopPolling = () => {
      if (this.statusPoller) {
        clearInterval(this.statusPoller);
        this.statusPoller = undefined;
      }
      if (this.refreshTimer) {
        clearTimeout(this.refreshTimer);
        this.refreshTimer = undefined;
      }
      this.statusPollerStarted = false;
    };
    view.onDidChangeVisibility(() => {
      if (view.visible) {
        this.startStatusPolling();
        void this.refresh();
      } else {
        stopPolling();
      }
    });
    view.onDidDispose(() => {
      stopPolling();
      if (this.view === view) {
        this.view = undefined;
      }
    });
    view.webview.options = {
      enableScripts: true,
      localResourceRoots: [
        vscode.Uri.joinPath(this.ctx.extensionUri, "media"),
      ],
    };
    view.webview.html = this.html(view.webview);
    view.webview.onDidReceiveMessage((m) => this.onMessage(m));
    void this.refresh();
  }

  /**
   * The repository actions must run in, or undefined when none is safe.
   *
   * Multi-root workspaces are why the old `workspaceFolders[0]` fallback was
   * removed: a command/dispatch that ran before the first refresh completed
   * could write to folder 0 while the panel was about to show another
   * repository. Returning undefined makes those callers no-op instead.
   *
   * The single-folder fallback is safe and kept: with exactly one workspace
   * folder there is no second repository the panel could be showing, so folder
   * 0 is the only candidate even before the first selection is published.
   */
  private cwd(): string | undefined {
    const selected = this.root ?? this.selectedRepository;
    if (selected) return selected;
    const folders = vscode.workspace.workspaceFolders;
    return folders?.length === 1 ? folders[0]?.uri.fsPath : undefined;
  }

  private pendingRewriteFor(root: string | undefined): PendingRewrite | undefined {
    return root ? this.pendingRewrites.get(root) : undefined;
  }

  private setPendingRewrite(record: PendingRewrite): void {
    this.pendingRewrites.set(record.repository, record);
  }

  /** Removes and returns the pause for one repository; never another's. */
  private takePendingRewrite(root: string | undefined): PendingRewrite | undefined {
    const record = this.pendingRewriteFor(root);
    if (record && root) this.pendingRewrites.delete(root);
    return record;
  }

  private clearPendingRewrite(root: string | undefined): void {
    if (root) this.pendingRewrites.delete(root);
  }

  /**
   * Drops every action-visible fact tied to a repository. Called when the
   * selected repository errors or changes so an old root can never receive a
   * mutation just because its last successful refresh is still in memory.
   */
  private forgetRepository(root: string | undefined): void {
    if (root) {
      this.diffRequests.invalidateRepository(root);
      this.generatedDiffSnapshots.invalidateRepository(root);
      this.commitDiffCache.clear();
    }
    // `pendingRewrites` is deliberately NOT cleared here. A paused rewrite must
    // survive switching away and back; Continue/Abort look it up by `this.root`
    // and therefore cannot see another repository's record.
    this.root = undefined;
    this.commits = [];
    this.lockedHashes.clear();
    this.canonicalSnapshotKey = undefined;
    this.pendingWarnings = EMPTY_PENDING_WARNINGS;
    this.recoveryNotice = undefined;
    this.recoveryFailures = 0;
    this.recoveryNotBefore = 0;
  }

  private clearSelectedRepository(): void {
    this.forgetRepository(this.root ?? this.selectedRepository);
    this.selectedRepository = undefined;
  }

  /** State fields every webview frame carries so the switcher never goes stale. */
  private repositoryState(): Record<string, unknown> {
    return {
      repositories: this.repositories.map((entry) => ({
        root: entry.root,
        label: entry.label,
        title: entry.title,
      })),
      selectedRepository: this.root ?? this.selectedRepository,
      workspaceFolderCount: this.workspaceFolderCount,
    };
  }

  /**
   * Persists the repository selection, one write at a time and latest-wins.
   *
   * The live selection is authoritative for this session (see
   * `chooseRepository`), so a failed write must not change what the panel
   * shows: it keeps the in-memory choice, logs the failure, and says so in the
   * sidebar. Serializing the writes is what stops an older `update` from
   * landing after a newer one when the user switches twice quickly.
   */
  private persistSelectedRepository(root: string, force = false): Promise<void> {
    if (!force && this.selectionPersistAttempted === root) {
      return Promise.resolve();
    }
    this.selectionPersistAttempted = root;
    this.selectionPersistPending = root;
    const write = async (): Promise<void> => {
      const target = this.selectionPersistPending;
      if (target === undefined) return;
      this.selectionPersistPending = undefined;
      try {
        await this.ctx.workspaceState.update(SELECTED_REPOSITORY_KEY, target);
        if (this.selectionPersistFailureFor === target) {
          this.selectionPersistFailureFor = undefined;
        }
      } catch (error) {
        this.log(
          "repository",
          `保存仓库选择失败：${String((error as any)?.message ?? error)}`
        );
        if (this.selectionPersistFailureFor !== target) {
          this.selectionPersistFailureFor = target;
          // A log line is not visible in the sidebar, and this is a user-facing
          // consequence (the choice survives only until the window reloads).
          this.post({
            type: "inlineToast",
            level: "warn",
            message:
              `无法保存仓库选择；本次会话仍保持 ${target}，重新加载窗口后可能回到上一次保存的仓库。`,
            duration: 6000,
          });
        }
      }
    };
    this.selectionPersistTail = this.selectionPersistTail.then(write, write);
    return this.selectionPersistTail;
  }

  /** Resolves the active editor's repository without making it a hard dependency. */
  private async activeEditorRepository(entries: readonly RepositoryEntry[]): Promise<string | undefined> {
    // `editorFileSystemPath` accepts remote (`vscode-remote`, `vscode-vfs`) and
    // unknown file-backed schemes by requiring an absolute `fsPath`; see the
    // rule and its rationale in `repositoryCatalog.ts`.
    const fsPath = editorFileSystemPath(vscode.window.activeTextEditor?.document?.uri);
    if (!fsPath) return undefined;
    try {
      const root = await repoRoot(path.dirname(fsPath));
      return findRepository(entries, root)?.root;
    } catch (error) {
      this.log("repository", `读取活动编辑器仓库失败：${String((error as any)?.message ?? error)}`);
      return undefined;
    }
  }

  private startStatusPolling(): void {
    if (this.statusPollerStarted) {
      return;
    }
    this.statusPollerStarted = true;
    this.statusPoller = setInterval(() => this.scheduleRefresh(), 1500);
  }

  private scheduleRefresh(): void {
    if (this.refreshTimer) {
      clearTimeout(this.refreshTimer);
    }
    this.refreshTimer = setTimeout(() => {
      this.refreshTimer = undefined;
      // The poll is also a self-heal point: a lock whose task settled but whose
      // release was lost must not block background refreshes forever.
      if (this.mutations.reapSettled()) {
        this.disarmWatchdog();
        // A reaped owner is a finished operation: the next owner gets its own
        // busy-feedback window.
        this.resetBusyFeedback();
      }
      // A write owns the lock: publish the read-only half of the state so a
      // multi-minute rebase/audit cannot freeze the panel. The write-capable
      // half (stash recovery) must wait; `refresh()` still defers while busy.
      if (this.view) {
        if (this.mutations.isBusy()) {
          void this.tryRefreshReadOnly("poll");
        } else {
          void this.refresh();
        }
      }
    }, 400);
  }

  private log(operation: string, message: string): void {
    // The OutputChannel and the session file receive the same redacted line.
    const safe = redactLogLine(message);
    this.output.appendLine(`[${new Date().toISOString()}] ${operation}: ${safe}`);
    logDiagnostic(operation, safe);
  }

  /**
   * One-line note in the shared OutputChannel. Used for the log-location move:
   * users who look for logs where 0.8.0 put them need to be told once, in the
   * place they are already looking, and never by a notification.
   */
  public noteLogLocation(message: string): void {
    this.log("logs", message);
  }

  /** User-initiated title/command refresh with quiet polling kept separate. */
  public async refreshFromCommand(): Promise<void> {
    const outcome = await this.refresh();
    const feedback = refreshFeedback("command", outcome);
    if (feedback) toast("info", feedback);
  }

  /**
   * Requests a state refresh.
   *
   * The write lock exists to serialize Git *writes*. A refresh is a dozen
   * sequential Git reads (plus two patch-id calls per commit when locks exist),
   * so running it under the lock used to keep the next user click rejected for
   * the whole read window. A mutation that calls this after its write gets a
   * deferred refresh instead; the mutation's release path starts it once the
   * lock is gone.
   *
   * Refreshes are single-flight: a request that arrives while one runs is
   * coalesced into one follow-up run, which reads the latest state. Two
   * refreshes therefore never write the same state concurrently, and a refresh
   * triggered by a write is always later than any refresh that started before
   * that write.
   */
  public refresh(): Promise<RefreshOutcome> {
    // A full refresh (recovery included) is write-capable; while the mutation
    // lock is held it must wait, exactly like before. The request id lets the
    // caller distinguish "this request was consumed" from "it is still queued
    // behind the lock", which is what the manual-refresh toast reports.
    const request = ++this.refreshRequested;
    this.refreshQueuedFull = true;
    if (this.mutations.isBusy()) {
      return Promise.resolve("queued");
    }
    return this.pumpRefreshes().then(
      () => (this.refreshSatisfied >= request ? "completed" : "queued") as RefreshOutcome
    );
  }

  /**
   * Publishes Git's read-only state while a mutation is in flight.
   *
   * Status, commits, presentation and `rebaseInProgress` are reads; none of them
   * can race a write in a way the write lock exists to prevent. Recovery is
   * deliberately excluded (see `refreshOnce`) because it applies stashes.
   * This is what keeps the 1.5 s poll useful during a long rebase or the
   * post-continue audit instead of leaving the panel on a stale frame.
   */
  private refreshReadOnly(): Promise<void> {
    this.refreshQueued = true;
    return this.pumpRefreshes();
  }

  /**
   * `refreshReadOnly` that cannot throw into a caller which has real work left.
   *
   * Continue/abort publish the read-only state first and then recover the stash
   * and audit the rewrite. Those two are the operations the user is waiting for;
   * a failed status read (a transient Git error, a closed view) must be logged
   * and skipped, not abort the recovery and leave the panel on "paused".
   */
  private async tryRefreshReadOnly(source: string): Promise<void> {
    try {
      await this.refreshReadOnly();
    } catch (error) {
      this.log("refresh", `只读刷新失败（${source}）：${String((error as any)?.message ?? error)}`);
    }
  }

  /** Runs queued refreshes one at a time, newest request wins. */
  private pumpRefreshes(): Promise<void> {
    if (this.refreshInFlight) {
      return this.refreshInFlight;
    }
    const loop = (async () => {
      try {
        for (;;) {
          const busy = this.mutations.isBusy();
          if (this.refreshQueuedFull && !busy) {
            // A full run also renders the read-only state, so it satisfies any
            // read-only request that arrived alongside it. Mark every request
            // seen so far as consumed before the await: a request that arrives
            // during the run sets the flag again and gets its own pass.
            this.refreshSatisfied = this.refreshRequested;
            this.refreshQueuedFull = false;
            this.refreshQueued = false;
            await this.refreshOnce(true);
            continue;
          }
          if (this.refreshQueued) {
            // Read-only requests are allowed while busy; this is the case the
            // poll relies on. Full requests stay queued for the release path.
            this.refreshQueued = false;
            await this.refreshOnce(false);
            continue;
          }
          break;
        }
      } finally {
        this.refreshInFlight = undefined;
      }
      // A request that arrived as the loop exited, or a full request that was
      // queued while a write held the lock, is started now that the slot is
      // free (and, for a full request, the write has released). A read-only
      // request may always run, including while busy.
      if (this.refreshQueued || (this.refreshQueuedFull && !this.mutations.isBusy())) {
        await this.pumpRefreshes();
      }
    })();
    this.refreshInFlight = loop;
    return loop;
  }

  /**
   * Starts the refresh requested while the write lock was held. Callers must
   * release the lock first; otherwise `refresh()` only queues it again.
   */
  private flushDeferredRefresh(): void {
    // Deliberately does not touch the busy-feedback window: this also runs at
    // the end of every read-only message, and a hover/copy while a mutation is
    // still in flight must not re-arm notifications for the same owner.
    if (!this.refreshQueued && !this.refreshQueuedFull) return;
    void this.refresh();
  }

  /** Starts a new busy-feedback window for the next owner. */
  private resetBusyFeedback(): void {
    this.busyFeedbackOwnerId = undefined;
    this.busyFeedbackAt = 0;
  }

  /**
   * Renders state. `recover: false` skips the one write-capable step (stash /
   * append reconciliation) and is safe to run while a mutation owns the lock.
   */
  private async refreshOnce(recover = true): Promise<void> {
    const generation = ++this.refreshGeneration;
    const isCurrent = () => generation === this.refreshGeneration;
    const postCurrent = (msg: any) => {
      if (isCurrent()) {
        this.post(msg);
      }
    };
    const folders = vscode.workspace.workspaceFolders ?? [];
    this.workspaceFolderCount = folders.length;
    if (!folders.length) {
      this.repositories = [];
      this.clearSelectedRepository();
      return postCurrent({
        type: "state",
        error: "No workspace folder open.",
        ...this.repositoryState(),
      });
    }
    // Every workspace folder is resolved independently. This is what makes a
    // subfolder (or folder 0 itself not being a repository) work: the first
    // folder is no longer the only candidate.
    const repositories = await discoverWorkspaceRepositories(
      folders,
      repoRoot,
      (folder, error) => this.log("repository", `无法解析仓库 ${folder}：${String((error as any)?.message ?? error)}`)
    );
    if (!isCurrent()) return;
    this.repositories = repositories;
    if (!repositories.length) {
      this.clearSelectedRepository();
      return postCurrent({
        type: "state",
        error: "Not a git repository.",
        ...this.repositoryState(),
      });
    }

    const storedRoot = this.ctx.workspaceState.get<string>(SELECTED_REPOSITORY_KEY);
    const storedEntry = findRepository(repositories, storedRoot);
    const currentEntry = findRepository(repositories, this.selectedRepository);
    // The active-editor probe spawns Git, so only do it when neither persisted
    // nor in-memory selection can answer the question.
    const activeRoot = !storedEntry && !currentEntry
      ? await this.activeEditorRepository(repositories)
      : undefined;
    if (!isCurrent()) return;
    const selection = chooseRepository(repositories, {
      storedRoot,
      currentRoot: this.selectedRepository,
      activeRoot,
    });
    const entry = selection.entry;
    if (!entry) {
      this.repositories = [];
      this.clearSelectedRepository();
      return postCurrent({
        type: "state",
        error: "Not a git repository.",
        ...this.repositoryState(),
      });
    }
    if (selection.storedMissing) {
      this.log(
        "repository",
        `已保存的仓库 ${selection.storedMissing} 不在当前工作区，改选 ${entry.root}。`
      );
    }
    const root = entry.root;
    const previousRoot = this.root ?? this.selectedRepository;
    if (previousRoot && previousRoot !== root) {
      this.log("repository", `切换仓库 ${previousRoot} → ${root}（${entry.label}）`);
      this.forgetRepository(previousRoot);
      this.compose.close();
    } else if (!this.selectedRepository) {
      this.log("repository", `选择仓库 ${root}（${entry.label}）`);
    }
    this.selectedRepository = root;
    this.root = root;
    if (storedRoot !== root) {
      // Cold start/fallback persistence goes through the same serialized queue
      // as an explicit switch; a failure keeps the live selection and is
      // surfaced by `persistSelectedRepository`.
      await this.persistSelectedRepository(root);
      if (!isCurrent()) return;
    }

    // Startup capability check: surface a clear warning banner (and continue in
    // a degraded read-only fashion) when the installed Git is too old or missing
    // features the interactive edit path relies on.
    const gitOk = await checkGitFeature(root);
    if (!isCurrent()) {
      return;
    }
    if (!gitOk.ok) {
      postCurrent({
        type: "state",
        error: gitOk.message ?? "Git 环境异常。",
        rebaseInProgress: false,
        ...this.repositoryState(),
      });
      return;
    }

    const rebaseInProgress = await isRebaseInProgress(root);

    // Desync recovery: if we auto-stashed for a rebase that has since finished
    // (possibly continued/aborted outside this UI, e.g. in a terminal), reconcile
    // the persisted record with real Git state. Reconciliation never suppresses
    // rendering: a record is bookkeeping, and a stale one must not hide the
    // commit list. It is also single-flight, so the 1.5 s poll cannot start a
    // second `stash apply` while one is still running.
    // The banner reflects the persisted warning state, so a dismissal survives
    // the next poll instead of being re-derived from the record.
    this.recoveryNotice = currentBannerText(this.pendingWarnings);

    // Recovery performs Git writes; it must not sit in front of the commit list
    // (six to fourteen sequential Git calls, every 1.5 s, while a record stays
    // pending). The list renders first and the pass runs afterwards.
    if (recover && !rebaseInProgress) {
      void this.scheduleRecovery(root);
    }

    // During a rebase HEAD is detached; resolve the range against the branch
    // being rebased so we still show meaningful commits instead of "no upstream".
    const rangeConfig = getRangeConfig();
    const tipRef = rebaseInProgress ? await rebasingBranch(root) : undefined;
    const branch = tipRef ?? await currentBranch(root);
    const upstream = branch ? await getUpstream(root, branch) : undefined;
    let aheadCount = 0;
    let behindCount = 0;
    let upstreamNote: string | undefined;
    if (upstream) {
      // `upstream.ref` is Git's `%(upstream:short)`, so its remote half can begin
      // with `-` (`git remote add -- -evil …`). Without the marker, `git
      // rev-list --left-right --count -evil/master...HEAD` is read as options and
      // exits 129; the counts then stayed 0/0 and the sidebar confidently showed
      // "nothing to push, nothing behind".
      const counts = await runGit(
        withPositionals(["rev-list", "--left-right", "--count"], [`${upstream.ref}...HEAD`]),
        { cwd: root }
      );
      const [behind, ahead] = counts.stdout.trim().split(/\s+/).map(Number);
      if (counts.code === 0 && Number.isFinite(ahead) && Number.isFinite(behind)) {
        aheadCount = ahead;
        behindCount = behind;
      } else {
        // Silence here is the defect: 0/0 is indistinguishable from "in sync".
        //
        // Scope, stated precisely because it was once claimed too broadly: this
        // covers "`getUpstream` resolved an upstream, but the count against it
        // failed". It does NOT cover the other unhealthy shapes — a pruned,
        // never-fetched, dangling, symref-broken or non-commit tracking ref all
        // report `[gone]` from `%(upstream:track)`, so `getUpstream` returns
        // `undefined` earlier and the caller's "未配置 upstream" label handles
        // them. Measured: the only shape that actually reaches this branch is a
        // corrupt object in HEAD's history. `getCommits` reads the same history
        // and fails too, which is why the `catch` below spreads `presentation` —
        // without that, the note is computed here and then discarded, i.e. the
        // exact silent-0/0 outcome this branch exists to prevent.
        upstreamNote = `无法计算与 ${upstream.ref} 的领先/落后（${upstreamNoteDetail(counts)}）`;
      }
    }
    const presentation = branchContext({
      branchName: branch,
      upstreamRef: upstream?.ref,
      aheadCount,
      behindCount,
      upstreamNote,
      range: rangeConfig,
      rebasing: rebaseInProgress,
    });
    const range = await resolveRange(root, rangeConfig, tipRef ?? "HEAD");
    if ("error" in range) {
      return postCurrent({ type: "state", error: range.error, rebaseInProgress, ...presentation, collapseLockedRuns: getCollapseLockedRuns(), ...this.repositoryState() });
    }

    let commits: Commit[];
    try {
      commits = await getCommits(root, range.revRange);
    } catch (e: any) {
      // `...presentation` is deliberate, not blanket: it is what makes
      // `upstreamNote` reach the webview. The one measured shape that sets a
      // note — a corrupt object in HEAD's history — also fails here, so a bare
      // `{ type, error }` would compute the note and then drop it. Losing it
      // leaves the user with `error` only (which names the Git failure but not
      // "and therefore the divergence is unknown"). Everything else presentation
      // carries (branch, upstream, counts) is still truthful in this state.
      return postCurrent({ type: "state", error: String(e.message ?? e), rebaseInProgress, ...presentation, ...this.repositoryState() });
    }

    const [stoppedAt, atEditStop, conflictPaths, todoFiles, userEmail] = rebaseInProgress
      ? await Promise.all([
          rebaseStoppedSha(root),
          rebaseAtEditStop(root),
          conflictedFiles(root),
          rebaseTodoFiles(root),
          currentUserEmail(root),
        ])
      : [undefined, false, [] as string[], {}, await currentUserEmail(root)];
    const progress = rebaseProgressState({
      rebaseInProgress,
      atEditStop,
      conflictFiles: conflictPaths,
      doneLines: todoFiles.doneLines,
      todoLines: todoFiles.todoLines,
      stoppedHash: stoppedAt,
    });
    // Rebase transitions are logged once each, not on every 1.5s status poll.
    const rebaseState = rebaseInProgress
      ? `rebase ${progress.totalSteps !== undefined && progress.completedSteps !== undefined
        ? `${Math.min(progress.completedSteps + 1, progress.totalSteps)}/${progress.totalSteps}`
        : "unknown"} ${progress.pausedReason ?? "running"}`
      : "idle";
    if (rebaseState !== this.lastRebaseState) {
      this.lastRebaseState = rebaseState;
      this.log("rebase", `状态 ${rebaseState}${conflictPaths.length ? ` conflicts=${conflictPaths.length}` : ""}`);
    }
    if (rebaseInProgress) {
      const position = progress.totalSteps !== undefined && progress.completedSteps !== undefined
        ? `${Math.min(progress.completedSteps + 1, progress.totalSteps)}/${progress.totalSteps}`
        : "unknown";
      this.statusBar.text = `$(git-branch) rebase ${position} · ${progress.pausedReason ?? "进行中"}`;
      this.statusBar.show();
    } else {
      this.statusBar.hide();
    }

    // Determine locked state per commit. Only compute patch-ids when locks
    // exist (patch-id computation costs two git calls per commit).
    const hasLocks = this.locks.hasLocks(root);
    const lockedHashes = this.locks.lockedHashes(root);
    const lockedPatchIds = this.locks.lockedPatchIds(root);
    const lockedFlags = new Map<string, boolean>();
    for (const c of commits) {
      let isLocked = lockedHashes.has(c.hash);
      if (!isLocked && hasLocks && lockedPatchIds.size > 0) {
        const pid = await this.locks.computePatchId(root, c.hash);
        isLocked = !!pid && lockedPatchIds.has(pid);
      }
      lockedFlags.set(c.hash, isLocked);
    }

    const [status, changes] = await Promise.all([workingStatus(root), getWorktreeChanges(root)]);
    if (!isCurrent()) {
      return;
    }
    const lockedSet = new Set(
      commits.filter((commit) => lockedFlags.get(commit.hash)).map((commit) => commit.hash)
    );
    // A status poll runs every 1.5s. It must not invalidate a normal drag merely
    // because worktree counters or presentation details refreshed. Revisions only
    // advance when the actionable history snapshot itself changed.
    const snapshot = nextCanonicalSnapshotRevision(
      { key: this.canonicalSnapshotKey, revision: this.canonicalRevision },
      {
        repository: root,
        branch,
        range: rangeArgvKey(range.revRange),
        rebaseInProgress,
        hashesNewestFirst: commits.map((commit) => commit.hash),
        lockedHashes: lockedSet,
      }
    );
    // A repository switch increments the generation while this refresh may be
    // waiting on Git; never publish a snapshot for the repository it left.
    if (!isCurrent()) return;
    if (recover) {
      // Only a write-capable refresh may replace the snapshot that actions read
      // (`this.commits`, `this.lockedHashes`, `canonicalRevision`). A read-only
      // refresh runs while a mutation is parked on a modal; assigning here would
      // let the post-modal action build its plan from a newer list than the one
      // it validated, and let `runRebase` compute `onto` from a different
      // snapshot. The webview still receives the fresh frame from the locals
      // above; the action-visible state is updated by the full refresh that runs
      // as soon as the lock is released.
      this.commits = commits;
      this.lockedHashes = lockedSet;
      this.canonicalSnapshotKey = snapshot.key;
      this.canonicalRevision = snapshot.revision;
    }

    // Send oldest-first (root at top, newest at bottom) for a natural timeline.
    const ordered = [...commits].reverse();
    postCurrent({
      type: "state",
      rebaseInProgress,
      ...this.repositoryState(),
      stoppedAt,
      ...progress,
      llmConfigured: isLlmConfigured(),
      undoHistory: this.undo.records().filter((record) => record.repository === root),
      undoAvailable: !!this.undo.latestCompleted(root),
      currentUserEmail: userEmail,
      currentAuthorKnown: !!userEmail,
      ...presentation,
      collapseLockedRuns: getCollapseLockedRuns(),
      hasStaged: status.hasStaged,
      hasUnstaged: status.hasUnstaged,
      stagedCount: status.stagedCount,
      unstagedCount: status.unstagedCount,
      changes: changes.map((change) => ({
        path: change.path,
        originalPath: change.originalPath,
        staged: change.staged,
        unstaged: change.unstaged,
        indexKind: change.indexKind,
        worktreeKind: change.worktreeKind,
        conflicted: change.conflicted,
      })),
      // The frame is self-consistent: this revision belongs to the hashes being
      // posted. It is deliberately not written back for a read-only run (above),
      // so a mutation that is parked on a modal keeps acting on its snapshot.
      canonicalRevision: snapshot.revision,
      canonicalOrder: ordered.map((commit) => commit.hash),
      recoveryNotice: this.recoveryNotice,
      commits: ordered.map((c) => ({
        hash: c.hash,
        shortHash: c.shortHash,
        subject: c.subject,
        author: c.author,
        authorEmail: c.authorEmail,
        authorInitial: (c.author || c.authorEmail || "?").trim().charAt(0).toUpperCase() || "?",
        authorColorKey: authorColorKey(c.authorEmail || c.author),
        isCurrentAuthor: userEmail ? c.authorEmail.toLowerCase() === userEmail.toLowerCase() : "unknown",
        date: c.date,
        locked: lockedFlags.get(c.hash) ?? false,
      })),
    });
  }

  private post(msg: any): void {
    this.view?.webview.postMessage(msg);
  }

  private postInlineToast(message: string, duration = 2500): void {
    this.post({ type: "inlineToast", level: "success", message, duration });
  }

  /**
   * Surfaces a busy rejection where the user is actually looking.
   *
   * The editor warning names the owner and the recovery command, but it is a
   * separate notification surface; the click that was dropped is in the
   * sidebar, so the sidebar must say why nothing moved. This reuses the
   * existing `inlineToast` channel (the webview already renders it) rather than
   * a modal dialog.
   */
  private rejectBusy(rejection: MutationRejection): void {
    const now = Date.now();
    if (
      this.busyFeedbackOwnerId === rejection.owner.id &&
      now - this.busyFeedbackAt < BUSY_FEEDBACK_WINDOW_MS
    ) {
      // The user is clicking repeatedly against the same in-flight write. One
      // pair of messages is enough; editor notifications otherwise stack.
      return;
    }
    this.busyFeedbackOwnerId = rejection.owner.id;
    this.busyFeedbackAt = now;
    this.post({
      type: "inlineToast",
      level: "warn",
      message: busyInlineMessage(rejection),
      duration: 4000,
    });
    void vscode.window.showWarningMessage(busyRejectionMessage(rejection));
  }

  private isCurrentCommitHash(value: unknown): value is string {
    return (
      typeof value === "string" &&
      /^[0-9a-f]{40}$/i.test(value) &&
      this.commits.some((commit) => commit.hash === value)
    );
  }

  /** Builds todo items (oldest-first) from current commits, applying an action. */
  private itemsWith(
    override?: (hash: string) => RebaseItem["action"] | undefined
  ): RebaseItem[] {
    // this.commits is newest-first; todo order is oldest-first.
    return [...this.commits]
      .reverse()
      .map((c) => ({
        hash: c.hash,
        action: (override?.(c.hash) ?? "pick") as RebaseItem["action"],
        subject: c.subject,
      }));
  }

  private async onMessage(m: FromWebview): Promise<void> {
    const source = typeof m.source === "string" ? m.source : "webview:unknown";
    // Source/action diagnostics make accidental webview traffic traceable while
    // preserving a quiet host for scroll, pointer, focus, IME and toast events.
    this.log("webview", `${source} action=${m.type} intent=${webviewMessageIntent(m.type)}`);
    // Self-healing: if a previous owner's promise settled but its release was
    // lost (e.g. the awaited call threw outside the try), free the lock here
    // instead of reporting a phantom busy state forever.
    const reaped = this.mutations.reapSettled();
    if (reaped) {
      this.log("mutation", `回收已结束但未释放的锁 id=${reaped.id} action=${reaped.action}`);
      // Do not clear `refreshQueued` here. It belongs to a refresh requested
      // while the settled owner still looked busy; dropping it lost that
      // refresh until the next 1.5 s poll. The read path below flushes it, and
      // a mutation flushes it in its own finally.
      // Reaping is a real operation end, so the feedback window restarts.
      this.resetBusyFeedback();
    }
    const intent = webviewMessageIntent(m.type);
    const gate = mutationGateDecision(m.type, { busy: this.mutations.isBusy(), pausedRebase: false });
    if (gate.kind === "busy") {
      const rejection = this.mutations.rejection(this.mutations.current());
      if (rejection) this.rejectBusy(rejection);
      return;
    }
    if (intent === "mutation") {
      const acquired = this.mutations.tryAcquire({
        action: m.type,
        label: mutationActionLabel(m.type),
        source,
      });
      if (!acquired.ok) {
        // A concurrent message raced us between the gate and acquisition.
        const rejection = this.mutations.rejection(acquired.owner);
        if (rejection) this.rejectBusy(rejection);
        return;
      }
      this.armWatchdog(acquired.owner);
      try {
        await this.handleMessage(m);
      } finally {
        this.mutations.markSettled(acquired.owner);
        // The write is done: release first, then refresh. `handleMessage` and
        // its handlers call `refresh()` after writing; while the lock is held
        // that call only queues, so the read-heavy refresh never extends the
        // window in which the user's next click is rejected as busy.
        this.mutations.release(acquired.owner);
        // A released lock is a finished operation: the next owner starts a
        // fresh feedback window even if it reused an id.
        this.resetBusyFeedback();
        this.disarmWatchdog(acquired.owner);
        this.flushDeferredRefresh();
      }
      return;
    }
    await this.handleMessage(m);
    // A read-only message has no mutation `finally`. If it reaped a settled
    // owner whose release was lost, run the refresh that was queued while that
    // owner still looked busy instead of waiting for the next poll.
    this.flushDeferredRefresh();
  }

  /**
   * Bounded watchdog for a mutation whose awaited work never settles. It never
   * force-releases on its own; it surfaces an actionable warning so the user (or
   * the recovery command) can re-sync with Git before releasing.
   */
  private armWatchdog(owner: MutationOwner): void {
    this.disarmWatchdog();
    this.watchdogOwnerId = owner.id;
    const deadline = this.mutations.staleAfterMs;
    this.watchdog = setTimeout(() => {
      this.watchdog = undefined;
      this.watchdogOwnerId = undefined;
      const current = this.mutations.current();
      if (!current || current.id !== owner.id) return;
      const rejection = this.mutations.rejection(current);
      if (!rejection) return;
      const diagnostic = staleLockDiagnostic(rejection, this.mutations.elapsedMs());
      this.log("mutation", diagnostic);
      void vscode.window
        .showWarningMessage(staleLockMessage(rejection, this.mutations.elapsedMs()), "强制解除并刷新", "查看日志")
        .then((choice) => {
          if (choice === "强制解除并刷新") {
            void this.forceReleaseMutationLock();
          } else if (choice === "查看日志") {
            void vscode.commands.executeCommand("gitRebaseVisual.openLogs");
          }
        });
    }, deadline + 100);
    this.watchdog.unref?.();
  }

  /** Disarms the watchdog only for its own owner, so a late cleanup is harmless. */
  private disarmWatchdog(owner?: MutationOwner): void {
    if (owner && this.watchdogOwnerId !== owner.id) return;
    if (this.watchdog) {
      clearTimeout(this.watchdog);
      this.watchdog = undefined;
    }
    this.watchdogOwnerId = undefined;
  }

  /**
   * Recovery path for a stuck lock. It never assumes in-memory state is true:
   * the current Git state is re-read (rebase marker, conflicts, commit list) and
   * the view is refreshed, so finishing an interrupted operation by hand in a
   * terminal is safe and immediately reflected here.
   */
  public async forceReleaseMutationLock(): Promise<void> {
    const released = this.mutations.forceRelease();
    this.disarmWatchdog();
    this.resetBusyFeedback();
    if (released) {
      this.log(
        "mutation",
        `强制解除 id=${released.id} action=${released.action} source=${released.source} elapsedMs=${Math.max(0, Date.now() - released.startedAt)}`
      );
    }
    const cwd = this.cwd();
    let rebaseInProgress = false;
    let conflicts: string[] = [];
    if (cwd) {
      try {
        [rebaseInProgress, conflicts] = await Promise.all([isRebaseInProgress(cwd), conflictedFiles(cwd)]);
      } catch (error) {
        this.log("mutation", `强制解除后读取 Git 状态失败：${String((error as any)?.message ?? error)}`);
      }
    }
    await this.refresh();
    const detail = rebaseInProgress
      ? `变基仍在进行中${conflicts.length ? `（${conflicts.length} 个冲突文件）` : ""}；请在面板 Continue 或 Abort。`
      : "当前没有进行中的变基。";
    this.log("mutation", `强制解除完成；${detail}`);
    toast("info", `已解除操作锁并刷新。${detail}`);
  }

  /**
   * Recovery command for orphaned bookkeeping.
   *
   * It reconciles against Git first, so a record whose content is verifiably
   * back (and whose entry is therefore the extension's own duplicate) is
   * settled exactly as a normal pass would settle it. After that it only clears
   * records that no longer hold anything: `resetDecision` decides bookkeeping
   * only, and every entry it reports as still present is left untouched, with
   * the exact manual commands shown so the user can act deliberately. It never
   * removes a stash entry that the reconcile pass did not itself fully verify.
   */
  public async resetExtensionState(): Promise<void> {
    const candidate = this.cwd();
    const root = candidate ? await repoRoot(candidate) : undefined;
    if (!root) {
      toast("warn", "未打开 Git 仓库，没有需要清理的状态。");
      return;
    }
    const owner = this.mutations.current();
    if (owner) {
      // Never rewrite bookkeeping while a Git write is mid-flight: it may be the
      // very operation that still owns this record.
      const rejection = this.mutations.rejection(owner);
      toast("warn", rejection ? busyRejectionMessage(rejection) : "有操作正在进行，请稍后再重置状态。");
      return;
    }
    await this.reconcilePendingState(root);
    const kept: string[] = [];
    const cleared: string[] = [];
    const stashSha = this.getPendingStash(root);
    if (stashSha) {
      const presence = await stashPresence(root, stashSha);
      const decision = resetDecision(presence);
      if (decision.action === "clear") {
        await this.clearPendingStash(root);
        cleared.push(`自动 stash 记录 ${stashSha.slice(0, 7)}（${decision.reason}）`);
      } else {
        // No fabricated `stash:<sha>` placeholder: Git has no such ref, so it
        // would turn every printed command into one that cannot run.
        const name = await stashNameForSha(root, stashSha);
        const label = name ?? `sha ${stashSha.slice(0, 7)}（当前无法解析 stash@{n}）`;
        // The observed presence decides the command: an index half already in
        // place makes `apply --index` fail with "already exists in index".
        kept.push(
          `自动 stash ${label} ${decision.reason}；可手动执行 ${recoveryCommands(name, stashSha, presence)[0].command}`
        );
      }
    }
    const append = this.getPendingAppend(root);
    if (append) {
      const presence = await stashPresence(root, append.changeStash);
      const decision = resetDecision(presence);
      if (decision.action === "clear") {
        await this.clearPendingAppend(root);
        cleared.push(`追加事务记录 ${append.changeStash.slice(0, 7)}（${decision.reason}）`);
      } else {
        const name = await stashNameForSha(root, append.changeStash);
        const label = name ?? `sha ${append.changeStash.slice(0, 7)}（当前无法解析 stash@{n}）`;
        kept.push(
          `追加快照 ${label} ${decision.reason}；可手动执行 ${recoveryCommands(name, append.changeStash, presence)[0].command}`
        );
      }
    }
    const extract = this.getPendingExtract(root);
    if (extract) {
      if (!extract.changeStash) {
        // The pre-stash intent is awaiting label adoption; there is no sha to
        // probe or command to offer yet. Startup recovery will finish it.
        kept.push("代码回退快照记录尚未完成（stash sha 未写入，等待认领）");
      } else {
        const presence = await stashPresence(root, extract.changeStash);
        const decision = resetDecision(presence);
        if (decision.action === "clear") {
          await this.clearPendingExtract(root);
          cleared.push(`代码回退记录 ${extract.changeStash.slice(0, 7)}（${decision.reason}）`);
        } else {
          const name = await stashNameForSha(root, extract.changeStash);
          const label = name ?? `sha ${extract.changeStash.slice(0, 7)}（当前无法解析 stash@{n}）`;
          kept.push(
            `代码回退快照 ${label} ${decision.reason}；可手动执行 ${recoveryCommands(name, extract.changeStash, presence)[0].command}`
          );
        }
      }
    }
    if (!this.getPendingStash(root) && !this.getPendingAppend(root) && !this.getPendingExtract(root)) {
      this.pendingWarnings = clearPendingWarnings(this.pendingWarnings);
    }
    this.recoveryNotice = currentBannerText(this.pendingWarnings);
    this.log(
      "recovery",
      `resetState cleared=[${cleared.join("; ")}] kept=[${kept.join("; ")}]`
    );
    await this.refresh();
    const detail = [
      cleared.length ? `已清除：${cleared.join("、")}` : "没有可清除的过期记录",
      kept.length ? `已保留：${kept.join("、")}` : "",
    ].filter(Boolean).join("；");
    toast("info", `已重置扩展状态。${detail}。日志目录可通过 “Git Rebase: Open Logs” 打开。`, 6000);
  }

  /**
   * Rebinds the panel to another repository discovered from the workspace.
   *
   * A switch is not a Git write, but it must not race one: the in-flight
   * mutation may target the repository being left. Once idle, every
   * action-visible snapshot is discarded before the new one is read, then the
   * choice is persisted so a reload returns here.
   *
   * A paused rewrite does NOT block a switch. Browsing another repository
   * mid-rebase is legitimate; isolation is enforced by keying the pending
   * record to its repository, so Continue/Abort can only ever see the record
   * for the current root (see `pendingRewrites`).
   */
  private async selectRepository(root: unknown): Promise<void> {
    if (typeof root !== "string" || !root) {
      this.log("repository", "忽略无效的仓库选择消息。");
      return;
    }
    const entry = findRepository(this.repositories, root);
    if (!entry) {
      this.log("repository", `忽略未知仓库选择 ${root}。`);
      const message = "该仓库已不在当前工作区，已保留当前仓库。";
      this.post({ type: "inlineToast", level: "warn", message, duration: 4000 });
      this.post({ type: "selectionRejected", message, duration: 4000 });
      await this.refresh();
      return;
    }
    if (this.root === entry.root) return;
    if (this.mutations.isBusy()) {
      const message = "有 Git 操作正在进行，完成后再切换仓库。";
      // The inline toast is the visible surface; `selectionRejected` lets the
      // webview clear its pending request and speak the reason. Announcing from
      // the host, rather than from the change handler, keeps the message tied to
      // the host's actual decision.
      this.post({ type: "inlineToast", level: "warn", message, duration: 4000 });
      this.post({ type: "selectionRejected", message, duration: 4000 });
      return;
    }
    const previousRoot = this.root ?? this.selectedRepository;
    // Invalidate any refresh already running against the old repository before
    // its snapshot can overwrite the new selection.
    this.refreshGeneration += 1;
    this.forgetRepository(previousRoot);
    if (previousRoot && previousRoot !== entry.root) this.compose.close();
    this.selectedRepository = entry.root;
    // Bind mutations to the new root before the refresh finishes: handlers use
    // `this.root!`, and the cleared snapshot already rejects old commit hashes.
    this.root = entry.root;
    this.log("repository", `切换仓库 ${previousRoot ?? "（未选择）"} → ${entry.root}（${entry.label}）`);
    // The in-memory binding above is already authoritative; a failed write
    // must not undo it. `force` makes an explicit switch retry a root whose
    // automatic write already failed.
    await this.persistSelectedRepository(entry.root, true);
    await this.refresh();
  }

  private async handleMessage(m: FromWebview): Promise<void> {
    // Repository selection is not tied to the current cwd: the whole point is
    // to replace it when folder 0 is not the repository the user wants.
    if (m.type === "selectRepository") {
      await this.selectRepository(m.root);
      return;
    }
    const cwd = this.cwd();
    // Worktree actions identify a path instead of a commit and revalidate that
    // path against a fresh porcelain status read in their own handlers.
    if (requiresCurrentCommitHash(m) && !this.isCurrentCommitHash(m.hash)) {
      const message = "commit 列表已更新，请刷新后重试。";
      if (m.type === "apply") {
        this.compose.post({ type: "applyFailed", message });
        this.compose.post({ type: "staleTarget", message: "目标 commit 已变化；草稿仍保留，建议确认后重新打开。" });
      }
      toast("warn", message);
      await this.refresh();
      return;
    }
    if (!cwd && m.type !== "ready") {
      return;
    }
    // A paused rebase has a deliberately narrow mutation allow-list. Compose
    // reword/apply would otherwise start or modify an unrelated external rebase.
    // An edit stop may amend/create only after ensureEditStop verifies it below;
    // a conflict never gets those paths.
    if (cwd && (await isRebaseInProgress(cwd))) {
      // `stageFile` and `restoreFile` are explicit pause-policy entries. Their
      // mutation classification above ensures they are still serialized by busy.
      // Compose at a pause is limited to the two non-AI edit-stop routes plus
      // the Staged Changes AI entry: that entry exists in every state, and is
      // the documented way to generate a message while editing (stage first).
      // Generation is read-only; the apply that would commit is still refused
      // below, so the pause cannot be written through this exception.
      const activeCompose = this.compose.activeSession();
      const editStopCompose =
        m.type === "openCompose" && m.mode === "commit" && m.thenEdit === true && typeof m.hash === "string";
      const editStopNewCompose =
        m.type === "openCompose" && m.mode === "staged" && m.editKind === "new" && m.ai !== true;
      const stagedAiCompose =
        m.type === "openCompose" &&
        m.mode === "staged" &&
        m.ai === true &&
        m.thenEdit !== true &&
        m.editKind === undefined;
      const stagedAiGeneration =
        m.type === "generate" &&
        m.mode === "staged" &&
        !!activeCompose &&
        activeCompose.mode === "staged" &&
        activeCompose.ai === true &&
        this.compose.acceptsActiveSession(m.sessionId, m.revision);
      const pausedException = editStopCompose || editStopNewCompose || stagedAiCompose || stagedAiGeneration;
      // Reuse the actual gate policy: stage/restore are explicit allow-list
      // writes, while draft/edit-stop exceptions remain intentionally narrow.
      const pausedUnsafeMutation = mutationGateDecision(
        m.type,
        { busy: false, pausedRebase: true },
        { pausedException }
      ).kind === "blockedPaused";
      if (pausedUnsafeMutation) {
        const message = "变基进行中：此操作不能在当前暂停状态执行。";
        if (m.type === "apply") this.compose.post({ type: "applyFailed", message });
        vscode.window.showWarningMessage(message);
        return;
      }
    }
    try {
      switch (m.type) {
        case "ready":
          await this.refresh();
          break;
        case "refresh": {
          const outcome = await this.refresh();
          const feedback = refreshFeedback("webview", outcome);
          if (feedback) toast("info", feedback);
          break;
        }
        case "copyHash":
          await vscode.env.clipboard.writeText(m.hash);
          toast("info", `已复制 ${m.hash}`);
          break;
        case "copyMessage":
          await vscode.env.clipboard.writeText(await fullMessage(cwd!, m.hash));
          toast("info", "已复制完整 message。");
          break;
        case "openDiff":
          await this.openCommitDiff(cwd!, m.hash);
          break;
        case "generateDiff":
          await this.generateCommitDiffDocument(cwd!, [m.hash], m.revision);
          break;
        case "bulkGenerateDiff": {
          const hashes = this.selectedHashes(m.hashes);
          if (!hashes) throw new Error("选择已过期；请刷新后重试。 ");
          await this.generateCommitDiffDocument(cwd!, hashes, m.revision);
          break;
        }
        case "openWorktreeDiff":
          await this.openChangedFileDiff(cwd!, m.path);
          break;
        case "stageFile":
          await this.stageChangedFile(cwd!, m.path);
          break;
        case "restoreFile":
          await this.restoreChangedFile(cwd!, m.path, m.side, m.deleteUntracked === true);
          break;
        case "stageAllFiles":
          await this.stageAllChangedFiles(cwd!);
          break;
        case "discardAllFiles":
          await this.discardAllChangedFiles(cwd!);
          break;
        case "unstageAllFiles":
          await this.unstageAllChangedFiles(cwd!);
          break;
        case "copyText":
          await vscode.env.clipboard.writeText(m.text ?? "");
          toast("info", "已复制到剪贴板");
          break;
        case "openLlmSettings":
          await vscode.commands.executeCommand(
            "workbench.action.openSettings",
            "gitRebaseVisual.llm"
          );
          break;
        case "openLogs":
          await vscode.commands.executeCommand("gitRebaseVisual.openLogs");
          break;
        case "dismissRecoveryNotice":
          // Dismissal hides the banner only; the record stays until its content
          // is genuinely back, so the underlying warning cannot be lost. The
          // key remains in `seen`, so a later pass cannot re-arm the same banner.
          this.pendingWarnings = dismissPendingWarning(this.pendingWarnings);
          this.recoveryNotice = undefined;
          this.post({ type: "recoveryNotice", recoveryNotice: undefined });
          break;
        case "requestDetail":
          await this.sendDetail(cwd!, m.hash);
          break;
        case "reorder":
          await this.handleReorder(cwd!, m);
          break;
        case "drop": {
          await this.dropCommits(cwd!, [m.hash]);
          await this.refresh();
          break;
        }
        case "bulkDrop": {
          const hashes = this.selectedHashes(m.hashes);
          if (!hashes) {
            toast("warn", "批量选择已过期；请刷新后重试。 ");
            await this.refresh();
            return;
          }
          await this.dropCommits(cwd!, hashes);
          await this.refresh();
          break;
        }
        case "bulkLock": {
          const hashes = this.selectedHashes(m.hashes);
          if (!hashes) {
            toast("warn", "批量选择已过期；请刷新后重试。 ");
            await this.refresh();
            return;
          }
          await this.lockCommits(cwd!, hashes);
          await this.refresh();
          break;
        }
        case "squash":
        case "fixup": {
          await this.combineWithPrevious(cwd!, m.hash, m.type);
          await this.refresh();
          break;
        }
        case "rebaseTo": {
          // The modal can stay open while the 1.5 s poll publishes a newer
          // frame. Pin the actionable snapshot and refuse after the modal if
          // the history it described is gone; otherwise the plan would be
          // built from a list this prompt never showed.
          const snapshotRevision = this.canonicalRevision;
          const commit = this.commits.find((c) => c.hash === m.hash);
          if (!commit) {
            toast("warn", "commit 列表已变化；未执行变基。 ");
            return;
          }
          const confirm = await vscode.window.showWarningMessage(
            `将在 ${commit.shortHash} “${commit.subject}” 停靠 (edit)。这会开始变基并改写后续提交。`,
            { modal: true },
            "开始变基"
          );
          if (confirm !== "开始变基") {
            return;
          }
          if (this.canonicalRevision !== snapshotRevision || !this.isCurrentCommitHash(m.hash)) {
            toast("warn", "commit 列表已变化；未执行变基，请确认后重试。 ");
            return;
          }
          await this.runRebase(cwd!, {
            items: this.itemsWith((h) => (h === m.hash ? "edit" : undefined)),
            operation: "停靠在此 (edit)",
            affectedCount: this.commits.length,
          });
          await this.refresh();
          break;
        }
        case "lock": {
          const pid = await this.locks.computePatchId(cwd!, m.hash);
          await this.locks.lock(this.root!, m.hash, pid);
          await this.refresh();
          break;
        }
        case "unlock": {
          const pid = await this.locks.computePatchId(cwd!, m.hash);
          await this.locks.unlock(this.root!, m.hash, pid);
          await this.refresh();
          break;
        }
        case "closeCompose":
          // Cancel/Escape always closes, in every state. The page does not use
          // `window.confirm` (unsupported in webviews); a dirty draft has already
          // been sent through `composeDraft`, and ComposePanel keeps that
          // recovery copy, so closing loses nothing and reopening the same
          // target restores the message. A page that refuses a target switch
          // reports `composeRefused`, and ComposePanel moves `active` back to
          // the session still on screen, so host and page agree here. The
          // session check below remains for a stale *retained* document: it is
          // not the displayed page and must not close a newer Compose target.
          if (m.sessionId !== undefined && !this.compose.acceptsActiveSession(m.sessionId, m.revision)) {
            return;
          }
          if (m.dirty === true) {
            toast("info", "Compose 已关闭；未应用的草稿已保留，重新打开同一目标可恢复。");
          }
          // `close()` disposes the panel, whose dispose hook aborts an
          // in-flight generation (the same hook covers a native tab close).
          this.compose.close();
          break;
        case "cancelGeneration":
          this.generationCancel?.abort();
          break;
        case "openCompose":
          await this.openCompose(cwd!, m.mode, m.hash, m.thenEdit === true, m.ai === true, m.editKind);
          break;
        case "appendStaged":
          await this.appendStagedToCommit(cwd!, m.hash);
          break;
        case "revertToWorktree":
          await this.revertCommitTo(cwd!, m.hash, "worktree");
          break;
        case "revertToIndex":
          await this.revertCommitTo(cwd!, m.hash, "index");
          break;
        case "generate":
          await this.generate(cwd!, m.mode, m.hash, m.extra ?? "", m.sessionId, m.revision);
          break;
        case "apply":
          // A retained/reloaded webview can otherwise apply an old draft to a
          // newer target. Git target checks below are necessary but not enough
          // for staged/working Compose, which has no commit hash.
          if (!this.compose.acceptsActiveSession(m.sessionId, m.revision)) {
            this.compose.post({ type: "applyFailed", message: "Compose 会话已过期；草稿未应用，请重新打开目标。" });
            this.compose.post({ type: "staleTarget", message: "目标或编辑会话已变化；未执行 Git 写入。" });
            return;
          }
          await this.apply(cwd!, m.mode, m.hash, m.message, m.thenEdit === true, m.sessionId, m.revision);
          break;
        case "commitEditAmend":
        case "commitEditNew": {
          if (!this.compose.acceptsActiveSession(m.sessionId, m.revision)) {
            this.compose.post({ type: "applyFailed", message: "Compose 会话已过期；草稿未应用，请重新打开目标。" });
            this.compose.post({ type: "staleTarget", message: "目标或编辑会话已变化；未执行 Git 写入。" });
            return;
          }
          await this.commitAtEditStop(
            cwd!,
            m.type === "commitEditAmend" ? "amend" : "new",
            m.message,
            m.sessionId,
            m.revision
          );
          break;
        }
        case "skipRebase": {
          await this.skipConflictRebase(cwd!);
          await this.refresh();
          break;
        }
        case "undo": {
          await this.undoLatest(cwd!, m.id);
          await this.refresh();
          break;
        }
        case "showUndoHistory":
          await this.showUndoHistory();
          break;
        case "continueRebase": {
          const conflicts = await conflictedFiles(cwd!);
          if (conflicts.length > 0) {
            toast(
              "warn",
              `仍有 ${conflicts.length} 个冲突文件未解决：${conflicts.join("、")}。解决并暂存后再 Continue。`
            );
            await this.refresh();
            return;
          }
          const pendingAppend = this.getPendingAppend(this.root!);
          if (pendingAppend && !pendingAppend.amended) {
            const name = await this.stashNameBySha(cwd!, pendingAppend.changeStash);
            const observed = observePendingWarning(
              this.pendingWarnings,
              pendingAppend.changeStash,
              "追加尚未到达 amend 步骤",
              `追加事务未完成：原始改动仍保存在 ${name}（sha ${pendingAppend.changeStash.slice(0, 7)}）。请 Abort 以自动恢复，不能 Continue。`
            );
            this.pendingWarnings = observed.state;
            if (observed.shouldNotify) {
              toast("warn", `追加尚未到达 amend 步骤，原始改动仍保存在 ${name}（sha ${pendingAppend.changeStash.slice(0, 7)}）。请 Abort 以自动恢复，不能 Continue。`);
            }
            return;
          }
          // A revert transaction that has captured the target's content but has
          // not run `rebase --skip` yet is still at the `edit` stop. Continuing
          // there would commit the reset state instead of dropping the target,
          // so the only safe ways out are Skip or Abort.
          const pendingExtract = this.getPendingExtract(this.root!);
          if (pendingExtract && !pendingExtract.changeStash) {
            toast(
              "warn",
              "代码回退事务的恢复快照记录尚未完成。请选择 Abort 恢复原历史，或重新加载窗口后再继续。"
            );
            return;
          }
          if (
            pendingExtract &&
            (await rebaseAtEditStop(cwd!)) &&
            (await rebaseStoppedSha(cwd!)) === pendingExtract.targetHash
          ) {
            const name = await this.stashNameBySha(cwd!, pendingExtract.changeStash);
            const text = `代码回退事务尚未结束：目标 commit 仍在 edit 停靠点，回退内容保存在 ${name}（sha ${pendingExtract.changeStash.slice(0, 7)}）。请选择 Abort 以恢复原历史，或手动执行 git rebase --skip 丢弃该 commit 后继续；此处不能 Continue。`;
            const observed = observePendingWarning(
              this.pendingWarnings,
              pendingExtract.changeStash,
              "代码回退尚未越过 edit 停靠",
              text
            );
            this.pendingWarnings = observed.state;
            if (observed.shouldNotify) {
              toast("warn", text);
            }
            return;
          }
          const r = await continueRebase(cwd!);
          if (!r.ok) {
            toast("error", r.message || "Continue 失败，请检查 Output。");
          }
          // Restore the auto-stash once the rebase is fully done.
          if (!(await isRebaseInProgress(cwd!))) {
            // Git has already ended the rebase; publish that fact before the
            // stash recovery and the lock audit. Those are what used to keep
            // the panel showing "paused" for minutes after Continue succeeded.
            await this.tryRefreshReadOnly("continue");
            await this.recoverPendingStash(cwd!, this.root!);
            const appendRestored = await this.restorePendingAppend(cwd!, this.root!);
            if (!appendRestored) {
              await this.refresh();
              return;
            }
            // Only layer the extract snapshot after the user's own autostash has
            // been restored; otherwise two restores would fight over one index.
            if (!this.getPendingStash(this.root!)) {
              await this.recoverPendingExtract(cwd!, this.root!);
            }
            // Only the pause recorded for THIS repository may complete its Undo
            // checkpoint. A paused rewrite from another repository must not be
            // consumed here (that completed A's record with B's tip).
            const pending = r.ok ? this.takePendingRewrite(this.root!) : undefined;
            if (pending) {
              const newTip = await this.headTip(cwd!);
              if (pending.oldTip !== newTip) {
                await this.reportRewrite(
                  cwd!,
                  pending.operation,
                  pending.oldTip,
                  pending.affectedCount,
                  pending.undoRecord,
                  pending.base
                );
              } else {
                if (pending.undoRecord) await this.undo.mark(pending.undoRecord, "aborted");
                this.log("rebase", `${pending.operation} 未改变 HEAD；未报告历史改写。`);
              }
            }
          }
          await this.refresh();
          break;
        }
        case "abortRebase": {
          const confirm = await vscode.window.showWarningMessage(
            "Abort 将丢弃本次变基的所有中间结果，并恢复变基开始前的历史。",
            { modal: true },
            "Abort"
          );
          if (confirm !== "Abort") {
            return;
          }
          await abortRebase(cwd!);
          // As with Continue, only this repository's pause may be retired. A
          // paused rewrite in another repository loses neither its Undo record
          // nor its pause when this repository aborts.
          const abortedPause = this.takePendingRewrite(this.root!);
          if (abortedPause?.undoRecord) await this.undo.mark(abortedPause.undoRecord, "aborted");
          // Abort has ended the rebase; publish before recovery runs, for the
          // same reason as Continue above.
          await this.tryRefreshReadOnly("abort");
          await this.recoverPendingStash(cwd!, this.root!);
          await this.restorePendingAppend(cwd!, this.root!, true);
          // The original history is back, so the extract snapshot's content is
          // already in HEAD; this retires the duplicate entry. Gate it like the
          // other call sites: if the user's autostash or append restore is still
          // pending, applying an extract that a previous transaction left behind
          // would layer a second restore onto a half-restored index. The next
          // recovery pass retries once the earlier records have settled.
          if (!this.getPendingStash(this.root!) && !this.getPendingAppend(this.root!)) {
            await this.recoverPendingExtract(cwd!, this.root!);
          }
          toast("info", "已 Abort 变基并请求恢复变基前历史。", 5000);
          await this.refresh();
          break;
        }
      }
    } catch (e: any) {
      const message = String(e.message ?? e);
      // The file log keeps the stack; the toast and OutputChannel stay concise.
      this.log(m.type, `失败 ${message}`);
      errorDiagnostic(m.type, `失败 ${message}`, e);
      if (m.type === "apply") {
        this.compose.post({ type: "applyFailed", message });
      } else if (
        m.type === "generate"
        && this.compose.acceptsActiveSession(m.sessionId, m.revision)
      ) {
        // Generation can fail before the request starts (a paused rebase, an
        // unknown target). The page is already showing "生成中…" and disables
        // 应用, so it needs a terminal event even when no AbortController ran.
        this.compose.post({ type: "genError", message });
      }
      toast("error", message);
      await this.refresh();
    }
  }

  /** Revalidates a webview multi-selection against the current full snapshot. */
  private selectedHashes(value: unknown): string[] | undefined {
    return currentCommitSelection(value, this.commits.map((commit) => commit.hash));
  }

  /** Locks all requested current commits after resolving each patch identity. */
  private async lockCommits(cwd: string, hashes: string[]): Promise<void> {
    const selected = this.selectedHashes(hashes);
    if (!selected) throw new Error("批量锁定选择已失效；未修改任何锁定状态。 ");
    const entries = await Promise.all(selected.map(async (hash) => ({
      hash, patchId: await this.locks.computePatchId(cwd, hash),
    })));
    // Revalidate after all asynchronous patch-id lookups and before the single
    // persistence write, so a refreshed snapshot cannot receive partial locks.
    if (!this.selectedHashes(selected)) {
      throw new Error("批量锁定期间 commit 列表已变化；未修改任何锁定状态。 ");
    }
    await this.locks.lockMany(this.root!, entries);
    toast("info", `已锁定 ${selected.length} 个 commit。`);
  }

  /**
   * Builds exactly one rebase plan for a selection. Revalidation and all lock
   * checks happen before confirmation and before any write, so a stale bulk
   * request cannot partially drop a changed list.
   */
  private async dropCommits(cwd: string, hashes: string[]): Promise<void> {
    const selected = this.selectedHashes(hashes);
    if (!selected) throw new Error("删除选择已失效；未删除任何 commit。 ");
    const selectedSet = new Set(selected);
    const commits = this.commits.filter((commit) => selectedSet.has(commit.hash));
    for (const commit of commits) {
      const patch = await this.locks.computePatchId(cwd, commit.hash);
      if (this.locks.isLocked(this.root!, commit.hash, patch)) {
        throw new Error(`目标 ${commit.shortHash} 已锁定；未删除任何 commit。`);
      }
    }
    const preview = commits.map((commit) => `${commit.shortHash} “${commit.subject}”`).join("\n");
    const confirm = await vscode.window.showWarningMessage(
      `删除以下 ${commits.length} 个 commit？此操作会在一个 rebase 计划中改写后续历史：\n${preview}`,
      { modal: true },
      "删除所选 commit"
    );
    if (confirm !== "删除所选 commit") return;
    // Re-check immediately after the modal: user events may have refreshed the
    // view while it was open. No partial plan is ever sent to Git.
    const revalidated = this.selectedHashes(selected);
    if (!revalidated || revalidated.length !== selected.length) {
      throw new Error("删除确认期间 commit 列表已变化；未删除任何 commit。 ");
    }
    await this.runRebase(cwd, {
      items: this.itemsWith((hash) => (selectedSet.has(hash) ? "drop" : undefined)),
      operation: commits.length === 1 ? "删除 commit (drop)" : `批量删除 ${commits.length} 个 commit`,
      affectedCount: commits.length,
    });
  }

  private async combineWithPrevious(cwd: string, hash: string, action: "squash" | "fixup"): Promise<void> {
    // Pin the snapshot the prompt describes. The lock validation and the modal
    // are both async; if a refresh replaces the history in between, the
    // predecessor that was validated is no longer necessarily the predecessor
    // the rebase would combine into.
    const snapshotRevision = this.canonicalRevision;
    const ordered = [...this.commits].reverse();
    const index = ordered.findIndex((commit) => commit.hash === hash);
    if (index <= 0) {
      toast("warn", "第一个 commit 不能 squash 或 fixup。 ");
      return;
    }
    const target = ordered[index];
    const predecessor = ordered[index - 1];
    for (const commit of [target, predecessor]) {
      const patch = await this.locks.computePatchId(cwd, commit.hash);
      if (this.locks.isLocked(this.root!, commit.hash, patch)) {
        toast("warn", "目标 commit 或其前驱已锁定，不能 squash/fixup。 ");
        return;
      }
    }
    const label = action === "squash" ? "合并到上一个 (squash)" : "合并到上一个，丢弃 message (fixup)";
    const confirmed = await vscode.window.showWarningMessage(
      `${label}：${target.shortHash} “${target.subject}”？这会改写后续历史。`,
      { modal: true },
      action === "squash" ? "Squash" : "Fixup"
    );
    if (confirmed !== (action === "squash" ? "Squash" : "Fixup")) return;
    const current = [...this.commits].reverse();
    const currentIndex = current.findIndex((commit) => commit.hash === hash);
    if (
      this.canonicalRevision !== snapshotRevision
      || currentIndex <= 0
      || current[currentIndex - 1].hash !== predecessor.hash
    ) {
      toast("warn", "commit 列表已变化；未执行 squash/fixup，请确认后重试。 ");
      return;
    }
    await this.runRebase(cwd, {
      items: this.itemsWith((itemHash) => itemHash === hash ? action : undefined),
      operation: label,
      affectedCount: current.length - currentIndex + 1,
    });
  }

  private async ensureEditStop(cwd: string): Promise<void> {
    await ensureEditStopTarget(cwd);
  }

  private async commitAtEditStop(
    cwd: string,
    kind: "amend" | "new",
    message: unknown,
    sessionId?: unknown,
    revision?: unknown
  ): Promise<void> {
    if (typeof message !== "string" || !message.trim()) {
      this.compose.post({ type: "applyFailed", message: "Commit message 不能为空。" });
      return;
    }
    // Resolve the target once before the active-session comparison, then the
    // helper repeats the Git-state/staged guard immediately before its write.
    const stopped = await ensureEditStopTarget(cwd);
    const active = this.compose.activeSession();
    if (kind === "amend" && active?.hash !== stopped) {
      this.compose.post({ type: "applyFailed", message: "目标 edit commit 已变化；未执行 amend。" });
      this.compose.post({ type: "staleTarget", message: "当前停靠目标已变化；草稿仍保留。" });
      return;
    }
    if (kind === "new" && (active?.mode !== "staged" || active.editKind !== "new")) {
      this.compose.post({ type: "applyFailed", message: "新建 commit 的 Compose 上下文已过期；未执行 Git 写入。" });
      return;
    }
    await writeEditStopCommit(cwd, kind, message);
    this.compose.clearDraft(sessionId, revision);
    this.compose.post({ type: "applySucceeded" });
    this.post({ type: "applySucceeded" });
    toast("info", kind === "amend" ? "已 amend 当前 edit commit。" : "已在 edit 停靠创建新 commit。 ");
  }

  private async skipConflictRebase(cwd: string): Promise<void> {
    const [conflicts, stopped] = await Promise.all([conflictedFiles(cwd), rebaseStoppedSha(cwd)]);
    if (conflicts.length === 0) {
      toast("warn", "Skip 仅在存在冲突的暂停状态可用。 ");
      return;
    }
    const commit = stopped ? this.commits.find((item) => item.hash === stopped) : undefined;
    const confirmed = await vscode.window.showWarningMessage(
      `Skip 将丢弃 source commit ${commit?.shortHash ?? stopped?.slice(0, 10) ?? "unknown"} “${commit?.subject ?? "unknown"}” 的 patch；该改动不会被重放。继续？`,
      { modal: true },
      "丢弃 patch 并 Skip"
    );
    if (confirmed !== "丢弃 patch 并 Skip") return;
    const result = await runGit(["rebase", "--skip"], { cwd });
    if (result.code !== 0) throw new Error(result.stderr || result.stdout || "Skip 失败。");
    toast("info", "已 Skip 冲突 commit；其 patch 已丢弃。 ");
    // Skipping the last conflicted commit can end the rebase. In that case this
    // is the same terminal transition as Continue, so it must run the same
    // recovery: the user's autostash first, then a pending append/extract, then
    // complete or retire the Undo checkpoint. Leaving those to the background
    // poll would strand the undo record (and an extract snapshot) with no rebase
    // left to finish.
    if (!(await isRebaseInProgress(cwd))) {
      await this.finishRebaseEndedBySkip(cwd);
    }
  }

  /** Post-rebase bookkeeping when `git rebase --skip` ended the replay. */
  private async finishRebaseEndedBySkip(cwd: string): Promise<void> {
    // Publish the unpaused state before recovery and the lock audit, for the
    // same reason as Continue: those writes used to leave the panel "paused".
    await this.tryRefreshReadOnly("skip");
    await this.recoverPendingStash(cwd, this.root!);
    const appendRestored = await this.restorePendingAppend(cwd, this.root!);
    // Layer the extract only after the user's own autostash and any earlier
    // append have settled; otherwise two restores would fight over one index.
    // Do not return early when the append is still pending: the rebase has
    // ended, so Abort is no longer available, and skipping the bookkeeping
    // below would leave the Undo checkpoint pending forever.
    if (appendRestored && !this.getPendingStash(this.root!)) {
      await this.recoverPendingExtract(cwd, this.root!);
    }
    const pending = this.takePendingRewrite(this.root!);
    if (!pending) {
      return;
    }
    const newTip = await this.headTip(cwd);
    if (pending.oldTip !== newTip) {
      await this.reportRewrite(
        cwd,
        pending.operation,
        pending.oldTip,
        pending.affectedCount,
        pending.undoRecord,
        pending.base
      );
    } else {
      if (pending.undoRecord) await this.undo.mark(pending.undoRecord, "aborted");
      this.log("rebase", `${pending.operation} 未改变 HEAD；未报告历史改写。`);
    }
  }

  private async undoLatest(cwd: string, requestedId?: unknown): Promise<void> {
    const recordRoot = await repoRoot(cwd);
    if (!recordRoot) {
      toast("warn", "当前目录不是 Git 仓库，不能撤销。 ");
      return;
    }
    const record = typeof requestedId === "string"
      ? this.undo.records().find(
          (item) => item.id === requestedId && item.status === "completed" && item.repository === recordRoot
        )
      : this.undo.latestCompleted(recordRoot);
    if (!record) {
      toast("warn", "没有可安全撤销的操作。 ");
      return;
    }
    // `record.beforeRef` is an internal `refs/git-rebase-visual/...` checkpoint
    // name, so it cannot be option-shaped.
    const [inProgress, branch, head, dirty, ref, root] = await Promise.all([
      isRebaseInProgress(cwd), currentBranch(cwd), this.headTip(cwd), isDirty(cwd),
      runGit(["show-ref", "--verify", "--quiet", record.beforeRef], { cwd }), repoRoot(cwd),
    ]);
    if (!root || root !== record.repository) {
      toast("warn", "Undo 记录属于另一个仓库，不能在当前仓库撤销。 ");
      return;
    }
    const extractedContent = record.operation === "代码回退至工作区" || record.operation === "代码回退至暂存区";
    const safe = undoPreflight({
      rebaseInProgress: inProgress, currentBranch: branch, expectedBranch: record.branch,
      head, expectedAfterTip: record.afterTip, dirty, refExists: ref.code === 0, extractedContent,
    });
    if (!safe.ok) {
      toast("warn", safe.reason!);
      return;
    }
    const confirm = await vscode.window.showWarningMessage(
      `撤销“${record.operation}”：${record.afterTip?.slice(0, 10)} → ${record.beforeTip.slice(0, 10)}。这会改写本地历史；若已推送，必须由你自行确认并使用 force-with-lease，插件不会自动推送。`,
      { modal: true }, "撤销"
    );
    if (confirm !== "撤销") return;
    // --keep rejects instead of silently losing a dirty merge/worktree state.
    // `record.beforeRef` is the same internal checkpoint ref checked above.
    const reset = await runGit(
      ["reset", "--keep", record.beforeRef],
      { cwd }
    );
    if (reset.code !== 0) throw new Error(reset.stderr || reset.stdout || "撤销失败；工作区未被丢弃。 ");
    await this.undo.mark(record, "undone");
    toast("info", `已撤销 ${record.operation}；未自动 force push。`);
  }

  private async showUndoHistory(): Promise<void> {
    const cwd = this.cwd();
    const root = cwd ? await repoRoot(cwd) : undefined;
    if (!root) {
      toast("warn", "当前目录不是 Git 仓库，无法显示 Undo 历史。 ");
      return;
    }
    const items = this.undo.records().filter((record) => record.repository === root).map((record) => ({
      label: `${record.status === "completed" ? "↺" : "—"} ${record.operation} · ${record.status}`,
      description: `${record.beforeTip.slice(0, 10)} → ${record.afterTip?.slice(0, 10) ?? "pending"}`,
      detail: `${record.createdAt} · ${record.affectedSteps} steps`,
      record,
    }));
    const choice = await vscode.window.showQuickPick(items, { placeHolder: "最近操作历史；仅 completed 项可撤销" });
    if (choice?.record.status === "completed") {
      await this.undoLatest(cwd!, choice.record.id);
    }
  }

  private async handleReorder(cwd: string, request: FromWebview): Promise<void> {
    // A webview may be stale, filtered, or tampered with. Derive the only valid
    // result from source/anchor/placement and require its full canonical order.
    const canonicalOrder = [...this.commits].reverse().map((commit) => commit.hash);
    const checked = validateReorderRequest(
      request,
      canonicalOrder,
      this.canonicalRevision,
      this.lockedHashes
    );
    if (!checked.ok) {
      toast("warn", checked.reason);
      await this.refresh();
      return;
    }
    const { sourceHash, anchorHash, placement, affectedCount } = checked.value;
    const byHash = new Map(this.commits.map((commit) => [commit.hash, commit]));
    const source = byHash.get(sourceHash)!;
    const anchor = byHash.get(anchorHash)!;
    const confirm = await vscode.window.showWarningMessage(
      `将 ${source.shortHash} “${source.subject}” 移动到 ${anchor.shortHash} “${anchor.subject}”${placement === "after" ? "之后" : "之前"}；将改写至少 ${affectedCount} 个 commit 的 hash。继续吗？`,
      { modal: true },
      "重排"
    );
    if (confirm !== "重排") {
      await this.refresh();
      return;
    }
    // Revalidate after the confirmation. The view can refresh while its modal is open.
    const finalCheck = validateReorderRequest(
      request,
      [...this.commits].reverse().map((commit) => commit.hash),
      this.canonicalRevision,
      this.lockedHashes
    );
    if (!finalCheck.ok) {
      toast("warn", `${finalCheck.reason} 未执行 Git 写入。`);
      await this.refresh();
      return;
    }
    const finalByHash = new Map(this.commits.map((commit) => [commit.hash, commit]));
    const items: RebaseItem[] = finalCheck.value.order.map((hash) => ({
      hash,
      action: "pick",
      subject: finalByHash.get(hash)!.subject,
    }));
    await this.runRebase(cwd, {
      items,
      operation: "拖拽重排",
      affectedCount: finalCheck.value.affectedCount,
    });
    await this.refresh();
  }

  /** Base = parent of the range's ORIGINAL oldest commit (independent of reordering). */
  private async computeBase(cwd: string): Promise<RebaseBase | undefined> {
    if (this.commits.length === 0) {
      return undefined;
    }
    const oldest = this.commits[this.commits.length - 1].hash;
    return resolveBase(cwd, oldest);
  }

  // ---- pending-stash tracking (per repo, survives reloads) ---------------

  private getPendingStash(root: string): string | undefined {
    const map = this.ctx.workspaceState.get<Record<string, string>>(
      PENDING_STASH_KEY,
      {}
    );
    return map[root];
  }

  private async setPendingStash(root: string, sha: string): Promise<void> {
    const map = this.ctx.workspaceState.get<Record<string, string>>(
      PENDING_STASH_KEY,
      {}
    );
    map[root] = sha;
    await this.ctx.workspaceState.update(PENDING_STASH_KEY, map);
  }

  private async clearPendingStash(root: string): Promise<void> {
    const map = this.ctx.workspaceState.get<Record<string, string>>(
      PENDING_STASH_KEY,
      {}
    );
    if (map[root]) {
      delete map[root];
      await this.ctx.workspaceState.update(PENDING_STASH_KEY, map);
    }
  }

  private getPendingAppend(root: string): PendingAppend | undefined {
    return this.ctx.workspaceState.get<Record<string, PendingAppend>>(
      PENDING_APPEND_KEY,
      {}
    )[root];
  }

  private async setPendingAppend(root: string, pending: PendingAppend): Promise<void> {
    const map = this.ctx.workspaceState.get<Record<string, PendingAppend>>(
      PENDING_APPEND_KEY,
      {}
    );
    map[root] = pending;
    await this.ctx.workspaceState.update(PENDING_APPEND_KEY, map);
  }

  private async clearPendingAppend(root: string): Promise<void> {
    const map = this.ctx.workspaceState.get<Record<string, PendingAppend>>(
      PENDING_APPEND_KEY,
      {}
    );
    if (map[root]) {
      delete map[root];
      await this.ctx.workspaceState.update(PENDING_APPEND_KEY, map);
    }
  }

  private getPendingExtract(root: string): PendingExtract | undefined {
    return this.ctx.workspaceState.get<Record<string, PendingExtract>>(
      PENDING_EXTRACT_KEY,
      {}
    )[root];
  }

  /**
   * Completes a pre-stash intent record by finding the stash it labelled.
   *
   * `git stash push` and `workspaceState.update` cannot be one atomic write. If
   * the process dies between them, the record has an empty sha but the stash is
   * already in the reflog under the exact label written first. Adopt that entry
   * instead of leaving both an orphan stash and a stuck record.
   *
   * A readable stash list with no matching label means the stash was never
   * created; the reset content is still in the worktree/index and the paused
   * rebase owns the next decision, so the empty intent can be cleared. An
   * unreadable list is not evidence of absence: keep the record and let the
   * reconcile guard report it as pending.
   */
  private async adoptPendingExtract(
    cwd: string,
    root: string
  ): Promise<PendingExtract | undefined> {
    const pending = this.getPendingExtract(root);
    if (!pending || pending.changeStash) return pending;
    if (!pending.label) {
      await this.clearPendingExtract(root);
      return undefined;
    }
    // `%s` is the stash commit subject (`On <branch>: <message>`), while the
    // label persisted here is only the message. Accept both exact and suffix
    // forms; the suffix is specific enough because the label carries the target
    // sha and a per-attempt token.
    const matchesLabel = (subject: string): boolean =>
      subject === pending.label || subject.endsWith(`: ${pending.label}`);
    const read = await readStashList(cwd);
    if (read.state === "unreadable") {
      // The reflog is corrupt, but `refs/stash` may still name the commit. Read
      // its subject directly instead of treating an empty `stash list` as
      // "there is no stash": clearing here is how the only recovery record was
      // lost while the content still existed under refs/stash.
      const ref = await runGit(["log", "-1", "--format=%H%x1f%s", "refs/stash"], { cwd });
      if (ref.code === 0) {
        const [sha, ...subjectParts] = ref.stdout.trim().split("\x1f");
        const subject = subjectParts.join("\x1f");
        if (sha && subject && matchesLabel(subject)) {
          const next: PendingExtract = { ...pending, changeStash: sha };
          await this.setPendingExtract(root, next);
          return next;
        }
      }
      return pending;
    }
    if (read.state === "empty") {
      // A readable, genuinely empty stack is the only evidence that the stash
      // was never created; the reset content is still in the worktree/index.
      await this.clearPendingExtract(root);
      return undefined;
    }
    const list = await runGit(["stash", "list", "--format=%H%x1f%s"], { cwd });
    if (list.code !== 0 || !list.stdout.trim()) return pending;
    const match = list.stdout
      .split(/\r?\n/)
      .map((line) => line.split("\x1f"))
      .find((parts) => parts.length >= 2 && matchesLabel(parts.slice(1).join("\x1f")));
    if (!match) {
      await this.clearPendingExtract(root);
      return undefined;
    }
    const next: PendingExtract = { ...pending, changeStash: match[0] };
    await this.setPendingExtract(root, next);
    return next;
  }

  private async setPendingExtract(root: string, pending: PendingExtract): Promise<void> {
    const map = this.ctx.workspaceState.get<Record<string, PendingExtract>>(
      PENDING_EXTRACT_KEY,
      {}
    );
    map[root] = pending;
    await this.ctx.workspaceState.update(PENDING_EXTRACT_KEY, map);
  }

  private async clearPendingExtract(root: string): Promise<void> {
    const map = this.ctx.workspaceState.get<Record<string, PendingExtract>>(
      PENDING_EXTRACT_KEY,
      {}
    );
    if (map[root]) {
      delete map[root];
      await this.ctx.workspaceState.update(PENDING_EXTRACT_KEY, map);
    }
  }

  /**
   * Starts a recovery pass without blocking the render path. Overlapping calls
   * share one promise, and a pass that keeps ending in `pending` is retried with
   * exponential backoff: probing an unresolvable record costs 6-14 Git calls,
   * and repeating that every 1.5 s poll is pure waste.
   */
  private scheduleRecovery(root: string): Promise<void> {
    if (this.recoveryPass) {
      return this.recoveryPass;
    }
    if (Date.now() < this.recoveryNotBefore) {
      return Promise.resolve();
    }
    const pass = this.reconcilePendingState(root)
      .catch((error) => {
        this.log("recovery", `恢复失败：${String((error as any)?.message ?? error)}`);
      })
      .finally(() => {
        this.recoveryPass = undefined;
        if (this.getPendingStash(root) || this.getPendingAppend(root) || this.getPendingExtract(root)) {
          this.recoveryFailures += 1;
          const delay = Math.min(30_000, 1_500 * 2 ** Math.min(this.recoveryFailures, 4));
          this.recoveryNotBefore = Date.now() + delay;
        } else {
          this.recoveryFailures = 0;
          this.recoveryNotBefore = 0;
        }
      });
    this.recoveryPass = pass;
    return pass;
  }

  /**
   * Reconciles the persisted recovery records with authoritative Git state.
   *
   * Runs single-flight per record: a poll, a workspace event and a read action
   * may all call this while one recovery is in flight, so the second caller
   * awaits the same promise instead of queueing a second Git write. Nothing here
   * trusts the persisted flag alone — the stash list, the index/worktree content
   * and the `targetHash` ancestry decide what is actually true.
   */
  private async reconcilePendingState(root: string): Promise<void> {
    const { stash, append, extract } = await runPendingRecovery(this.recovery, {
      pendingStash: () => this.getPendingStash(root),
      pendingAppend: () => this.getPendingAppend(root),
      pendingExtract: () => this.getPendingExtract(root),
      reconcileStash: (sha) => reconcilePendingStash(root, sha),
      reconcileAppend: (record) => reconcilePendingAppend(root, record),
      // Adoption belongs inside the locked pass, not only in the terminal
      // Continue/Abort/Skip paths: a refresh after a crash must claim the
      // labelled stash and write its sha before the banner is rendered.
      reconcileExtract: async (record) => {
        const adopted = record.changeStash
          ? record
          : await this.adoptPendingExtract(root, root);
        if (!adopted) {
          return { kind: "resolved", detail: "回退快照意图没有对应的 stash，内容仍在工作区/暂存区" };
        }
        return reconcilePendingExtract(root, adopted);
      },
      settleStash: async (outcome) => {
        await this.applyPendingOutcome(root, outcome, "autostash", async () => this.clearPendingStash(root));
      },
      settleAppend: async (outcome) => {
        await this.applyPendingOutcome(root, outcome, "append", async () => this.clearPendingAppend(root));
      },
      settleExtract: async (outcome) => {
        await this.applyPendingOutcome(root, outcome, "extract", async () => this.clearPendingExtract(root));
      },
      // Recovery writes the index and worktree, so it must own the same lock a
      // user-initiated mutation would. Acquisition is non-blocking: a busy lock
      // means "skip this tick", never "wait in line behind a rebase".
      locked: (work) => this.withMutationLock("recoverPendingState", "恢复待处理改动", "host:recovery", work),
    });
    if (stash) {
      this.log("recovery", `autostash ${describeOutcome(stash)}`);
    }
    if (append) {
      this.log("recovery", `append ${describeOutcome(append)}`);
    }
    if (extract) {
      this.log("recovery", `extract ${describeOutcome(extract)}`);
    }

    if (!this.getPendingStash(root) && !this.getPendingAppend(root) && !this.getPendingExtract(root)) {
      this.pendingWarnings = clearPendingWarnings(this.pendingWarnings);
      this.recoveryNotice = currentBannerText(this.pendingWarnings);
    }
  }

  /**
   * Runs Git-writing work only when the mutation lock is free. Returns undefined
   * when it is not: recovery is opportunistic and retried on the next quiet
   * refresh, so queueing behind a rebase would only risk overlapping writes.
   */
  private async withMutationLock<T>(
    action: string,
    label: string,
    source: string,
    work: () => Promise<T>
  ): Promise<T | undefined> {
    const acquired = this.mutations.tryAcquire({ action, label, source });
    if (!acquired.ok) {
      this.log("recovery", `跳过恢复：${this.mutations.current()?.action ?? "mutation"} 正在执行`);
      return undefined;
    }
    this.armWatchdog(acquired.owner);
    try {
      return await work();
    } finally {
      this.mutations.markSettled(acquired.owner);
      this.mutations.release(acquired.owner);
      this.resetBusyFeedback();
      this.disarmWatchdog(acquired.owner);
      // A poll that landed while recovery owned the lock was deferred; start it
      // now instead of waiting for the next 1.5 s tick.
      this.flushDeferredRefresh();
    }
  }

  /**
   * Applies a reconcile outcome. A resolved/restored record is cleared (because
   * its content is verifiably back) and a still-pending record is kept with one
   * warning.
   *
   * A settled outcome is announced here — see `announceSettled`. Announcing from
   * this single point means every caller (the poll, Continue, Abort, append)
   * gets the same message exactly once, because `clear()` removes the record
   * that would trigger a second one.
   *
   * Returns a short user-facing summary, or undefined when the outcome needs no
   * further message (resolved, nothing restored).
   */
  private async applyPendingOutcome(
    root: string,
    outcome: PendingReconcile,
    kind: "autostash" | "append" | "extract",
    clear: () => Promise<void>
  ): Promise<string | undefined> {
    if (outcome.kind === "none") {
      return undefined;
    }
    this.log(
      "recovery",
      `${kind} ${outcome.kind} ${outcome.detail ?? ""}`
    );
    if (outcome.kind === "pending") {
      this.log("recovery", `${kind} 保持待恢复：${outcome.reason} ${outcome.detail}`);
      // Re-resolved on every pass: `stash@{n}` is a position, so a concurrent
      // `stash push` moves this stash and freezes a stale name into the banner.
      const name = await stashNameForSha(root, outcome.stashSha);
      const text = this.pendingWarningText(kind, name, outcome);
      const observed = observePendingWarning(this.pendingWarnings, outcome.stashSha, outcome.reason, text);
      this.pendingWarnings = observed.state;
      // Render from the persisted banner state, not from this record: a
      // dismissed banner must not reappear on the next poll.
      this.recoveryNotice = currentBannerText(this.pendingWarnings);
      if (observed.shouldNotify) {
        const label = name ?? `sha ${outcome.stashSha.slice(0, 7)}`;
        const first = recoveryCommands(name, outcome.stashSha, outcome.presence)[0];
        const noun = kind === "append" ? "追加" : kind === "extract" ? "代码回退" : "自动 stash";
        const saved = kind === "extract" ? "回退内容" : "原始改动";
        toast(
          "warn",
          `未完成的${noun}恢复：${saved}仍保存在 ${label}（sha ${outcome.stashSha.slice(0, 7)}）。${outcome.reason}。可手动执行 “${first.command}” 恢复；内容被确认回到工作区之前，插件不会删除它自己的这个条目。`
        );
      }
      return this.recoveryNotice;
    }

    for (const removal of outcome.stashRemoved ?? []) {
      // Only entries this extension created are ever passed to the removal path.
      // `removed` is the expected shape; `kept` means the entry still holds the
      // content (it could not be verified back, or the slot refused to move) and
      // the user has to be told.
      this.log(
        "recovery",
        `${removal.status === "removed" ? "已删除" : "保留"} stash name=${removal.name ?? "(none)"} sha=${removal.sha}${removal.message ? ` reason=${removal.message}` : ""}`
      );
    }
    await clear();
    if (
      !this.getPendingStash(root)
      && !this.getPendingAppend(root)
      && !this.getPendingExtract(root)
    ) {
      this.pendingWarnings = clearPendingWarnings(this.pendingWarnings);
      this.recoveryNotice = currentBannerText(this.pendingWarnings);
    }
    // Announced after `clear()` so the record cannot re-trigger it: a second
    // pass finds nothing pending and has nothing to say.
    this.announceSettled(kind, outcome);
    return outcome.kind === "restored" ? outcome.detail : undefined;
  }

  /**
   * Banner text for a record that is still pending. It always carries the exact
   * manual commands: the extension will not remove an entry whose content it
   * could not confirm is back, so the banner is the user's recovery surface, not
   * a notice about something already handled.
   */
  private pendingWarningText(
    kind: "autostash" | "append" | "extract",
    name: string | undefined,
    outcome: Extract<PendingReconcile, { kind: "pending" }>
  ): string {
    const steps = recoveryCommands(name, outcome.stashSha, outcome.presence);
    // The sha is the stable identity and is always printed; the slot is a hint.
    const label = name
      ? `${name}（sha ${outcome.stashSha.slice(0, 7)}）`
      : `sha ${outcome.stashSha.slice(0, 7)}（当前无法解析 stash@{n}，请先执行 git stash list 并用 sha 或当前槽位恢复）`;
    const headline = kind === "append"
      ? `追加事务未完成：原始改动仍保存在 ${label}。${outcome.reason}。`
      : kind === "extract"
        ? `代码回退尚未完成：回退内容仍保存在 ${label}。${outcome.reason}。`
        : `自动 stash 尚未恢复：改动仍保存在 ${label}。${outcome.reason}。`;
    return `${headline}可手动执行：${steps.map((step) => `${step.label} → ${step.command}`).join("；")}。内容被确认回到工作区之前，插件不会删除它自己的这个条目。`;
  }

  /**
   * Restores a previously auto-stashed change set (identified by sha), called
   * after a rebase fully finishes or the user Continues/Aborts. Robust to the
   * user having already popped it manually elsewhere (gone => clear silently).
   */
  private async recoverPendingStash(cwd: string, root: string): Promise<void> {
    const sha = this.getPendingStash(root);
    if (!sha) {
      return;
    }
    // Apply-then-verify instead of pop: a conflicting pop used to clear the
    // record before the failure was examined, stranding the stash with no
    // warning on the next refresh. `apply --index` keeps the recovery copy
    // until the content is confirmed present.
    const outcome = await reconcilePendingStash(cwd, sha);
    // The user-facing notice comes from `applyPendingOutcome`, which announces a
    // restore and any leftover recovery copy from one place.
    const summary = await this.applyPendingOutcome(root, outcome, "autostash", async () =>
      this.clearPendingStash(root)
    );
    if (summary && outcome.kind !== "restored") {
      this.log("recovery", `autostash 保持待恢复：${summary}`);
    }
  }

  /**
   * Applies (or, after an abort, retires) the snapshot captured by a
   * revert-to-worktree/index operation.
   *
   * `reconcilePendingExtract` decides from Git state whether the selected
   * commit is back in HEAD (aborted: the snapshot is redundant) or permanently
   * dropped (completed: apply it). It is apply-only and keeps the entry until
   * the content is positively verified, so a conflict leaves both the user's
   * changes and this snapshot recoverable.
   *
   * Returns `"pending"` while the record is still waiting, `"unknown"` when the
   * snapshot disappeared without the content being found (the user may have
   * popped, applied or dropped it by hand), and otherwise how the content was
   * confirmed. Callers must not translate every non-pending outcome into
   * "content is back": `reconcilePendingStash` also resolves a vanished entry
   * whose content was never seen.
   */
  private async recoverPendingExtract(
    cwd: string,
    root: string
  ): Promise<"restored" | "present" | "unknown" | "pending"> {
    const pending = await this.adoptPendingExtract(cwd, root);
    if (!pending) {
      return "present";
    }
    const outcome = await reconcilePendingExtract(cwd, pending);
    const summary = await this.applyPendingOutcome(root, outcome, "extract", async () =>
      this.clearPendingExtract(root)
    );
    if (summary && outcome.kind !== "restored") {
      this.log("recovery", `extract 保持待恢复：${summary}`);
    }
    if (outcome.kind === "pending") {
      return "pending";
    }
    if (outcome.kind === "resolved") {
      return outcome.contentConfirmed === false ? "unknown" : "present";
    }
    return "restored";
  }

  /**
   * Tells the user, once, that recovery finished — and, when one of the
   * extension's own entries had to stay, why.
   *
   * The expected settled shape is silent beyond one line: the extension removed
   * its own entry, so `git stash list` looks exactly as it did before the plugin
   * acted. A recovery that restores content and then leaves its own entry behind
   * is what stranded the 0.8.1 report — a bare `git stash pop` hit the plugin's
   * `-u` entry first and failed with `could not restore untracked files from
   * stash`, so the user's own stash became hard to pop.
   *
   * The message therefore reports the *outcome*, not a chore: entries removed
   * are not mentioned (that is the correct, invisible behaviour), and an entry
   * that had to stay is named with the reason and the exact command. It never
   * claims a removal that did not happen.
   *
   * Only `restored`/`resolved` reach here: a `pending` record still has its own
   * warning and banner, and re-announcing it would resurrect a dismissed banner.
   */
  private announceSettled(
    kind: "autostash" | "append" | "extract",
    outcome: Extract<PendingReconcile, { kind: "restored" | "resolved" }>
  ): void {
    if (outcome.kind !== "restored" && outcome.kind !== "resolved") {
      return;
    }
    const name0 = kind === "append" ? "追加快照" : kind === "extract" ? "代码回退快照" : "自动 stash";
    const removals = outcome.stashRemoved ?? [];
    // `resolved` covers both "content is back in the worktree" and an aborted
    // extract whose content is in HEAD. Name the confirmation, not a location.
    const state = outcome.kind === "restored" ? "已完成" : "已确认";
    const settled = `${name0}恢复${state}`;

    // Classification is by `kind`, a field the Git module sets at the moment it
    // knows which branch it took. It used to be `removal.message.includes("git
    // stash store")`, and that got both directions wrong:
    //
    //   - the `ambiguous-refusal` message ends with `可用 git stash store <sha>
    //     逐个恢复`, so a refusal that restored *nothing* was announced as
    //     "删到了别的条目…已原样恢复";
    //   - an unreadable post-drop listing contains no such substring, so it fell
    //     into the leftover branch and offered `git stash drop stash@{0}` — a
    //     command naming a slot whose occupant was unknown.
    //
    // Prose is for humans; it must not be the input to a decision.
    const leftovers = removals.filter((removal) => removal.kind === "leftover");
    const restored = removals.filter((removal) => removal.kind === "undo-restored");
    const unverified = removals.filter(
      (removal) => removal.kind === "undo-unknown" || removal.kind === "ambiguous-refusal"
    );
    // A removal whose drop was applied but never cross-checked. `removed`, with a
    // caveat that has to reach the log: the entry is demonstrably gone, but a
    // second loss inside the same window could not be ruled out.
    const caveats = removals.filter((removal) => removal.uncrosschecked === true);

    if (caveats.length > 0) {
      this.log(
        "recovery",
        `recovery ${kind} ${outcome.kind} uncrosschecked=${caveats
          .map((removal) => removal.sha.slice(0, 7))
          .join(",")} ${caveats.map((removal) => removal.message ?? "").filter(Boolean).join("；")}`
      );
      toast(
        "warn",
        settled +
          `，插件自己的临时条目已删除，但删除前的 stash 列表未能读取，无法交叉核对是否有别的条目在同一次删除中一起消失。` +
          `请执行 git stash list 确认你原有的 stash 都还在。`
      );
    }

    if (unverified.length > 0) {
      // Nothing was restored and no victim can be named. Saying "已恢复" here — or
      // naming a slot to drop — would both be inventions. The one useful thing
      // to pass on is the message, which says how to check by hand.
      const why = unverified.map((removal) => removal.message).filter(Boolean).join("；");
      this.log("recovery", `recovery ${kind} ${outcome.kind} unverified=${unverified.length} ${why}`);
      toast(
        "warn",
        settled +
          `，但在删除临时条目时出现无法确认的情况：${why || "无法确定删除的是哪一条"}。` +
          `插件没有恢复任何条目，也没有再删除任何内容；请先执行 git stash list 核对后再决定。`
      );
      return;
    }

    if (restored.length > 0) {
      // The user's entry was dropped and put back. This must never be announced
      // as our leftover with a cleanup command: the entry named is theirs, it is
      // back, and telling them to delete it would be the exact hazard this round
      // removed.
      const why = restored.map((removal) => removal.message).filter(Boolean).join("；");
      this.log("recovery", `recovery ${kind} ${outcome.kind} undone=${restored.length} ${why}`);
      toast("warn", `${settled}，但删除临时条目时删到了别的条目：${why}`);
      if (leftovers.length === 0) {
        return;
      }
    }

    if (leftovers.length === 0) {
      // Nothing of ours is left behind. A `resolved` with no removal has nothing
      // to report at all — the record simply stopped having anything to do.
      // A `caveats`-only result already told the user everything above (the
      // removal happened, the cross-check did not), so a cheerful "已删除" line
      // would contradict it.
      if (outcome.kind === "restored" && caveats.length === 0) {
        toast("info", `已恢复${name0}的改动，插件自己的临时 stash 已删除。`);
      }
      return;
    }

    const label = leftovers
      .map((removal) =>
        removal.name
          ? `${removal.name}（sha ${removal.sha.slice(0, 7)}）`
          : `sha ${removal.sha.slice(0, 7)}`
      )
      .join("、");
    const why = leftovers
      .map((removal) => removal.message)
      .filter(Boolean)
      .join("；");
    const drops = leftovers
      .filter((removal) => removal.name)
      .map((removal) => `git stash drop ${removal.name}`);
    const cleanup = drops.length
      ? `确认无误后可自行执行 “${drops.join("”；“")}” 清理。`
      : `槽位当前无法解析，可执行 \`git stash list\` 找到它后自行删除。`;
    this.log("recovery", `announce ${kind} ${outcome.kind} kept=${leftovers.length} ${why}`);
    toast(
      "warn",
      `${settled}，但插件自己的临时条目 ${label}没有删除：${why || "无法安全确认内容已回到工作区"}。` +
        // Not "deleting it cannot lose anything": a `kept` entry may be one whose
        // bytes are back in the worktree while the index no longer reproduces
        // the staged half, so the entry is still the only record of the
        // staged/unstaged split. The honest instruction is to check first.
        `请先核对该条目里的改动已在工作区与索引中，再决定是否删除；${cleanup}` +
        `你自己压入的 stash 从头到尾没有被改动。`
    );
  }

  /**
   * Human-readable label for a stash commit sha: the current `stash@{n}` when it
   * resolves, otherwise the sha itself. The old `"对应 stash"` fallback named
   * nothing a user could type.
   */
  private async stashNameBySha(cwd: string, sha: string): Promise<string> {
    return (await stashNameForSha(cwd, sha)) ?? `sha ${sha.slice(0, 7)}`;
  }

  /**
   * Restores stashes recorded while appending staged changes to a commit.
   *
   * Every branch is decided by reconciliation against Git state rather than by
   * the persisted `amended` flag: content that is already back in the index or
   * the amended commit is resolved without re-applying, and the transaction's own
   * entries are removed only once their content is confirmed present.
   */
  private async restorePendingAppend(
    cwd: string,
    root: string,
    restoreOriginalIndex = false
  ): Promise<boolean> {
    const pending = this.getPendingAppend(root);
    if (!pending) {
      return true;
    }
    if (!restoreOriginalIndex && !pending.amended) {
      // A paused append failed before --amend. Continue must not silently
      // discard the original staged snapshot; tell the user to Abort or restore
      // it manually before proceeding. The record stays for reconciliation.
      const name = await this.stashNameBySha(cwd, pending.changeStash);
      // Build the manual steps from the observed state, not from a fixed order.
      // When the staged half is already back in the index, `git stash apply
      // --index` is guaranteed to fail ("already exists in index ... Try without
      // --index"), so it must not be the command the user is told to run.
      // Abort is the primary action here and is named first in the text.
      const presence = await stashPresence(cwd, pending.changeStash);
      const steps = recoveryCommands(name, pending.changeStash, presence);
      const manual = steps.map((step) => `${step.label} → ${step.command}`).join("；");
      const text = `追加事务未完成：原始改动仍保存在 ${name}（sha ${pending.changeStash.slice(0, 7)}）。暂存内容尚未写入目标 commit，因此不能 Continue。请选择 Abort 以自动恢复并结束本次追加；如仍要手动处理：${manual}。`;
      const observed = observePendingWarning(
        this.pendingWarnings,
        pending.changeStash,
        "追加尚未到达 amend 步骤",
        text
      );
      this.pendingWarnings = observed.state;
      if (observed.shouldNotify) {
        toast("warn", text);
      }
      return false;
    }
    // The stored target decides whether the amend landed, but reconciliation
    // also verifies the content, so a completed append with a manually restored
    // worktree resolves silently instead of re-applying or warning.
    const outcome = await reconcilePendingAppend(cwd, pending);
    // Announcement is centralised in `applyPendingOutcome`.
    const summary = await this.applyPendingOutcome(root, outcome, "append", async () =>
      this.clearPendingAppend(root)
    );
    if (summary && outcome.kind !== "restored") {
      this.log("recovery", `append 保持待恢复：${summary}`);
    }
    return outcome.kind !== "pending";
  }

  /**
   * Restores the original snapshot when setup failed before a pending record.
   * Uses the same reconciliation as recovery, so the entry is removed only when
   * its content is confirmed back; a conflict keeps both the entry and the
   * instructions.
   */
  private async restoreAppendSnapshot(cwd: string, sha: string): Promise<void> {
    const outcome = await reconcilePendingStash(cwd, sha);
    if (outcome.kind === "pending") {
      const name = await stashNameForSha(cwd, sha);
      // The sha is the stable identity; the slot is a hint that may move. Pass
      // the probe the decision was already based on so the printed command
      // cannot be one that is guaranteed to fail (index half already present).
      const steps = recoveryCommands(name, sha, outcome.presence);
      toast(
        "warn",
        `恢复原始改动时有冲突：${outcome.reason}。安全副本 ${name ?? "（当前槽位无法解析）"}（sha ${sha.slice(0, 7)}）仍保留，可手动执行：${steps[0].command}`
      );
      return;
    }
    // No record exists on this path (setup failed before one was written), so
    // `applyPendingOutcome` is not involved and the notice is raised here.
    if (outcome.kind === "restored" || outcome.kind === "resolved") {
      this.announceSettled("append", outcome);
    }
  }

  /**
   * Ensures a clean tree for a rebase. Returns true if the operation may
   * proceed. In auto-stash mode a dirty tree is stashed (recorded as pending so
   * it is applied on completion / Continue / Abort — applied, never popped, so
   * the recovery copy survives). In manual mode a dirty tree blocks the
   * operation with a warning.
   */
  private async prepareCleanTree(
    cwd: string,
    root: string
  ): Promise<{ proceed: boolean; stashed: boolean }> {
    if (!(await isDirty(cwd))) {
      return { proceed: true, stashed: false };
    }
    if (!getAutoStash()) {
      toast(
        "warn",
        "工作区/暂存区有未提交内容，无法执行该操作。请先点顶部 Stash 按钮或自行 git stash（或在设置中开启 autoStash）后再试。"
      );
      return { proceed: false, stashed: false };
    }
    const sha = await stashPush(cwd, "git-rebase-visual auto-stash");
    if (sha) {
      await this.setPendingStash(root, sha);
    }
    return { proceed: true, stashed: !!sha };
  }

  private async headTip(cwd: string): Promise<string | undefined> {
    // No `--end-of-options` here, and the reason is specific to `rev-parse`:
    // without `--verify` it prints the marker itself on stdout
    // (`--end-of-options\n<sha>`, measured), so adding one would corrupt the
    // hash this returns. That is why the marker is only ever used on
    // `rev-parse --verify …` in this codebase. The argument is the literal
    // `"HEAD"`, so there is nothing user-influenced to protect anyway.
    const result = await runGit(["rev-parse", "HEAD"], { cwd });
    return result.code === 0 ? result.stdout.trim() : undefined;
  }

  /**
   * Audits patch-id locks after a completed rewrite. A normal replay is allowed:
   * its hash changes while its patch-id remains locked. If a direct or indirect
   * rewrite loses a locked patch instead, keep the original persisted lock and
   * make the existing private-ref Undo checkpoint immediately actionable.
   *
   * Returns true when a warning was raised. The warning is fire-and-forget; its
   * Undo action acquires the mutation lock only if the user actually chooses it.
   */
  private async warnMissingLockedPatches(
    cwd: string,
    operation: string,
    root: string,
    beforeTip: string | undefined,
    undoRecord?: UndoRecord,
    base?: RebaseBase
  ): Promise<boolean> {
    const lockedPatchIds = this.locks.lockedPatchIds(root);
    const lockedHashes = this.locks.lockedHashes(root);
    if ((lockedPatchIds.size === 0 && lockedHashes.size === 0) || !beforeTip) {
      return false;
    }

    // A known base is the exact rewrite boundary. Commits below it were not
    // replayed and keep their hashes, so only the two segments between the base
    // and the tips can contain a lost locked patch:
    //   before: base..oldTip  (what the rewrite consumed)
    //   after:  base..HEAD    (what it produced)
    //
    // "Exact" is not a size bound. When upstream is the root commit,
    // `resolveBase` returns `{root:false, base:<root>}` because the root is not
    // in the rendered range; the segment is then the whole branch. The root flag
    // alone is therefore not enough, so check the base structurally and treat
    // that shape as the fallback. Both shapes are capped: a rebase of any size
    // must not hold the mutation lock for minutes.
    const baseIsRoot = base && !base.root ? await isRootCommit(cwd, base.base) : false;
    const exactBase = base && !base.root && !baseIsRoot ? base.base : undefined;
    const scanLimit = LOCK_AUDIT_SCAN_LIMIT;
    const beforeRevision = exactBase ? `${exactBase}..${beforeTip}` : beforeTip;
    const afterRevision = exactBase ? `${exactBase}..HEAD` : "HEAD";
    const readRange = async (
      revision: string
    ): Promise<{ hashes: string[]; truncated: boolean } | undefined> => {
      // Always cap, exact range or not. Ask for one extra row so "exactly at the
      // limit" is distinguishable from "there is more", without a second count.
      const args = ["rev-list", `--max-count=${scanLimit + 1}`, revision];
      const res = await runGit(args, { cwd });
      if (res.code !== 0) {
        return undefined;
      }
      let hashes = res.stdout.split(/\r?\n/).map((hash) => hash.trim()).filter(Boolean);
      let truncated = false;
      if (hashes.length > scanLimit) {
        hashes = hashes.slice(0, scanLimit);
        truncated = true;
      }
      return { hashes, truncated };
    };

    // A warning raised here always suppresses the caller's "已完成" message:
    // a complete scan with no missing lock is the only success evidence.
    const raiseWarning = (message: string): true => {
      // INVARIANT: a non-modal notification's promise settles only when the user
      // dismisses it, so it must never be awaited while the mutation lock is
      // held. The Undo action therefore runs from the notification's own
      // callback, under a fresh lock; this method only reports the warning.
      let undoing = false;
      if (undoRecord) {
        void vscode.window.showWarningMessage(message, "Undo").then((choice) => {
          if (choice !== "Undo") return;
          void this.withMutationLock("undo", "撤销改写", "notify", async () => {
            undoing = true;
            await this.undoLatest(cwd, undoRecord.id);
          }).then(
            () => {
              // `withMutationLock` returns undefined when the lock is busy, in
              // which case `work` never ran. Record it instead of silently
              // dropping the user's Undo.
              if (!undoing) {
                this.log("mutation", "Undo 未执行：操作锁仍被占用（撤销改写）。");
                // The notification is already dismissed by the click, so the log
                // line alone would leave the user believing history was rolled
                // back. `toast` is fire-and-forget and never blocks the lock.
                toast("warn", "撤销未执行：另一个操作正在进行。请稍后从视图标题 Undo 或运行 gitRebaseVisual.undo 重试。");
              }
            },
            (error) => {
              // Never let a failed undo become an unhandled rejection.
              this.log("mutation", `Undo 失败：${String((error as any)?.message ?? error)}`);
            }
          );
        });
      } else {
        void vscode.window.showWarningMessage(message);
      }
      return true;
    };

    const [before, after] = await Promise.all([readRange(beforeRevision), readRange(afterRevision)]);
    if (!before || !after) {
      const rangeLabel = exactBase ? `${beforeRevision} / ${afterRevision}` : beforeRevision;
      this.log("lock", `改写后无法枚举 commit，锁定 patch 审计未完成：${rangeLabel}`);
      return raiseWarning(
        `${operation}：改写已完成，但锁定 patch 审计未完成（无法枚举 commit）。`
          + `无法确认是否丢失锁定 patch；${undoRecord ? "请确认结果，或使用 Undo 恢复改写前历史" : "此操作没有自动 Undo 检查点，请确认结果"}。`
      );
    }

    const incompleteReasons: string[] = [];
    if (before.truncated || after.truncated) {
      let boundary: string;
      if (baseIsRoot) {
        boundary = "rebase 起点是仓库根 commit";
      } else if (base?.root) {
        boundary = "rebase 起点为 --root";
      } else if (base) {
        boundary = `改写段超过每侧扫描上限 ${scanLimit} 个 commit`;
      } else {
        boundary = "rebase 起点未知";
      }
      incompleteReasons.push(boundary);
      this.log(
        "lock",
        `锁定 patch 审计被截断：${boundary}（每侧扫描上限 ${scanLimit}；`
          + `before=${before.hashes.length}${before.truncated ? "+" : ""}，`
          + `after=${after.hashes.length}${after.truncated ? "+" : ""}）。`
          + "未扫描的历史不能作为“没有丢失锁定 patch”的依据。"
      );
    }

    // Compute patch-ids for a whole side in one Git pass. At the scan cap this
    // replaces hundreds of per-commit `diff-tree` + `patch-id` process pairs
    // with two processes, which is what makes a cap this size safe under the
    // mutation watchdog. A Git failure is indeterminate, never "nothing lost".
    let patchLookupFailed = false;
    const lookupPatchIds = async (hashes: string[]): Promise<Map<string, string | undefined> | undefined> => {
      if (hashes.length === 0) {
        return new Map();
      }
      try {
        return await this.locks.computePatchIds(cwd, hashes);
      } catch (error) {
        patchLookupFailed = true;
        const detail = String((error as any)?.message ?? error);
        incompleteReasons.push("无法计算 patch-id");
        this.log("lock", `锁定 patch 审计未完成：无法计算 patch-id（${detail}）。`);
        return undefined;
      }
    };

    const expectedPatchIds = new Set<string>();
    if (lockedPatchIds.size > 0) {
      const beforePatchIds = await lookupPatchIds(before.hashes);
      if (beforePatchIds) {
        for (const hash of before.hashes) {
          const patchId = beforePatchIds.get(hash);
          if (patchId && lockedPatchIds.has(patchId)) {
            expectedPatchIds.add(patchId);
          }
        }
      }
    }
    const presentPatchIds = new Set<string>();
    // Nothing to look for when no lock in the rewritten segment had a patch-id
    // (for example only out-of-range hash locks). Skipping this pass also keeps
    // the audit from computing patch-ids for a segment it cannot warn about.
    if (expectedPatchIds.size > 0 && !patchLookupFailed) {
      const afterPatchIds = await lookupPatchIds(after.hashes);
      if (afterPatchIds) {
        for (const hash of after.hashes) {
          const patchId = afterPatchIds.get(hash);
          if (patchId && expectedPatchIds.has(patchId)) {
            presentPatchIds.add(patchId);
          }
        }
      }
    }
    const missingPatchIds = expectedPatchIds.size > 0 && !patchLookupFailed
      ? this.locks.missingPatchIds(root, presentPatchIds, expectedPatchIds)
      : [];

    // Locks outside the rewritten segment keep their original hash: the rebase
    // never replayed them. When the scanned range is complete, "outside the
    // segment" is exhaustive, so object existence is enough to prove this
    // rewrite did not drop them. One batched `cat-file --batch-check` covers any
    // number of locks; per-hash ancestry probes cost up to two Git processes
    // each and approached the 90-second mutation watchdog around 100 locks.
    // A missing object is inconclusive (it may have been pruned independently),
    // so it yields an incomplete audit, never a confirmed loss and never success.
    if (incompleteReasons.length === 0) {
      const inRange = new Set(before.hashes);
      const outOfRange = [...lockedHashes].filter((hash) => !inRange.has(hash));
      if (outOfRange.length > 0) {
        try {
          const presence = await this.locks.checkCommitObjects(cwd, outOfRange);
          const unreadable = outOfRange.filter((hash) => presence.get(hash) !== "commit");
          if (unreadable.length > 0) {
            const reason = `${unreadable.length} 个范围外锁定 commit 无法读取`;
            incompleteReasons.push(reason);
            this.log(
              "lock",
              `锁定 patch 审计未完成：${reason}（${unreadable
                .slice(0, 5)
                .map((hash) => hash.slice(0, 10))
                .join("、")}${unreadable.length > 5 ? "…" : ""}）。`
            );
          }
        } catch (error) {
          incompleteReasons.push("无法检查范围外锁定 commit");
          this.log(
            "lock",
            `锁定 patch 审计未完成：无法检查范围外锁定 commit（${String(
              (error as any)?.message ?? error
            )}）。`
          );
        }
      }
    }

    if (missingPatchIds.length === 0) {
      if (incompleteReasons.length > 0) {
        // The scans completed without finding a loss, but they did not cover
        // all history. Only two complete scans may lead to "已完成".
        return raiseWarning(
          `${operation}：改写已完成，但锁定 patch 审计未完成（${incompleteReasons.join("；")}）。`
            + `无法确认没有锁定 patch 丢失；${undoRecord ? "请确认结果，或使用 Undo 恢复改写前历史" : "此操作没有自动 Undo 检查点，请确认结果"}。`
        );
      }
      return false;
    }
    const labels = missingPatchIds.map((patchId) => `patch ${patchId.slice(0, 10)}`);
    const short = labels.join("、");
    const count = labels.length;
    const noun = "个锁定 patch";
    this.log("lock", `改写后未找到 ${count} ${noun}：${short}`);
    // A truncated scan cannot distinguish "the patch was lost" from "the patch
    // is in the part we did not read". Even with hits in the scanned window the
    // honest verdict is indeterminate, never a confirmed loss and never success.
    if (incompleteReasons.length > 0) {
      return raiseWarning(
        `${operation}：改写已完成，但锁定 patch 审计未完成（${incompleteReasons.join("；")}）。`
          + `已扫描部分未找到 ${count} ${noun}（${short}），但剩余历史未扫描，无法确认是否丢失。`
          + `${undoRecord ? "请确认结果，或使用 Undo 恢复改写前历史" : "此操作没有自动 Undo 检查点，请确认结果"}。`
      );
    }
    // Name the operation in both shapes: the user must be able to tell whether
    // the rewrite that lost a locked patch was a drop, a reorder, an append or
    // an edit. The rest of each message is unchanged.
    const message = undoRecord
      ? `${operation}：改写后未找到 ${count} ${noun}（${short}）。原锁定记录已保留，避免该改动被静默解锁。请确认结果，或使用 Undo 恢复改写前历史。`
      : `${operation}：改写后未找到 ${count} ${noun}（${short}）。原锁定记录已保留，避免该改动被静默解锁；此操作没有自动 Undo 检查点，请确认结果。`;
    return raiseWarning(message);
  }

  /**
   * Records a completed rewrite without offering an unsafe ORIG_HEAD reset.
   * Returns true when the missing-lock warning was raised (the caller must not
   * add a second success message), false otherwise. Neither notification is
   * awaited; see the invariant at each call site.
   */
  private async reportRewrite(
    cwd: string,
    operation: string,
    oldTip: string | undefined,
    affectedCount: number,
    undoRecord?: UndoRecord,
    base?: RebaseBase
  ): Promise<boolean> {
    const newTip = await this.headTip(cwd);
    if (!newTip) {
      if (undoRecord) await this.undo.mark(undoRecord, "aborted");
      throw new Error("改写完成后无法读取 HEAD；Undo 记录未启用，以免错误回退。 ");
    }
    if (undoRecord) await this.undo.complete(undoRecord, newTip);
    const details = `${operation}; 范围 ${affectedCount} 个 commit; old tip ${oldTip ?? "unknown"}; new tip ${newTip}`;
    this.log("rebase", `完成 ${details}`);
    const warned = await this.warnMissingLockedPatches(cwd, operation, this.root!, oldTip, undoRecord, base);
    if (warned) {
      // The data-integrity warning already reports the outcome; a second
      // "已完成" notification for the same event would only be noise.
      return true;
    }
    // A rewrite can finish while the extracted content is still only in a
    // stash (an unreadable list, a failed apply, or an adoption that has not
    // completed). The history event is real, but calling the whole operation
    // "已完成" here would contradict the recovery banner and the user's empty
    // worktree. Report the rewrite and the unresolved content in one warning.
    const pendingExtract = this.root ? this.getPendingExtract(this.root) : undefined;
    if (pendingExtract) {
      const saved = pendingExtract.changeStash
        ? `sha ${pendingExtract.changeStash.slice(0, 7)}`
        : "尚未认领的 stash 条目（stash 列表不可读或 sha 尚未写入）";
      this.log(
        "recovery",
        `改写已结束但代码回退内容仍待恢复：${saved} label=${pendingExtract.label ?? "(none)"}`
      );
      void vscode.window.showWarningMessage(
        `${operation} 已经改写历史，但回退内容尚未恢复：仍保存在 ${saved}。`
          + `请按视图横幅中的恢复步骤处理后，再确认工作区内容；插件不会删除该条目。`
      );
      return true;
    }
    // INVARIANT: a non-modal notification's promise settles only when the user
    // dismisses it, so it must never be awaited while the mutation lock is held.
    // A user who ignores the notification would otherwise wedge every later
    // action as busy. Success is therefore a pure notification: no action items,
    // no await. Undo remains available from the view-title button and the
    // `gitRebaseVisual.undo` command.
    void vscode.window.showInformationMessage(
      `${operation} 已完成：${oldTip?.slice(0, 10) ?? "unknown"} → ${newTip?.slice(0, 10) ?? "unknown"}（${affectedCount} 个 commit）。`
    );
    return false;
  }

  private async runRebase(
    cwd: string,
    plan: {
      items: RebaseItem[];
      newMessage?: string;
      onto?: RebaseBase;
      operation?: string;
      affectedCount?: number;
    }
  ): Promise<{ ok: boolean; stopped: boolean } | undefined> {
    const root = this.root!;
    // Reject direct actions on a locked commit before preparing a clean tree:
    // otherwise a blocked drop could auto-stash user changes even though no Git
    // operation is allowed to run. A preceding edit/reword or an unlocked commit
    // moving across a lock may legitimately replay the locked patch under a new
    // hash. `runRebase` receives only the final todo, so it cannot tell that
    // permitted case from a source drag; source-lock validation remains in
    // handleReorder. Completed rewrites are audited by patch-id in reportRewrite.
    const originalItems = this.itemsWith();
    const originalHashes = new Set(originalItems.map((item) => item.hash));
    for (const proposed of plan.items) {
      if (!originalHashes.has(proposed.hash)) {
        throw new Error("变基计划包含未知 commit；未执行 Git 写入。");
      }
      if (proposed.action === "pick") {
        continue;
      }
      const pid = await this.locks.computePatchId(cwd, proposed.hash);
      if (this.locks.isLocked(root, proposed.hash, pid)) {
        toast("warn", "已锁定的 commit 不能删除或变更 rebase 操作；请先解除锁定。");
        return undefined;
      }
    }
    if (plan.items.length !== originalItems.length) {
      const proposedHashes = new Set(plan.items.map((item) => item.hash));
      for (const original of originalItems) {
        if (proposedHashes.has(original.hash)) {
          continue;
        }
        const pid = await this.locks.computePatchId(cwd, original.hash);
        if (this.locks.isLocked(root, original.hash, pid)) {
          toast("warn", "已锁定的 commit 不能从 rebase 计划中删除；请先解除锁定。");
          return undefined;
        }
      }
    }

    const prep = await this.prepareCleanTree(cwd, root);
    if (!prep.proceed) {
      return undefined;
    }

    const oldTip = await this.headTip(cwd);
    if (!oldTip) throw new Error("无法读取 rewrite 前的 HEAD，已取消操作。");
    const [branch, upstream] = await Promise.all([
      currentBranch(cwd),
      runGit(["rev-parse", "--verify", "--quiet", "@{upstream}"], { cwd }),
    ]);
    const rewritesPushed = upstream.code === 0 && (await isAncestor(cwd, oldTip, "@{upstream}"));
    if (rewritesPushed) {
      const confirmation = await vscode.window.showWarningMessage(
        "当前 HEAD 已推送到 upstream。此操作会改写共享历史；后续必须由你确认并使用 force-with-lease，插件不会自动推送。继续？",
        { modal: true },
        "仍要改写"
      );
      if (confirmation !== "仍要改写") {
        return undefined;
      }
    }
    const undoRecord = await this.undo.start(cwd, {
      operation: plan.operation ?? "变基",
      beforeTip: oldTip,
      branch,
      repository: root,
      affectedHashes: plan.items.map((item) => item.hash),
      affectedSteps: plan.affectedCount ?? plan.items.length,
    });
    const onto = plan.onto ?? (await this.computeBase(cwd));
    const { operation, affectedCount, ...rebasePlan } = plan;
    void operation;
    void affectedCount;
    const outcome = await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.SourceControl,
        title: `${plan.operation ?? "变基"}中…`,
        cancellable: false,
      },
      () => executeRebase(cwd, { ...rebasePlan, onto })
    );

    if (!outcome.ok && !outcome.stopped) {
      this.log("rebase", `失败 ${outcome.message}`);
      toast("error", `变基失败：${outcome.message}`);
      // Rebase did not apply; restore the stash immediately (silent if none).
      if (prep.stashed) {
        await this.recoverPendingStash(cwd, root);
      }
      await this.undo.mark(undoRecord, "aborted");
    } else if (outcome.stopped) {
      this.setPendingRewrite({
        repository: root,
        operation: plan.operation ?? "变基",
        oldTip,
        affectedCount: plan.affectedCount ?? plan.items.length,
        base: onto,
        undoRecord,
      });
      // Keep the pending stash; it is applied on Continue/Abort, never popped,
      // so the recovery copy outlives the restore. Only mention the stash when
      // we actually created one.
      const conflicts = await conflictedFiles(cwd);
      const conflictHint = conflicts.length
        ? `冲突文件：${conflicts.join("、")}。`
        : "";
      this.log("rebase", outcome.message || "变基已暂停");
      toast(
        "warn",
        (prep.stashed
          ? "变基已暂停（冲突或 edit 停靠）。你的改动已自动 stash，将在 Continue/Abort 后自动恢复。"
          : "变基已暂停（冲突或 edit 停靠）。请解决后在面板 Continue 或 Abort。") + conflictHint
      );
      for (const file of conflicts) {
        void vscode.workspace.openTextDocument(vscode.Uri.file(path.join(cwd, file))).then(
          (document) => vscode.window.showTextDocument(document),
          () => undefined
        );
      }
    } else {
      if (prep.stashed) {
        // Completed cleanly — restore now.
        await this.recoverPendingStash(cwd, root);
      }
      const newTip = await this.headTip(cwd);
      if (oldTip !== newTip) {
        await this.reportRewrite(
          cwd,
          plan.operation ?? "变基",
          oldTip,
          plan.affectedCount ?? plan.items.length,
          undoRecord,
          onto
        );
        // A rewrite changed history regardless of whether a warning replaced
        // the success notification, so always refresh. The old "user chose
        // Undo" return value no longer exists as a refresh signal.
        await this.refresh();
      } else {
        await this.undo.mark(undoRecord, "aborted");
        this.log("rebase", `${plan.operation ?? "变基"} 未改变 HEAD；未报告历史改写。`);
      }
    }
    return { ok: outcome.ok, stopped: outcome.stopped };
  }

  /**
   * Adds the current index to a selected commit. Git's equivalent is stopping
   * an interactive rebase at that commit, amending it, then replaying the later
   * commits. The original staged snapshot and any unrelated worktree changes
   * are restored safely around the rebase.
   */
  private async appendStagedToCommit(cwd: string, hash: string): Promise<void> {
    const status = await workingStatus(cwd);
    if (!status.hasStaged) {
      toast("warn", "暂存区没有可添加的文件。");
      return;
    }

    const commit = this.commits.find((c) => c.hash === hash);
    if (!commit) {
      throw new Error("找不到目标 commit，请刷新后重试。");
    }

    const patch = await this.locks.computePatchId(cwd, hash);
    if (this.locks.isLocked(this.root!, hash, patch)) {
      toast("warn", "目标 commit 已锁定。请先解除锁定，再追加暂存区文件。");
      return;
    }
    // Rejection guard: never amend a commit that is already on the local
    // upstream. Doing so would silently rewrite already-shared history, and the
    // later --force-with-lease push would abort (remote moved on) or clobber.
    // Fixed revision syntax, never user input; `@{upstream}` cannot be an option.
    const upstream = await runGit(
      ["rev-parse", "--verify", "--quiet", "@{upstream}"],
      { cwd }
    );
    const alreadyPushed =
      upstream.code === 0 && (await isAncestor(cwd, hash, "@{upstream}"));
    const pushedWarning = alreadyPushed
      ? "该 commit 已推送到 upstream，完成后需要使用 --force-with-lease 更新远端。"
      : "";
    const confirm = await vscode.window.showWarningMessage(
      `将暂存区文件追加到 ${commit.shortHash} “${commit.subject}”？这会改写该 commit 及其后的历史。${pushedWarning}`,
      { modal: true },
      ...(alreadyPushed ? ["取消", "我已推送同内容，仍要改写"] : ["追加"])
    );
    if (!alreadyPushed && confirm !== "追加") {
      return;
    }
    // Never force an append onto a commit that is already on upstream: the only
    // acceptable confirmation is the explicit "still rewrite" acknowledgment.
    if (alreadyPushed && confirm !== "我已推送同内容，仍要改写") {
      return;
    }

    // A rebase cannot start with a dirty tree. Saving the complete snapshot
    // first lets us restore the original index only after Git reaches the edit
    // stop. This avoids accidentally including later commit changes in amend.
    const changeStash = await stashPush(cwd);
    if (!changeStash) {
      toast("warn", "暂存区没有可添加的文件。");
      return;
    }

    let restoredForAmend = false;
    let undoRecord: UndoRecord | undefined;
    try {
      const oldTip = await this.headTip(cwd);
      if (!oldTip) throw new Error("无法读取 rewrite 前的 HEAD，已取消追加操作。");
      const branch = await currentBranch(cwd);
      undoRecord = await this.undo.start(cwd, {
        operation: "追加暂存区",
        beforeTip: oldTip,
        branch,
        repository: this.root!,
        affectedHashes: this.itemsWith().map((item) => item.hash),
        affectedSteps: this.commits.length,
      });
      const onto = await this.computeBase(cwd);
      const outcome = await executeRebase(cwd, {
        items: this.itemsWith((h) => (h === hash ? "edit" : undefined)),
        onto,
      });
      if (!outcome.stopped) {
        throw new Error(outcome.message || "未能在目标 commit 停靠，已取消追加操作。");
      }

      const stoppedAt = await rebaseStoppedSha(cwd);
      if (stoppedAt !== hash) {
        throw new Error("目标 commit 未停靠，已取消追加操作。");
      }

      // Only the index (and untracked) halves are written before the amend. The
      // worktree half is written afterwards on purpose: a worktree-half path
      // that a later commit introduced does not exist in the edited target, so
      // restoring it now leaves it on disk as an untracked file. If the amend
      // then fails (a rejecting `pre-commit` hook, for example) `git rebase
      // --abort` refuses to run at all — "untracked working tree files would be
      // overwritten by reset" — so the Abort the user is told to run cannot
      // succeed. Keeping the second half until after the amend leaves the tree
      // exactly as the rebase found it.
      const restore = await stashRestoreForAmend(cwd, changeStash);
      if (restore.gone || !restore.ok) {
        throw new Error(
          restore.gone
            ? "暂存的改动已不存在，无法追加到目标 commit。"
            : `恢复暂存区失败：${restore.message}`
        );
      }

      await git(["commit", "--amend", "--no-edit"], { cwd });
      restoredForAmend = true;

      // The amend landed, so the snapshot's worktree half is safe to write now:
      // a rebase is still in progress and can no longer be confused with an
      // untracked file the transaction itself created. Writing it here also
      // means the later `--abort` path never has to delete a file first.
      const worktreeRestore = await stashRestoreWorktreeAfterAmend(cwd, changeStash);
      if (worktreeRestore.gone || !worktreeRestore.ok) {
        throw new Error(
          worktreeRestore.gone
            ? "追加已写入目标 commit，但原始工作区改动已不在 stash 中。"
            : `恢复工作区改动失败：${worktreeRestore.message}`
        );
      }

      this.setPendingRewrite({
        repository: this.root!,
        operation: "追加暂存区",
        oldTip,
        affectedCount: this.commits.length,
        base: onto,
        undoRecord,
      });

      // The amend consumed the index. If the user also had worktree-only
      // changes, move only those aside before Git replays following commits.
      const unstagedStash = status.hasUnstaged
        ? await stashPushKeepIndex(cwd)
        : undefined;
      await this.setPendingAppend(this.root!, {
        changeStash,
        unstagedStash,
        targetHash: hash,
        amended: true,
      });
      const continued = await continueRebase(cwd);
      if (!continued.ok) {
        throw new Error(continued.message || "继续变基失败。");
      }
      const appendRestored = await this.restorePendingAppend(cwd, this.root!);
      if (!appendRestored) {
        throw new Error("恢复追加前的工作区改动失败；请检查提示后手动恢复 stash。");
      }
      const pending = this.takePendingRewrite(this.root!);
      if (pending) {
        const warned = await this.reportRewrite(
          cwd,
          pending.operation,
          pending.oldTip,
          pending.affectedCount,
          pending.undoRecord,
          pending.base
        );
        if (warned) {
          // The missing-lock warning already reports this rewrite.
          return;
        }
      }
      toast("info", `已将暂存区文件追加到 ${commit.shortHash}。`);
    } catch (e) {
      const inProgress = await isRebaseInProgress(cwd);
      if (inProgress) {
        // Preserve the paused rebase so the user can recover with Abort. Before
        // the amend, no pending transaction exists yet, so an Abort would
        // otherwise leave the original snapshot stranded in stash.
        //
        // Continue is deliberately NOT offered: once the append failed at the
        // restore step the staged snapshot is not in the index, so continuing
        // would replay the following commits without ever performing the
        // append. The Continue command refuses this state too (see the
        // `amended: false` guard there); telling the user to Continue here
        // would send them into a dead end.
        if (!restoredForAmend) {
          await this.setPendingAppend(this.root!, {
            changeStash,
            targetHash: hash,
            amended: false,
          });
          toast(
            "warn",
            "追加已暂停：暂存区内容尚未写入目标 commit，因此不能 Continue。请选择 Abort 以自动恢复原始改动（原始改动仍保存在 stash 中）。"
          );
        }
      } else if (!restoredForAmend) {
        await this.restoreAppendSnapshot(cwd, changeStash);
        this.clearPendingRewrite(this.root);
      }
      if (undoRecord) await this.undo.mark(undoRecord, "aborted");
      throw e;
    } finally {
      if (!(await isRebaseInProgress(cwd))) {
        await this.refresh();
      }
    }
  }

  /**
   * Takes one commit out of history while keeping its content in the worktree
   * (unstaged, with untracked files restored untracked) or in the index
   * (staged). Later commits are replayed, so their hashes change; the branch is
   * never reset to the target and no later commit is discarded.
   *
   * Git has no single command for this. The sequence is:
   *
   *   1. interactive rebase with the target marked `edit`, stopping there;
   *   2. `git reset --soft HEAD^` (index mode) or `--mixed HEAD^` (worktree
   *      mode) so the index/worktree hold exactly the target's own change,
   *      relative to its replayed predecessor;
   *   3. stash that change (including untracked files) and persist its sha;
   *   4. `git rebase --skip`, which drops the target and replays its
   *      descendants; Git may pause on a replay conflict;
   *   5. after the rebase ends, apply the saved snapshot. `stash apply --index`
   *      reproduces the staged/unstaged split encoded in the snapshot and keeps
   *      the recovery entry until the content is verified.
   *
   * `HEAD^` (the replayed predecessor) is deliberately not the rebase base: the
   * base would also pull in changes from every replayed commit between the base
   * and the target. A root target has no `HEAD^`; its correct base is the empty
   * internal commit Git records in `rebase-merge/onto`. Removing the sole root
   * commit therefore leaves an empty root commit, exactly as `git rebase -i
   * --root` with that commit dropped does. Empty targets capture no snapshot
   * and are simply removed.
   */
  private async revertCommitTo(
    cwd: string,
    hash: string,
    mode: "worktree" | "index"
  ): Promise<void> {
    const root = this.root!;
    const commit = this.commits.find((item) => item.hash === hash);
    if (!commit) {
      throw new Error("找不到目标 commit，请刷新后重试。");
    }
    const action = mode === "index" ? "代码回退至暂存区" : "代码回退至工作区";
    const where = mode === "index" ? "暂存区" : "工作区";

    const patch = await this.locks.computePatchId(cwd, hash);
    if (this.locks.isLocked(root, hash, patch)) {
      toast("warn", "目标 commit 已锁定。请先解除锁定，再执行代码回退。");
      return;
    }
    // The interactive todo cannot represent a merge commit as a `pick`: Git
    // omits merges from the todo, so the stop at the target would never happen.
    // Refuse explicitly instead of failing halfway through a rewrite.
    const parentProbe = await runGit(
      withPositionals(["rev-list", "--parents", "-n", "1"], [hash]),
      { cwd }
    );
    if (parentProbe.code === 0 && parentProbe.stdout.trim().split(/\s+/).length > 2) {
      toast("warn", "目标 commit 是 merge commit；当前不支持代码回退，请先线性化这段历史。");
      return;
    }

    // Rewriting a commit that is already on upstream has the same hazard as a
    // drop or append: the later push must be a deliberate force-with-lease.
    const oldTip = await this.headTip(cwd);
    if (!oldTip) {
      throw new Error("无法读取当前 HEAD，已取消代码回退。");
    }
    const upstream = await runGit(
      ["rev-parse", "--verify", "--quiet", "@{upstream}"],
      { cwd }
    );
    const [targetPushed, tipPushed] = upstream.code === 0
      ? await Promise.all([
          isAncestor(cwd, hash, "@{upstream}"),
          isAncestor(cwd, oldTip, "@{upstream}"),
        ])
      : [false, false];
    const alreadyPushed = targetPushed || tipPushed;
    const pushedWarning = alreadyPushed
      ? "该历史已推送到 upstream；完成后需要使用 --force-with-lease 更新远端。"
      : "";
    const snapshotRevision = this.canonicalRevision;
    // Start the rebase at the target, not at the oldest rendered commit. The
    // target's ancestors must stay byte-identical; replaying them would rewrite
    // hashes that the user never asked to touch.
    const planned = this.itemsWith((h) => (h === hash ? "edit" : undefined));
    const targetIndex = planned.findIndex((item) => item.hash === hash);
    if (targetIndex < 0) {
      throw new Error("目标 commit 不在当前列表中，已取消代码回退。");
    }
    const items = planned.slice(targetIndex);
    const descendants = items.length - 1;
    // A descendant merge cannot be represented as a `pick` either: Git rejects
    // `pick <merge>` and leaves a paused rebase the user must Abort. Refuse
    // before the autostash / confirmation instead of discovering this after the
    // rewrite has started.
    if (descendants > 0) {
      const range = await runGit(
        ["rev-list", "--parents", `${hash}..${items[items.length - 1].hash}`],
        { cwd }
      );
      if (range.code !== 0) {
        throw new Error("无法检查后续 commit 是否包含 merge commit，已取消代码回退。");
      }
      const descendantMerge = range.stdout
        .split(/\r?\n/)
        .map((line) => line.trim().split(/\s+/))
        .find((parts) => parts.length > 2);
      if (descendantMerge) {
        toast(
          "warn",
          `目标之后的 commit 范围内包含 merge commit（${descendantMerge[0].slice(0, 7)}）；当前不支持代码回退，请先线性化这段历史。`
        );
        return;
      }
    }
    const confirm = await vscode.window.showWarningMessage(
      `将 ${commit.shortHash} “${commit.subject}” 从历史中移出，内容回退到${where}？`
        + (descendants > 0
          ? "该 commit 之后的 commit 会被重放，hash 会变化；不会丢弃它们。"
          : "该 commit 是当前 tip，没有后续 commit 需要重放。")
        + pushedWarning,
      { modal: true },
      ...(alreadyPushed ? ["取消", "我已推送同内容，仍要改写"] : ["回退"])
    );
    if (!alreadyPushed && confirm !== "回退") {
      return;
    }
    if (alreadyPushed && confirm !== "我已推送同内容，仍要改写") {
      return;
    }
    if (this.canonicalRevision !== snapshotRevision || !this.isCurrentCommitHash(hash)) {
      toast("warn", "commit 列表已变化；未执行代码回退，请刷新后重试。");
      return;
    }

    // Resolve everything read-only before the autostash: a failure here must not
    // leave the user's captured changes waiting for a background recovery pass.
    const onto = await resolveBase(cwd, hash);
    const branch = await currentBranch(cwd);
    const prep = await this.prepareCleanTree(cwd, root);
    if (!prep.proceed) {
      return;
    }
    const beforeTip = await this.headTip(cwd);
    if (!beforeTip) {
      // The autostash above belongs to this attempt; restore it now instead of
      // waiting for the 1.5 s poll to notice the pending record.
      await this.recoverPendingStash(cwd, root);
      throw new Error("无法读取 rewrite 前的 HEAD，已取消代码回退。");
    }
    if (this.canonicalRevision !== snapshotRevision || !this.isCurrentCommitHash(hash)) {
      // The autostash above belongs to this attempt; restore it now instead of
      // waiting for the 1.5 s poll to notice the pending record.
      await this.recoverPendingStash(cwd, root);
      toast("warn", "commit 列表已变化；未执行代码回退，请刷新后重试。");
      return;
    }
    const undoRecord = await this.undo.start(cwd, {
      operation: action,
      beforeTip,
      branch,
      repository: root,
      affectedHashes: items.map((item) => item.hash),
      affectedSteps: items.length,
    });

    let changeStash: string | undefined;
    let extractState: "restored" | "present" | "unknown" | "pending" = "restored";
    let extractName: string | undefined;
    try {
      const outcome = await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.SourceControl,
          title: `${action}中…`,
          cancellable: false,
        },
        () => executeRebase(cwd, { items, onto })
      );
      if (!outcome.ok && !outcome.stopped) {
        throw new Error(outcome.message || "变基失败，未执行代码回退。");
      }
      if (!outcome.stopped) {
        throw new Error("未能在目标 commit 停靠，已取消代码回退。");
      }
      // From here the rebase is paused at the target. Persist the rewrite
      // context so Abort can retire the Undo record and the pending extract
      // record can be recovered after a reload.
      this.setPendingRewrite({
        repository: root,
        operation: action,
        oldTip: beforeTip,
        affectedCount: items.length,
        base: onto,
        undoRecord,
      });
      const stoppedAt = await rebaseStoppedSha(cwd);
      if (stoppedAt !== hash) {
        throw new Error("目标 commit 未停靠，已取消代码回退；请 Abort 恢复原历史。");
      }
      const head = await this.headTip(cwd);
      if (head !== hash) {
        throw new Error("edit 停靠点的 HEAD 不是目标 commit，已取消代码回退；请 Abort。");
      }

      const parent = await runGit(["rev-parse", "--verify", "--quiet", "HEAD^"], { cwd });
      const fromParent = parent.code === 0 && parent.stdout.trim()
        ? parent.stdout.trim()
        : undefined;
      const resetTarget = fromParent ?? (await rebaseOntoHash(cwd));
      if (!resetTarget) {
        throw new Error("无法确定目标 commit 的前驱，已取消代码回退；请 Abort。");
      }
      // --soft keeps the target's tree in the index (staged); --mixed moves the
      // index back to the predecessor while leaving the target's tree on disk
      // (unstaged/untracked). Both leave HEAD at the predecessor.
      const reset = await runGit(
        ["reset", mode === "index" ? "--soft" : "--mixed", resetTarget],
        { cwd }
      );
      if (reset.code !== 0) {
        throw new Error(reset.stderr || reset.stdout || "无法把目标 commit 的内容移出 HEAD；请 Abort。");
      }

      // Persist an intent before creating the stash: `stash push` and the
      // workspace-state write cannot be atomic, and a crash in that gap must
      // not leave an unowned stash. The label is unique and is adopted by
      // `adoptPendingExtract` on the next startup.
      const extractLabel = `git-rebase-visual extract ${hash.slice(0, 12)} ${Date.now().toString(36)}`;
      await this.setPendingExtract(root, { changeStash: "", targetHash: hash, label: extractLabel });
      changeStash = await stashPush(cwd, extractLabel);
      if (!changeStash && (await isDirty(cwd))) {
        // The reset produced content, so a missing stash is a failure, not an
        // empty commit. Do not run --skip with that content still dirty.
        await this.clearPendingExtract(root);
        throw new Error("无法保存要回退的改动（stash 创建失败）；内容仍在工作区，请 Abort 恢复原历史。");
      }
      if (changeStash) {
        await this.setPendingExtract(root, { changeStash, targetHash: hash, label: extractLabel });
      } else {
        await this.clearPendingExtract(root);
      }

      const skip = await runGit(["rebase", "--skip"], { cwd });
      const paused = await isRebaseInProgress(cwd);
      if (paused) {
        // The target was skipped; replaying a later commit conflicted. Keep the
        // snapshot and the pending rewrite: Continue finishes the replay, Abort
        // restores the original history.
        const conflicts = await conflictedFiles(cwd);
        extractName = changeStash ? await this.stashNameBySha(cwd, changeStash) : undefined;
        const hint = conflicts.length ? `冲突文件：${conflicts.join("、")}。` : "";
        toast(
          "warn",
          `目标 commit ${commit.shortHash} 已从本次重放的提交列表中移除，但重放后续 commit 时发生冲突。`
            + (changeStash
              ? `回退内容保存在 ${extractName}（sha ${changeStash.slice(0, 7)}），会在变基结束后恢复。`
              : "")
            + `请解决冲突后 Continue，或 Abort 恢复原历史。${hint}`,
          6000
        );
        for (const file of conflicts) {
          void vscode.workspace.openTextDocument(vscode.Uri.file(path.join(cwd, file))).then(
            (document) => vscode.window.showTextDocument(document),
            () => undefined
          );
        }
        return;
      }
      if (skip.code !== 0) {
        throw new Error(skip.stderr || skip.stdout || "git rebase --skip 失败。");
      }

      // Restore the user's own pre-existing changes first, then the extracted
      // content on top. `stash apply --index` reproduces each snapshot's
      // staged/unstaged split, so unrelated changes in either combine. If the
      // user's restore is still pending, leave the extract entry for the next
      // recovery pass instead of stacking two restores into one index.
      await this.recoverPendingStash(cwd, root);
      if (!this.getPendingStash(root)) {
        extractState = await this.recoverPendingExtract(cwd, root);
      } else {
        extractState = "pending";
      }
      if (changeStash) {
        extractName = await this.stashNameBySha(cwd, changeStash);
      }

      const pending = this.takePendingRewrite(root);
      if (pending) {
        const warned = await this.reportRewrite(
          cwd,
          pending.operation,
          pending.oldTip,
          pending.affectedCount,
          pending.undoRecord,
          pending.base
        );
        if (warned) {
          return;
        }
      }
      const newTip = await this.headTip(cwd);
      const content = !changeStash
        ? "该 commit 没有文件改动，内容无需恢复"
        : extractState === "restored"
          ? `内容已回退到${where}`
          : extractState === "present"
            ? `内容已在${where}（快照已移除）`
            : extractState === "unknown"
              ? `回退快照已不在列表中，无法确认内容是否已回到${where}，请检查工作区`
              : `内容暂时保存在 ${extractName ?? `sha ${changeStash.slice(0, 7)}`}（尚未能自动恢复，插件会保留它并继续提示）`;
      const lineage = `原 commit ${commit.shortHash} 已不在分支历史中`
        + (descendants > 0
          ? `，${descendants} 个后续 commit 已重放且 hash 已变化${newTip ? `，当前 tip 为 ${newTip.slice(0, 10)}` : ""}`
          : "，没有后续 commit 需要重放");
      // A sole root cannot be removed without Git keeping an empty root commit
      // in its place. Say so instead of letting an empty entry appear silently.
      const rootPlaceholder = !fromParent && descendants === 0
        ? "；目标原本是唯一 root commit，移除后历史中会保留一个空的 root commit 作为占位"
        : "";
      toast("info", `已将 ${commit.shortHash} “${commit.subject}” 从历史中移出；${content}；${lineage}${rootPlaceholder}。`, 6000);
    } catch (e) {
      // Never leave an undo checkpoint pending on a path that did not complete.
      // If a rebase is still paused, Abort is the documented recovery; the
      // pending rewrite lets that Abort retire the checkpoint. If the rebase
      // ended and HEAD did not move, the transaction never rewrote history, so
      // the checkpoint is aborted and any captured snapshot is redundant.
      const inProgress = await isRebaseInProgress(cwd);
      if (!inProgress) {
        const newTip = await this.headTip(cwd);
        if (newTip === beforeTip) {
          if (undoRecord) await this.undo.mark(undoRecord, "aborted");
          this.clearPendingRewrite(root);
        } else if (this.pendingRewriteFor(root)) {
          const pending = this.takePendingRewrite(root)!;
          try {
            await this.reportRewrite(
              cwd,
              pending.operation,
              pending.oldTip,
              pending.affectedCount,
              pending.undoRecord,
              pending.base
            );
          } catch {
            // The original failure is the error the caller must see; the report
            // already logs what it could. The snapshot remains recoverable.
          }
        }
        await this.recoverPendingStash(cwd, root);
        // Same ordering rule as every other call site: do not layer the extract
        // on an autostash/append restore that is still pending.
        if (!this.getPendingStash(root) && !this.getPendingAppend(root)) {
          await this.recoverPendingExtract(cwd, root);
        }
      }
      throw e;
    } finally {
      if (!(await isRebaseInProgress(cwd))) {
        await this.refresh();
      }
    }
  }

  private composeRevision(target: string): number {
    let revision = this.composeTargetRevisions.get(target);
    if (revision === undefined) {
      revision = this.nextComposeTargetRevision++;
      this.composeTargetRevisions.set(target, revision);
    }
    return revision;
  }

  /** Opens the compose dialog for a reword / AI / staged / working message. */
  private async openCompose(
    cwd: string,
    mode: string,
    hash: string | undefined,
    thenEdit: boolean,
    ai: boolean,
    editKind?: unknown
  ): Promise<void> {
    if (ai && !isLlmConfigured()) {
      toast("error",
        "请先在设置中配置 gitRebaseVisual.llm.baseUrl 与 apiKey。"
      );
      return;
    }
    if (!["commit", "staged", "working"].includes(mode)) {
      throw new Error("未知 Compose 模式，无法打开。 ");
    }
    const normalizedEditKind = editKind === "amend" || editKind === "new" ? editKind : undefined;
    let stoppedHash: string | undefined;
    if (await isRebaseInProgress(cwd)) {
      // There is no separate AI entry at an edit stop, but the Staged Changes
      // entry is still the documented route: stage first, then generate. That
      // session may only produce text; `apply` refuses every paused write below.
      const aiStaged = ai && mode === "staged" && !thenEdit && normalizedEditKind === undefined;
      if (ai && !aiStaged) {
        throw new Error("变基进行中：仅 Staged Changes 的 AI 入口可以生成 message。请先 Continue 或 Abort。 ");
      }
      const editStopAmend = mode === "commit" && thenEdit === true && typeof hash === "string" && normalizedEditKind === "amend";
      const editStopNew = mode === "staged" && normalizedEditKind === "new" && ai === false;
      if (!aiStaged && !editStopAmend && !editStopNew) {
        throw new Error("变基进行中：不能打开 Compose 或生成 message。请先 Continue 或 Abort。 ");
      }
      if (editStopAmend || editStopNew) {
        await this.ensureEditStop(cwd);
        stoppedHash = await rebaseStoppedSha(cwd);
      }
      // The stopped hash is authority; never let a stale webview select a
      // different commit and amend whichever stop happens to be active.
      if (editStopAmend && hash !== stoppedHash) {
        throw new Error("目标 edit commit 已变化；未打开 Compose，请刷新后重试。");
      }
      // `new` has no commit hash, but it still belongs to this exact stopped
      // target. Carry it into the target revision so a later edit stop cannot
      // inherit or apply its earlier new-commit draft.
      if (editStopNew && !stoppedHash) {
        throw new Error("无法确认当前 edit 停靠目标；未打开新建 commit Compose。");
      }
    }
    let body = "";
    let trailers = "";
    let subject: string | undefined;
    if (mode === "commit" && hash) {
      // A stopped edit commit is detached from the normal range projection. It
      // remains valid only after ensureEditStop verified this exact Git state.
      const commit = this.commits.find((item) => item.hash === hash);
      if (!commit && !(thenEdit && stoppedHash === hash)) {
        throw new Error("目标 commit 已变化；请刷新后重新打开 Compose。");
      }
      const original = await fullMessage(cwd, hash);
      const split = splitTrailers(original);
      body = split.body;
      trailers = split.trailers;
      subject = commit?.subject ?? body.split(/\r?\n/, 1)[0];
    }
    // A staged/working Compose remains the same target across harmless view
    // refreshes, but changing its underlying diff invalidates a recovered draft.
    // Do not use refreshGeneration: it changes for unrelated file/UI updates.
    const changesRevision = mode === "staged"
      ? await getStagedDiff(cwd)
      : mode === "working"
        ? await getWorkingDiff(cwd)
        : undefined;
    const statusRevision = mode === "staged" || mode === "working"
      ? await workingStatus(cwd)
      : undefined;
    const targetRevision = mode === "commit" && hash
      ? `${hash}:${body}\0${trailers}`
      : stoppedHash
        ? `edit-stop:${stoppedHash}:${normalizedEditKind ?? "draft"}`
        : `${mode}:${changesRevision ?? ""}:${statusRevision?.hasStaged ? "staged" : ""}:${statusRevision?.hasUnstaged ? "unstaged" : ""}`;
    this.compose.open({
      mode,
      hash,
      thenEdit,
      ai,
      original: body,
      trailers,
      subject,
      editKind: normalizedEditKind,
      revision: this.composeRevision(targetRevision),
      model: getLlmConfig().model,
    });
  }

  /** Generates a message (batch) for a commit / staged / working diff. */
  private async generate(
    cwd: string,
    mode: string,
    hash: string | undefined,
    extra: string,
    sessionId?: unknown,
    revision?: unknown
  ): Promise<void> {
    if (!isLlmConfigured()) {
      // The page has already switched into its "生成中…" state; without a
      // terminal event every later click stays disabled. Gate it like the other
      // terminal messages so a reopened panel is not reset by a stale error (or
      // shown a warning about a request it did not make).
      if (this.compose.acceptsActiveSession(sessionId, revision)) {
        toast("error", "请先配置 LLM。");
        this.compose.post({ type: "genError", message: "请先配置 LLM。" });
      }
      return;
    }
    if (!this.compose.acceptsActiveSession(sessionId, revision)) {
      // The asker's page is no longer on screen. Posting the error would inject
      // it into whichever session is active now, resetting that page's busy
      // state; the request is simply dropped.
      this.log("generate", "过期会话的生成请求已丢弃。");
      return;
    }
    if (!["commit", "staged", "working"].includes(mode) || (mode === "commit" && !hash)) {
      throw new Error("未知 Compose 目标，不能生成 message。 ");
    }
    // `hash` arrives in a webview message and `generate` is deliberately NOT in
    // `requiresCurrentCommitHash` (staged/working generation has no commit at
    // all), so the value must not reach `git show` as-is: `git show
    // --no-color --format= --output=<file>` writes that file — measured, exit 0,
    // file created. Accepting a session only proves the *panel* is the one we
    // opened, not that the hash in this message is the panel's target: a page can
    // echo the real `sessionId` and pair it with any hash. The authority is the
    // session the host created from a hash that `openCompose` validated, so the
    // target is read from there and the message's copy is used only to agree.
    let targetHash = hash;
    if (mode === "commit") {
      const target = this.compose.activeSession()?.hash;
      if (!target || target !== hash) {
        this.compose.post({ type: "genError", message: "生成目标与 Compose 会话不一致；未发送 AI 请求，请重新打开草稿。" });
        return;
      }
      targetHash = target;
    }
    if (await isRebaseInProgress(cwd)) {
      // The Staged Changes AI entry remains reachable at an edit stop (and at a
      // conflict pause, where its own entry is visible). It may generate text,
      // but apply is refused below; nothing here writes Git. Other AI sessions
      // (a commit reword) cannot have been opened during the pause at all.
      const active = this.compose.activeSession();
      const hasConflicts = (await conflictedFiles(cwd)).length > 0;
      if (!active || active.mode !== "staged" || active.ai !== true || mode !== "staged") {
        throw new Error("变基进行中：仅 Staged Changes 的 AI 入口可以生成 message。请先 Continue 或 Abort。 ");
      }
      if (hasConflicts) {
        throw new Error("变基存在冲突：改动尚不稳定，不能生成 commit message 草稿。请先解决冲突。 ");
      }
    }
    await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.SourceControl,
        title: "AI 生成 commit message 中…",
        cancellable: true,
      },
      async (_p, token) => {
        const ctrl = new AbortController();
        this.generationCancel = ctrl;
        token.onCancellationRequested(() => ctrl.abort());
        try {
          let text: string;
          const { timeout, ...extras } = getLlmExtras();
          const opts = { ...extras, extraInfo: extra };
          const onDelta = (chunk: string) => {
            if (this.compose.acceptsActiveSession(sessionId, revision)) this.compose.post({ type: "genDelta", text: chunk });
          };
          const requestOptions = { signal: ctrl.signal, timeout };
          if (mode === "commit" && targetHash) {
            // `targetHash`, never `hash`: see the session check above. This is
            // the value that reaches `git show` as a positional.
            text = await generateMessage(cwd, targetHash, getLlmConfig(), opts, onDelta, requestOptions);
          } else {
            const diff =
              mode === "staged"
                ? await getStagedDiff(cwd)
                : await getWorkingDiff(cwd);
            if (!diff.trim()) {
              // The diff can resolve after the user switched targets; only the
              // page that asked may be told to leave its busy state, and only
              // that user should see the warning.
              if (this.compose.acceptsActiveSession(sessionId, revision)) {
                toast("warn", "没有可用于生成的改动。");
                this.compose.post({ type: "genCancelled" });
              }
              return;
            }
            text = await generateFromDiff(diff, getLlmConfig(), opts, onDelta, requestOptions);
          }
          if (this.compose.acceptsActiveSession(sessionId, revision)) {
            // The page splits on the first line, so a model that ignores the
            // no-fence contract would put "```" into Subject. Normalize here;
            // the page also unwraps defensively.
            const normalized = normalizeCommitMessage(text || "");
            this.log("generate", generatedTextSummary(text || "", normalized));
            this.compose.post({ type: "genResult", text: normalized });
          }
        } catch (e: any) {
          // Gate terminal events like `genDelta`/`genResult`: a cancelled
          // request can reject after the user reopened the same target, and the
          // fresh page must not receive a stale cancel that clears its draft.
          if (!this.compose.acceptsActiveSession(sessionId, revision)) {
            return;
          }
          if (ctrl.signal.aborted) {
            // User cancelled — reset the panel's generate button.
            this.compose.post({ type: "genCancelled" });
            return;
          }
          this.compose.post({ type: "genError", message: String(e.message ?? e) });
        }
      }
    );
  }

  /** Applies a composed message: reword a commit, or commit staged/working. */
  private async apply(
    cwd: string,
    mode: string,
    hash: string | undefined,
    message: string,
    thenEdit: boolean,
    sessionId?: unknown,
    revision?: unknown
  ): Promise<void> {
    if (!message.trim()) {
      return;
    }
    if (await isRebaseInProgress(cwd)) {
      throw new Error("变基进行中：不能应用 Compose message。请先 Continue 或 Abort。 ");
    }
    if (mode === "commit" && hash) {
      // Preserve Change-Id / Signed-off-by trailers from the original message.
      const original = await fullMessage(cwd, hash);
      const finalMsg = applyTrailers(message, original);
      if (thenEdit) {
        const outcome = await this.runRebase(cwd, {
          items: this.itemsWith((h) => (h === hash ? "edit" : undefined)),
          operation: "编辑 message 后停靠",
          affectedCount: this.commits.length,
        });
        if (outcome?.stopped && (await isRebaseInProgress(cwd))) {
          const [stoppedAt, conflicts] = await Promise.all([
            rebaseStoppedSha(cwd),
            conflictedFiles(cwd),
          ]);
          if (stoppedAt !== hash || conflicts.length > 0) {
            throw new Error(
              "变基未能安全停靠在目标 commit；请先处理当前暂停状态。message 仍保留在对话框中。"
            );
          }
          await git(["commit", "--amend", "-F", "-"], { cwd, input: finalMsg });
        } else if (!outcome?.ok) {
          throw new Error("未能停靠在目标 commit，message 未应用。");
        }
      } else {
        const outcome = await this.runRebase(cwd, {
          items: this.itemsWith((h) => (h === hash ? "reword" : undefined)),
          newMessage: finalMsg,
          operation: "编辑 commit message",
          affectedCount: this.commits.length,
        });
        if (!outcome?.ok) {
          throw new Error(
            outcome?.stopped
              ? "变基已暂停，message 仍保留在对话框中。请先处理当前暂停状态。"
              : "编辑 commit message 未应用。"
          );
        }
      }
    } else if (mode === "staged") {
      if (!(await workingStatus(cwd)).hasStaged) {
        throw new Error("暂存区为空，message 未提交。 ");
      }
      await commitIndex(cwd, message.replace(/\s+$/, "") + "\n");
      toast("info", "已用生成的 message 提交暂存区改动。");
    } else if (mode === "working") {
      const status = await workingStatus(cwd);
      if (!status.hasStaged && !status.hasUnstaged) {
        throw new Error("工作区为空，message 未提交。 ");
      }
      await commitAll(cwd, message.replace(/\s+$/, "") + "\n");
      toast("info", "已暂存并提交工作区改动。");
    } else {
      throw new Error("未知 Compose 模式，message 未应用。 ");
    }
    await this.refresh();
    this.compose.clearDraft(sessionId, revision);
    this.compose.post({ type: "applySucceeded" });
  }

  /** Opens a structured working-tree entry through a controlled public-API diff. */
  private async openChangedFileDiff(cwd: string, pathValue: unknown): Promise<void> {
    if (typeof pathValue !== "string") throw new Error("缺少要比较的文件路径。 ");
    const change = (await getWorktreeChanges(cwd)).find((item) => item.path === pathValue);
    if (!change) throw new Error("文件状态已变化；请刷新后重试。 ");
    const result = await openWorktreeDiff(this.diffRequests, cwd, change);
    if (result.fallback) toast("warn", result.fallback);
  }

  /** Stages exactly the displayed working/untracked change after a fresh status read. */
  private async stageChangedFile(cwd: string, pathValue: unknown): Promise<void> {
    if (typeof pathValue !== "string") throw new Error("缺少要暂存的文件路径。 ");
    const change = (await getWorktreeChanges(cwd)).find((item) => item.path === pathValue);
    if (!change) throw new Error("文件状态已变化；请刷新后重试。 ");
    await stageWorktreeChange(cwd, change);
    toast("info", `已暂存 ${change.path}。`);
    await this.refresh();
  }

  /** Stages every working-tree side after a host-side fresh porcelain read. */
  private async stageAllChangedFiles(cwd: string): Promise<void> {
    const changes = await getWorktreeChanges(cwd);
    await stageAllWorktreeChanges(cwd, changes);
    toast("info", "已暂存全部工作区改动。 ");
    await this.refresh();
  }

  /** Discards all visible working sides only after a host-side modal confirmation. */
  private async discardAllChangedFiles(cwd: string): Promise<void> {
    const changes = await getWorktreeChanges(cwd);
    if (!changes.some((change) => change.unstaged)) throw new Error("没有可恢复的工作区改动。 ");
    const confirm = await vscode.window.showWarningMessage(
      "恢复全部工作区改动？未暂存改动将丢弃；未跟踪文件将从磁盘删除。",
      { modal: true },
      "恢复全部"
    );
    if (confirm !== "恢复全部") return;
    // Status can have changed while the modal was open. Re-read before deletion.
    await discardAllWorktreeChanges(cwd, await getWorktreeChanges(cwd));
    toast("info", "已恢复全部工作区改动。 ");
    await this.refresh();
  }

  /** Removes all index entries while preserving working-tree content. */
  private async unstageAllChangedFiles(cwd: string): Promise<void> {
    const changes = await getWorktreeChanges(cwd);
    if (!changes.some((change) => change.staged)) throw new Error("暂存区为空。 ");
    const confirm = await vscode.window.showWarningMessage(
      "撤销全部暂存？工作区内容不会改变。",
      { modal: true },
      "撤销全部暂存"
    );
    if (confirm !== "撤销全部暂存") return;
    await unstageAllWorktreeChanges(cwd, await getWorktreeChanges(cwd));
    toast("info", "已撤销全部暂存；工作区内容未改变。 ");
    await this.refresh();
  }

  /** Restores only the displayed side after webview-side explicit confirmation. */
  private async restoreChangedFile(
    cwd: string,
    pathValue: unknown,
    sideValue: unknown,
    deleteUntracked: boolean
  ): Promise<void> {
    if (typeof pathValue !== "string" || (sideValue !== "working" && sideValue !== "staged")) {
      throw new Error("缺少要恢复的文件状态。 ");
    }
    const change = (await getWorktreeChanges(cwd)).find((item) => item.path === pathValue);
    if (!change) throw new Error("文件状态已变化；请刷新后重试。 ");
    if (deleteUntracked) {
      const confirm = await vscode.window.showWarningMessage(
        `删除未跟踪文件 ${change.path}？此操作会从磁盘永久删除，Git 不能恢复。`,
        { modal: true },
        "删除文件"
      );
      if (confirm !== "删除文件") return;
      // The modal yields control to users/extensions. Re-read and prove this is
      // still the same untracked working-side entry before touching the disk.
      const current = (await getWorktreeChanges(cwd)).find((item) => item.path === pathValue);
      if (!current || current.staged || !current.unstaged || current.worktreeKind !== "untracked") {
        throw new Error("文件状态已在确认期间变化；未删除文件。 ");
      }
      await deleteUntrackedWorktreeChange(cwd, current);
      toast("info", `已删除未跟踪文件 ${current.path}。`);
    } else {
      const side = sideValue as "working" | "staged";
      const action = side === "working" ? "丢弃该文件未暂存的工作区改动" : "撤销该文件的暂存（工作区内容保留）";
      const confirm = await vscode.window.showWarningMessage(
        `${action}：${change.path}？`, { modal: true }, "确认恢复"
      );
      if (confirm !== "确认恢复") return;
      await restoreWorktreeChange(cwd, change, side);
      toast("info", side === "working" ? `已恢复工作区文件 ${change.path}。` : `已撤销暂存 ${change.path}；工作区内容未改变。`);
    }
    await this.refresh();
  }

  /**
   * Opens an actual parent-to-commit two-sided Diff. The webview can request
   * only a currently rendered full hash; Git resolves parents/files afresh and
   * the shared opaque request store authorizes both virtual content sides.
   */
  private async openCommitDiff(cwd: string, hash: string): Promise<void> {
    // The caller gate (`requiresCurrentCommitHash` + `isCurrentCommitHash`)
    // already enforces this; re-asserting it here makes the three positionals
    // below provably 40-hex at the point where Git receives them, so no marker
    // is needed on `show`/`diff-tree`.
    if (!/^[0-9a-f]{40}$/i.test(hash)) {
      throw new Error("无法打开 Diff：commit 标识无效。 ");
    }
    let plan = this.commitDiffCache.get(`${cwd}:${hash}`);
    if (!plan) {
      const [parentsResult, namesResult, numstatResult] = await Promise.all([
        runGit(["show", "-s", "--format=%P", hash], { cwd }),
        runGit(
          ["diff-tree", "--no-commit-id", "--name-status", "-z", "-M", "--root", "-r", hash],
          { cwd }
        ),
        runGit(
          ["diff-tree", "--no-commit-id", "--numstat", "-z", "-M", "--root", "-r", hash],
          { cwd }
        ),
      ]);
      if (parentsResult.code !== 0 || namesResult.code !== 0 || numstatResult.code !== 0) {
        throw new Error(
          parentsResult.stderr || namesResult.stderr || numstatResult.stderr ||
          parentsResult.stdout || namesResult.stdout || numstatResult.stdout ||
          "无法读取 commit 文件变更。"
        );
      }
      plan = commitDiffPlan(
        hash,
        parentsResult.stdout.trim().split(/\s+/).filter(Boolean),
        applyCommitBinaryStatus(parseCommitChangedFiles(namesResult.stdout), numstatResult.stdout)
      );
      // Commit objects are immutable. Bound the lightweight selection cache;
      // virtual URI content remains independently TTL/LRU controlled.
      if (this.commitDiffCache.size >= 128) {
        const first = this.commitDiffCache.keys().next().value as string | undefined;
        if (first) this.commitDiffCache.delete(first);
      }
      this.commitDiffCache.set(`${cwd}:${hash}`, plan);
    }
    if (plan.fallbackReason) {
      toast("warn", plan.fallbackReason);
      return;
    }
    let file = plan.files[0];
    if (plan.files.length > 1) {
      const choice = await vscode.window.showQuickPick(
        plan.files.map((entry) => ({
          label: entry.path,
          description: entry.kind === "rename" && entry.originalPath ? `${entry.kind}: ${entry.originalPath} → ${entry.path}` : entry.kind,
          detail: entry.binary ? "binary — will show a safe fallback" : "parent ↔ commit",
          entry,
        })),
        { placeHolder: "选择要在 parent ↔ commit Diff 中打开的文件", matchOnDescription: true }
      );
      if (!choice) return;
      file = choice.entry;
    }
    const result = await openCommitFileDiff(this.diffRequests, cwd, plan.parent, plan.commit, file!);
    if (result.fallback) toast("warn", result.fallback);
  }

  /**
   * Generates a plain, read-only document from an exact current snapshot. Unlike
   * `vscode.diff`, its selected commits are concatenated oldest-first, but a
   * multi-commit request must still name one continuous timeline range.
   */
  private async generateCommitDiffDocument(
    cwd: string,
    hashes: readonly string[],
    revision: unknown
  ): Promise<void> {
    if (revision !== this.canonicalRevision) {
      throw new Error("Diff 选择已失效；commit 列表已刷新。 ");
    }
    const commits = generatedDiffCommits(this.commits, hashes);
    if (!commits) throw new Error("Diff 选择已失效；请刷新后重试。 ");
    const snapshot = await buildGeneratedDiffSnapshot(commits, async (commit) => {
      // `commit` comes from `generatedDiffCommits(this.commits, hashes)`, so the
      // hash is one of the rendered full 40-hex ids; it cannot be an option.
      const result = await runGit(
        ["show", "--binary", "--find-renames", "--format=fuller", "--no-ext-diff", commit.hash],
        { cwd, maxBuffer: 4_000_000 }
      );
      if (result.code !== 0) throw new Error(result.stderr || result.stdout || `无法生成 ${commit.shortHash} 的 Diff。`);
      return result.stdout;
    });
    if (!generatedDiffRequestIsCurrent(
      commits,
      this.commits,
      hashes,
      revision,
      this.canonicalRevision
    )) {
      throw new Error("Diff 生成期间 commit 列表已变化；未打开过期文档。 ");
    }
    // A private virtual-document URI is read-only. It holds this exact string
    // snapshot rather than re-running Git when the document is later opened.
    const uri = generatedDiffUri(this.generatedDiffSnapshots, cwd, snapshot.content);
    const document = await vscode.workspace.openTextDocument(uri);
    await vscode.window.showTextDocument(document, { preview: true });
    toast("info", snapshot.truncated ? "已生成只读 Diff 文档（输出已截断）。" : "已生成只读 Diff 文档。");
  }

  /** Hover detail rendered by the sidebar's own floating tooltip. */
  /**
   * `hash` reaches `git show` as a positional, and `git show -s --pretty=%s HEAD
   * --output=<file>` does write that file — so this is only safe because the
   * caller (`requestDetail`) is in `requiresCurrentCommitHash`'s set and the
   * gate above rejects anything that is not 40 hex characters matching a commit
   * in the current snapshot. Keep that coupling: widening the gate would turn
   * this into the same file-write injection that `getCommits` had.
   */
  private async sendDetail(cwd: string, hash: string): Promise<void> {
    try {
      const d = await commitDetail(cwd, hash);
      // The webview ignores a detail whose hash is no longer the hovered row.
      this.post({ type: "detail", hash, ...d });
    } catch {
      // Hover detail is best-effort; a vanished commit must not toast.
    }
  }

  /** Command-palette/title entry point for the latest private-ref undo record. */
  public async undoLastRewrite(): Promise<void> {
    const cwd = this.cwd();
    if (cwd) {
      await this.undoLatest(cwd);
      await this.refresh();
    }
  }

  /** Manual stash of the working tree (default naming). For user-stash mode. */
  public async stashChanges(): Promise<void> {
    const cwd = this.cwd();
    if (!cwd) {
      return;
    }
    if (!(await isDirty(cwd))) {
      toast("info", "工作区干净，无需 stash。");
      return;
    }
    const sha = await stashPush(cwd, "git-rebase-visual manual stash");
    if (sha) {
      toast("info", "已 stash 未提交的改动。");
    }
    await this.refresh();
  }

  /**
   * Opens the "Git Stash" view or the Git Lens stash explorer when available;
   * falls back to listing stashes in the Output channel with the exact
   * `stash@{n}` names.
   */
  public async showStashList(): Promise<void> {
    // The Git extension may not be installed; `executeCommand` rejects for
    // unknown commands, so fall back to the Output-channel listing.
    try {
      const opened = await vscode.commands.executeCommand<boolean>("git.openStash");
      if (opened) {
        return;
      }
    } catch {
      // fall through to the local listing
    }
    const cwd = this.cwd();
    if (!cwd) {
      return;
    }
    const res = await runGit(["stash", "list", "--format=%gd %H %s"], { cwd });
    if (res.code !== 0 || !res.stdout.trim()) {
      toast("info", "没有可显示的 stash。");
      return;
    }
    this.log("stash", `stash list:\n${res.stdout.trim()}`);
    toast("info", "stash 列表已写入 Output 面板 (Git Rebase Visual)。");
  }

  /**
   * Manual pop of the most recent stash.
   *
   * The only stash-removing action in the extension. It is reached solely from
   * the explicit "Pop Stash" command, and only after a modal confirmation: on
   * success `pop` deletes the entry, which is the user's decision to make, never
   * a heuristic's. (On conflict Git keeps the entry itself; the warning says so.)
   */
  public async popChanges(): Promise<void> {
    const cwd = this.cwd();
    if (!cwd) {
      return;
    }
    const stash = await runGit(["stash", "list", "--format=%gd %s", "--max-count=1"], { cwd });
    const newest = stash.code === 0 ? stash.stdout.trim() : "";
    if (!newest) {
      toast("info", "没有可恢复的 stash。");
      return;
    }
    const confirmed = await vscode.window.showWarningMessage(
      `Pop 会恢复最近一次 stash（${newest}）并从 stash 列表中删除该条目；冲突时 Git 会保留它。继续？`,
      { modal: true },
      "Pop 并删除该条目"
    );
    if (confirmed !== "Pop 并删除该条目") {
      return;
    }
    const res = await stashPopManual(cwd);
    if (res.empty) {
      toast("info", "没有可恢复的 stash。");
    } else if (!res.ok) {
      toast("warn", `git stash pop 有冲突，stash 条目已保留：${res.message}`);
    } else {
      toast("info", "已恢复并删除最近一次 stash。");
    }
    await this.refresh();
  }

  /**
   * Pushes the current HEAD. A plain push — the user rebases / edits beforehand
   * as needed, then pushes. Allowed even during a rebase (e.g. to push a commit
   * made at an `edit` stop): HEAD is detached then, so the upstream is resolved
   * via the branch being rebased. Applies the lock guard over `<upstream>..HEAD`
   * and supports a normal or review (refs/for/*) refspec.
   */
  public async pushBranch(): Promise<void> {
    const acquired = this.mutations.tryAcquire({
      action: "push",
      label: mutationActionLabel("push"),
      source: "command",
    });
    if (!acquired.ok) {
      const rejection = this.mutations.rejection(acquired.owner);
      if (rejection) this.rejectBusy(rejection);
      return;
    }
    this.armWatchdog(acquired.owner);
    try {
      await this.pushBranchInternal();
    } catch (error: any) {
      if (!(error instanceof PushAlreadyReported)) {
        throw error;
      }
      // A failed push is reported by `pushBranchInternal`; swallow the control
      // flow rather than letting fire-and-forget command registration turn it
      // into an unhandled rejection. Git's state may have changed, so refresh.
      await this.refresh();
    } finally {
      this.mutations.markSettled(acquired.owner);
      // Release before the post-push refresh, exactly like onMessage.
      this.mutations.release(acquired.owner);
      this.resetBusyFeedback();
      this.disarmWatchdog(acquired.owner);
      this.flushDeferredRefresh();
    }
  }

  private async pushBranchInternal(): Promise<void> {
    const cwd = this.cwd();
    if (!cwd) {
      return;
    }
    // Determine the branch whose upstream we push to. Mid-rebase HEAD is
    // detached, so fall back to the branch being rebased.
    const inProgress = await isRebaseInProgress(cwd);
    const branch = inProgress
      ? await rebasingBranch(cwd)
      : await currentBranch(cwd);
    if (!branch) {
      toast("error", "无法确定当前分支（HEAD detached 且非变基状态）。");
      return;
    }
    const up = await getUpstream(cwd, branch);
    if (!up) {
      toast("error", `分支 ${branch} 未配置 upstream。`);
      return;
    }

    // Lock guard: reject if any locked commit is in <upstream>..HEAD.
    //
    // A range that cannot be computed is reported, not skipped. `pushRange`
    // throws instead of returning `[]` precisely so this branch exists: an empty
    // list means "no locked commit in range" to the check below, so a silently
    // failed range query would let a locked commit through the guard.
    let blocked: string[];
    try {
      blocked = await lockedInPush(
        cwd,
        up.ref,
        "HEAD",
        this.locks.lockedHashes(this.root!),
        this.locks.lockedPatchIds(this.root!)
      );
    } catch (error: any) {
      toast(
        "error",
        `无法计算推送范围（${up.ref}..HEAD）：${String(error.message ?? error)}。未执行推送。`
      );
      return;
    }
    if (blocked.length > 0) {
      const short = blocked.map((h) => h.slice(0, 7)).join(", ");
      toast("error", 
        `推送被拒绝：推送范围包含被锁定的 commit（${short}）。请将其移出推送范围（拖到你要推送的提交之后，或先 drop）再推送。`
      );
      return;
    }

    // Decide the refspec: normal branch push, or a configured review push.
    // `kind` is the decision itself, carried alongside the refspec: the
    // notification must not guess it back from the string, because a custom
    // refspec can be identical to a normal one.
    const template = getPushRefspecTemplate();
    // One roster for the confirmation dialogs and the notification, so the two
    // can never disagree about the destination. Only the notification used to
    // receive it, which is how `推送到 ./other？` (a local tracking upstream) was
    // shown next to `→ （无法确定目标分支）` for the same push.
    const remotes = await this.remoteNames(cwd);
    let refspec = resolveRefspec(up, "HEAD", "");
    let kind: PushKind = "normal";
    if (template.trim()) {
      const choice = await vscode.window.showQuickPick(
        [
          { label: "普通推送", detail: `HEAD → refs/heads/${up.branch}`, kind: "normal" },
          { label: "评审推送", detail: resolveRefspec(up, "HEAD", template), kind: "review" },
          { label: "自定义 refspec…", detail: "手动输入", kind: "custom" },
        ] as any,
        { placeHolder: "选择推送方式" }
      );
      if (!choice) {
        return;
      }
      if ((choice as any).kind === "review") {
        kind = "review";
        refspec = resolveRefspec(up, "HEAD", template);
      } else if ((choice as any).kind === "custom") {
        const input = await vscode.window.showInputBox({
          prompt: "输入 refspec（可用 ${tip} / ${branch} 占位符，${tip} 解析为 HEAD）",
          value: template,
        });
        if (!input) {
          return;
        }
        kind = "custom";
        refspec = resolveRefspec(up, "HEAD", input);
      }
    }

    // The destination comes from the resolved refspec, not `up.ref`: a review
    // push writes refs/for/* and a custom refspec can write anywhere, so the
    // upstream branch would name a ref this push never touched. Configured
    // remote names are passed so an unlisted one is never printed as a branch.
    const target = pushDestination(up.remote, refspec, remotes);
    // The commit being published, by message and not by hash: the user cannot
    // recognize a hash, and the refspec is equally unreadable. Read the subject
    // of the refspec's *source* side, not `HEAD`: a custom refspec may publish
    // `HEAD~1`, and naming HEAD's subject would then describe a commit this push
    // does not send. Ordinary and review refspecs source from HEAD, so this is
    // unchanged for them.
    //
    // A deletion refspec (`:refs/heads/gone`) publishes no commit at all; falling
    // back to HEAD there quoted a commit the push never sent, so it gets its own
    // wording instead of a subject.
    const deletion = isDeletionRefspec(refspec);
    const sourceRev = pushSource(refspec);
    // `sourceRev` is user data — the source side of a template or hand-typed
    // refspec — and `git log` keeps parsing options after a positional, so a
    // "revision" of `--output=.git/config` truncated that file to the subject
    // line and left the repository unreadable (`error: key does not contain a
    // section`). `--end-of-options` makes it a revision Git must resolve, and
    // the failure is reported rather than swallowed: a silent empty subject
    // printed `（无法读取 commit 标题）` for a push that then went ahead.
    const subjectResult =
      deletion || !sourceRev
        ? undefined
        : await runGit(withPositionals(["log", "-1", "--pretty=%s"], [sourceRev]), { cwd });
    if (subjectResult && subjectResult.code !== 0) {
      toast(
        "error",
        `refspec 的源端 ${sourceRev} 不是可解析的 commit：${subjectResult.stderr.trim() || `git log 退出码 ${subjectResult.code}`}。未执行推送。`
      );
      return;
    }
    const subject = subjectResult?.stdout.trim() ?? "";
    const described = deletion ? describeDeletion(kind, target) : describePush(kind, subject, target);

    // The confirmation carries the same three facts as the progress title and
    // the result toast: the kind of push, the commit message being published
    // (never a hash), and the destination. The raw refspec follows as the
    // precise "what exactly will be sent" detail; it is unreadable on its own,
    // so it must not be the only thing the dialog shows.
    const confirm = await vscode.window.showWarningMessage(
      `${described}（refspec：${refspec}）`,
      { modal: true },
      "Push"
    );
    if (confirm !== "Push") {
      return;
    }

    const outcome = await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.SourceControl,
        title: `推送中：${described}`,
        cancellable: true,
      },
      async (_progress, token) => {
        const controller = new AbortController();
        token.onCancellationRequested(() => controller.abort());
        this.log("push", `开始 ${up.remote} ${refspec}`);
        try {
          const result = await pushRefspec(cwd, up, refspec, controller.signal);
          this.log("push", `完成 ${up.remote} ${refspec}${result.changed ? "" : "（无变化）"}`);
          return result;
        } catch (error: any) {
          const message = String(error.message ?? error);
          this.log("push", `失败 ${message}`);
          if (controller.signal.aborted) {
            // Cancellation is an explicit user action, not a push outcome; keep
            // it on the same throwing path so no success toast can follow.
            throw new Error("推送已取消。");
          }
          // Report the same three facts on failure: which push, what it was
          // publishing, and where it was going. The Git error follows them.
          toast("error", `推送失败：${described}。${message}`);
          // Throw rather than return: a `return` leaves the progress callback
          // and lands on the success toast below, telling the user a failed
          // push succeeded. The message is already shown, so swallow it here.
          throw new PushAlreadyReported(message);
        }
      }
    );
    // Git exits 0 for a push that changes nothing (an already-current branch, or
    // a delete of a ref that was never there). Saying 已推送 would report a
    // change the remote did not receive.
    if (outcome && !outcome.changed) {
      toast("info", `无需推送：${described}（远端已是该状态）`);
      await this.refresh();
      return;
    }
    toast("info", `已推送：${described}`);
    await this.refresh();
  }

  /** Configured remote names, for destination validation. */
  private async remoteNames(cwd: string): Promise<string[]> {
    const out = await git(["remote"], { cwd }).catch(() => "");
    return out ? out.split("\n").map((name) => name.trim()).filter(Boolean) : [];
  }

  private html(webview: vscode.Webview): string {
    const mediaUri = vscode.Uri.joinPath(this.ctx.extensionUri, "media");
    const scriptUri = webview.asWebviewUri(vscode.Uri.joinPath(mediaUri, "main.js"));
    const styleUri = webview.asWebviewUri(vscode.Uri.joinPath(mediaUri, "style.css"));
    const nonce = getNonce();
    const csp = `default-src 'none'; style-src ${webview.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}';`;
    return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<link href="${styleUri}" rel="stylesheet">
<title>Git Rebase</title>
</head>
<body>
<div id="repository-bar" class="repository-bar hidden">
  <label for="repository-select">仓库</label>
  <select id="repository-select" aria-label="选择 Git 仓库"></select>
</div>
<div id="banner" class="banner hidden" role="status" aria-live="polite"></div>
<div id="context" class="branch-context hidden"><span id="context-text"></span><div id="inline-toast" class="inline-toast hidden" role="status" aria-live="polite"></div></div>
<div id="changes" class="changes hidden"></div>
<div id="direction" class="direction" role="status" aria-live="polite"></div>
<div id="list" class="list"></div>
<div id="menu" class="menu hidden" role="menu" aria-label="Commit 操作菜单"></div>
<div id="tooltip" class="tooltip hidden"></div>
<div id="live" class="sr-only" role="status" aria-live="polite"></div>
<script nonce="${nonce}" src="${scriptUri}"></script>
</body>
</html>`;
  }
}

/**
 * Control flow for a push that failed and was already reported to the user.
 * Distinct from a real error: the caller swallows it after one last `refresh()`
 * instead of surfacing the raw Git message a second time. It exists so the
 * failure path can leave the `withProgress` callback early without falling
 * through to the success toast.
 */
class PushAlreadyReported extends Error {
  constructor(readonly gitMessage: string) {
    super(gitMessage);
    this.name = "PushAlreadyReported";
  }
}

/** One-line summary of a reconcile outcome for the session log. */
function describeOutcome(outcome: PendingReconcile): string {
  if (outcome.kind === "none") return "none";
  if (outcome.kind === "pending") return `pending reason=${outcome.reason} ${outcome.detail}`;
  return `${outcome.kind} ${outcome.detail}${outcome.stashRemoved?.length ? ` stash=${outcome.stashRemoved.map((removal) => `${removal.status}:${removal.sha.slice(0, 7)}`).join(",")}` : ""}`;
}

/**
 * Success feedback belongs to the active rebase panel and is deliberately
 * short-lived. Warnings and errors are actionable system notifications: VS
 * Code owns their dismissal, rather than hiding them after an arbitrary timer.
 */
function toast(level: "info" | "warn" | "error", message: string, duration = 2500): void {
  if (level === "info") {
    if (inlineToastSink) {
      inlineToastSink(message, duration);
    } else {
      void vscode.window.showInformationMessage(message);
    }
    return;
  }
  if (level === "warn") {
    void vscode.window.showWarningMessage(message);
  } else {
    void vscode.window.showErrorMessage(message);
  }
}

function getNonce(): string {
  let text = "";
  const chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
  for (let i = 0; i < 32; i++) {
    text += chars.charAt(Math.floor(Math.random() * chars.length));
  }
  return text;
}
