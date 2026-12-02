import { runGit } from "./gitRunner";

export interface UndoRecord {
  id: string;
  operation: string;
  beforeRef: string;
  beforeTip: string;
  afterTip?: string;
  branch?: string;
  /** Absolute repository root that owns this private ref and checkpoint. */
  repository: string;
  affectedHashes: string[];
  affectedSteps: number;
  createdAt: string;
  status: "pending" | "completed" | "aborted" | "undone";
}

/** Minimal persistence surface shared by VS Code's workspace/global mementos. */
export interface UndoMemento {
  get<T>(key: string, defaultValue?: T): T | undefined;
  update(key: string, value: unknown): Thenable<void> | Promise<void>;
}

export const UNDO_WORKSPACE_KEY = "gitRebaseVisual.undoJournal.workspace";
export const UNDO_GLOBAL_KEY = "gitRebaseVisual.undoJournal.global";
export const MAX_UNDO_RECORDS = 30;

export function undoRef(id: string): string {
  return `refs/gitRebaseVisual/undo/${id}`;
}

export function newUndoId(now = Date.now()): string {
  return `${now}-${Math.random().toString(36).slice(2, 9)}`;
}

/**
 * A private-ref-backed journal. Every record is deliberately written to both
 * scopes: workspace state is local to the checkout while global state lets a
 * user recover its history after closing/reopening that workspace.
 */
export class UndoJournal {
  constructor(
    private readonly workspace: UndoMemento,
    private readonly global: UndoMemento
  ) {}

  records(): UndoRecord[] {
    const workspaceRecords = this.workspace.get<UndoRecord[]>(UNDO_WORKSPACE_KEY, []) ?? [];
    const globalRecords = this.global.get<UndoRecord[]>(UNDO_GLOBAL_KEY, []) ?? [];
    const byId = new Map<string, UndoRecord>();
    for (const record of [...globalRecords, ...workspaceRecords]) {
      byId.set(record.id, record);
    }
    return [...byId.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  latestCompleted(repository?: string): UndoRecord | undefined {
    return this.records().find(
      (record) => record.status === "completed" && (!repository || record.repository === repository)
    );
  }

  async start(
    cwd: string,
    input: Omit<UndoRecord, "id" | "beforeRef" | "createdAt" | "status">
  ): Promise<UndoRecord> {
    const id = newUndoId();
    const record: UndoRecord = {
      ...input,
      id,
      beforeRef: undoRef(id),
      createdAt: new Date().toISOString(),
      status: "pending",
    };
    // `update-ref` is an intentional private safety checkpoint. Never use
    // ORIG_HEAD: unrelated Git commands are allowed to change it.
    //
    // `beforeRef` is produced by `undoRef(id)` (a `refs/...` name) and
    // `beforeTip` is the full 40-hex value from `headTip` (`rev-parse HEAD`);
    // neither can begin with `-`, so `update-ref` parses them positionally
    // without needing `--end-of-options`.
    const result = await runGit(
      ["update-ref", record.beforeRef, record.beforeTip],
      { cwd }
    );
    if (result.code !== 0) {
      throw new Error(`无法建立 Undo 安全引用：${result.stderr.trim()}`);
    }
    await this.save(record);
    return record;
  }

  async complete(record: UndoRecord, afterTip: string | undefined): Promise<UndoRecord> {
    const next: UndoRecord = { ...record, afterTip, status: "completed" };
    await this.save(next);
    return next;
  }

  async mark(record: UndoRecord, status: UndoRecord["status"]): Promise<void> {
    await this.save({ ...record, status });
  }

  private async save(record: UndoRecord): Promise<void> {
    const workspaceRecords = this.workspace.get<UndoRecord[]>(UNDO_WORKSPACE_KEY, []) ?? [];
    const globalRecords = this.global.get<UndoRecord[]>(UNDO_GLOBAL_KEY, []) ?? [];
    const merge = (records: UndoRecord[]) =>
      [record, ...records.filter((item) => item.id !== record.id)].slice(0, MAX_UNDO_RECORDS);
    const nextWorkspace = merge(workspaceRecords);
    const nextGlobal = merge(globalRecords);
    await Promise.all([
      this.workspace.update(UNDO_WORKSPACE_KEY, nextWorkspace),
      this.global.update(UNDO_GLOBAL_KEY, nextGlobal),
    ]);

    // Journal retention must bound the Git-side checkpoint refs too. A record
    // retained by either memento remains recoverable; only evicted records are
    // pruned, and a failed best-effort deletion never invalidates the journal.
    const retained = new Set([...nextWorkspace, ...nextGlobal].map((item) => item.id));
    const evicted = new Map<string, UndoRecord>();
    for (const item of [...workspaceRecords, ...globalRecords]) {
      if (!retained.has(item.id)) evicted.set(item.id, item);
    }
    await Promise.all([...evicted.values()].map(async (item) => {
      try {
        await runGit(["update-ref", "-d", item.beforeRef], {
          cwd: item.repository,
        });
      } catch {
        // A repository may have been removed since this global journal entry.
      }
    }));
  }
}

export interface UndoPreflight {
  ok: boolean;
  reason?: string;
}

/** Pure decision helper, intentionally testable without VS Code. */
export function undoPreflight(input: {
  rebaseInProgress: boolean;
  currentBranch?: string;
  expectedBranch?: string;
  head?: string;
  expectedAfterTip?: string;
  dirty: boolean;
  refExists: boolean;
  /**
   * The dirty paths are the content a code-revert just put back on purpose.
   * Undo cannot reset to the old history while preserving that content, so the
   * refusal must explain the actual situation instead of the generic message.
   */
  extractedContent?: boolean;
}): UndoPreflight {
  if (input.rebaseInProgress) return { ok: false, reason: "变基进行中，不能撤销。请先 Continue 或 Abort。" };
  if (!input.refExists) return { ok: false, reason: "Undo 安全引用已不存在，不能安全撤销。" };
  if (!input.expectedAfterTip || input.head !== input.expectedAfterTip) return { ok: false, reason: "HEAD 已变化，不能撤销到过期的操作。" };
  if (input.expectedBranch && input.currentBranch !== input.expectedBranch) return { ok: false, reason: "当前分支不是该操作完成时的分支，不能撤销。" };
  if (input.dirty) {
    return {
      ok: false,
      reason: input.extractedContent
        ? "工作区/暂存区中的改动是刚回退出的 commit 内容，Undo 无法在保留它们的同时回到旧历史。请先提交或 stash 这些内容，再撤销。"
        : "工作区或暂存区有改动。请先 stash/提交，或取消撤销。",
    };
  }
  return { ok: true };
}
