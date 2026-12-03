import * as fs from "fs";
import * as path from "path";

/** The subset of `vscode.WorkspaceFolder` repository discovery needs. */
export interface WorkspaceFolderRef {
  uri: { fsPath: string };
  name?: string;
}

/** One Git repository reachable from one or more workspace folders. */
export interface RepositoryEntry {
  /** Canonical `git rev-parse --show-toplevel` answer. */
  root: string;
  /** Human label built from the workspace folder names that resolve here. */
  label: string;
  /** Full root, exposed as the option tooltip. */
  title: string;
  /** Workspace folder paths that resolve to this repository, in folder order. */
  folders: string[];
}

export interface RepositorySelection {
  /** Stored root that did not resolve to a discovered repository, if any. */
  storedMissing?: string;
  entry?: RepositoryEntry;
}

/**
 * Windows path comparison is case-insensitive, and Git can report the same
 * directory with different casing or separators depending on how it was
 * invoked. Normalize only for identity; always keep the first resolved root for
 * display and persistence.
 */
export function repositoryRootKey(root: string): string {
  const normalized = path.normalize(root);
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

/**
 * `repoRoot` deliberately caches successful answers for the host session, so a
 * cached root can outlive a repository deleted under a still-open workspace
 * folder. Every repository this extension can act in has a `.git` entry (a
 * directory, or a file for worktrees/submodules and separate git dirs), so a
 * cheap existence check invalidates that stale cache without weakening the
 * `rev-parse` answer used for identity.
 */
function repositoryRootIsUsable(root: string): boolean {
  try {
    return fs.existsSync(path.join(root, ".git"));
  } catch {
    return false;
  }
}

function folderLabel(folder: WorkspaceFolderRef): string {
  if (typeof folder.name === "string" && folder.name.trim()) return folder.name.trim();
  const base = path.basename(folder.uri.fsPath);
  return base || folder.uri.fsPath;
}

/**
 * Resolves every workspace folder through `git rev-parse --show-toplevel` and
 * collapses folders that reach the same repository into one entry.
 *
 * Folders are visited in workspace order. A folder can be a subdirectory of a
 * repository, another folder can reach the same root, and folder 0 need not be
 * a repository at all; none of those shapes may hide a later repository.
 */
export async function discoverWorkspaceRepositories(
  folders: readonly WorkspaceFolderRef[],
  resolveRoot: (folder: string) => Promise<string | undefined>,
  onError?: (folder: string, error: unknown) => void
): Promise<RepositoryEntry[]> {
  const byKey = new Map<string, RepositoryEntry>();
  for (const folder of folders) {
    const folderPath = folder.uri?.fsPath;
    if (!folderPath) continue;
    let root: string | undefined;
    try {
      root = await resolveRoot(folderPath);
    } catch (error) {
      onError?.(folderPath, error);
      continue;
    }
    if (!root || !repositoryRootIsUsable(root)) continue;
    const key = repositoryRootKey(root);
    const existing = byKey.get(key);
    if (existing) {
      if (!existing.folders.includes(folderPath)) existing.folders.push(folderPath);
      continue;
    }
    byKey.set(key, {
      root,
      label: "",
      title: root,
      folders: [folderPath],
    });
  }

  const entries = [...byKey.values()];
  const nameByFolder = new Map<string, string>();
  for (const folder of folders) {
    if (folder.uri?.fsPath) nameByFolder.set(folder.uri.fsPath, folderLabel(folder));
  }
  for (const entry of entries) {
    const names: string[] = [];
    for (const folderPath of entry.folders) {
      const name = nameByFolder.get(folderPath) ?? path.basename(folderPath) ?? folderPath;
      if (!names.includes(name)) names.push(name);
    }
    entry.label = names.join(" + ") || entry.root;
  }

  // Two unrelated repositories can live in folders with the same basename.
  // Append the root only for those collisions so ordinary labels stay short.
  const counts = new Map<string, number>();
  for (const entry of entries) counts.set(entry.label, (counts.get(entry.label) ?? 0) + 1);
  for (const entry of entries) {
    if ((counts.get(entry.label) ?? 0) > 1) entry.label = `${entry.label} — ${entry.root}`;
  }
  return entries;
}

export function findRepository(
  entries: readonly RepositoryEntry[],
  root: string | undefined
): RepositoryEntry | undefined {
  if (!root) return undefined;
  const key = repositoryRootKey(root);
  return entries.find((entry) => repositoryRootKey(entry.root) === key);
}

/**
 * Schemes whose documents are demonstrably not files on the host filesystem.
 *
 * This is a deny-list, not an allow-list, on purpose. The scheme of a real
 * file-backed editor is host-dependent: desktop uses `file`, Remote-SSH and
 * remote Linux windows use `vscode-remote`, and virtual filesystems use
 * `vscode-vfs`. An allow-list of just `file` silently disabled the
 * active-editor default in exactly the remote environment this extension is
 * used in. An unknown scheme is therefore accepted only when its `fsPath` is an
 * absolute path; if it is not a real path, `repoRoot` simply finds nothing.
 */
const NON_FILE_EDITOR_SCHEMES = new Set([
  "untitled",
  "output",
  "git",
  "vscode-terminal",
  "command",
  "vscode-userdata",
  "comment",
  "walkthrough",
  "webview-panel",
  "vscode-webview",
  "extension",
  "extension-install",
  "data",
  "http",
  "https",
  "mailto",
]);

/**
 * The filesystem path behind an editor document, or undefined when the document
 * is not backed by a file.
 *
 * Rule: accept an absolute `fsPath` unless the scheme is one of the known
 * non-file schemes above. See `NON_FILE_EDITOR_SCHEMES` for why the rule is a
 * deny-list.
 */
export function editorFileSystemPath(
  uri: { scheme?: string; fsPath?: string } | undefined
): string | undefined {
  const fsPath = uri?.fsPath;
  if (typeof fsPath !== "string" || !fsPath) return undefined;
  const scheme = typeof uri?.scheme === "string" ? uri.scheme.toLowerCase() : "";
  if (NON_FILE_EDITOR_SCHEMES.has(scheme)) return undefined;
  return path.isAbsolute(fsPath) ? fsPath : undefined;
}

/**
 * Pick the repository to show.
 *
 * The live in-memory selection outranks the stored one. Within a running
 * session the user's choice is already bound to `root`/`selectedRepository`;
 * letting a stored value win is what made a failed or lagging
 * `workspaceState.update` snap the panel back to the previous repository.
 * Stored is the cold-start source (no live selection yet) and the fallback when
 * the live root no longer resolves (a removed folder or deleted repository).
 * After those come the repository containing the active editor and finally the
 * first workspace folder that resolved to a repository. The active-editor
 * answer is passed in already resolved so this function stays synchronous and
 * testable.
 */
export function chooseRepository(
  entries: readonly RepositoryEntry[],
  options: {
    storedRoot?: string;
    currentRoot?: string;
    activeRoot?: string;
  }
): RepositorySelection {
  const current = findRepository(entries, options.currentRoot);
  if (current) return { entry: current };
  const stored = findRepository(entries, options.storedRoot);
  if (stored) return { entry: stored };
  // Reaching here means the stored root (if there was one) did not resolve.
  // The live selection winning above is the user's choice, not a fallback, so a
  // stale stored value must not be reported as missing in that case.
  const storedMissing = options.storedRoot || undefined;
  const active = findRepository(entries, options.activeRoot);
  if (active) return { entry: active, storedMissing };
  return { entry: entries[0], storedMissing };
}
