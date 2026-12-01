import { execFileSync } from "node:child_process";
import { C_LOCALE, git, runGit, splitNul, withPositionals } from "./gitRunner";
import { getWorktreeChanges, summarizeWorktreeChanges } from "./worktreeChanges";

export interface Commit {
  hash: string;
  shortHash: string;
  subject: string;
  author: string;
  authorEmail: string;
  date: string;
}

/** Reads the configured identity; absent email intentionally remains unknown. */
export async function currentUserEmail(cwd: string): Promise<string | undefined> {
  const result = await runGit(["config", "--get", "user.email"], { cwd });
  const email = result.code === 0 ? result.stdout.trim() : "";
  return email || undefined;
}

/**
 * A stable classic palette index rather than an arbitrary hue. The webview
 * assigns a readable theme-token-compatible swatch and always pairs it with an
 * initial/author label, so color never carries identity by itself.
 */
export function authorColorKey(email: string): string {
  let value = 2166136261;
  for (const char of email.toLowerCase()) {
    value ^= char.charCodeAt(0);
    value = Math.imul(value, 16777619);
  }
  return String((value >>> 0) % 12);
}

export type RangeConfig =
  | { kind: "upstream" }
  | { kind: "mainBranch"; mainBranch: string }
  | { kind: "recentN"; count: number }
  | { kind: "all" };

const SEP = "\x1f"; // unit separator, safe inside git format
const REC = "\x1e"; // record separator

/**
 * The minimum Git version the extension supports (2.31.0, the first Git with
 * `--path-format=absolute`). The installed Git revision is probed lazily at
 * first use and cached for the session.
 */
export const MIN_GIT_VERSION = [2, 31, 0] as const;

let cachedGitVersion: string | undefined;

/** The session's already-probed Git version, if any. */
export function knownGitVersion(): string | undefined {
  return cachedGitVersion;
}

/** Extracts `major.minor[.patch]` from `git --version`'s output. */
export function parseGitVersion(output: string): string | undefined {
  return output.match(/\d+(?:\.\d+)+/)?.[0];
}

/** True when `version` is at least `MIN_GIT_VERSION`. */
export function isSupportedGitVersion(version: string | undefined): boolean {
  if (!version) {
    return false;
  }
  const parsed = version.split(".").map((n) => Number(n) || 0);
  return !(
    parsed[0] < MIN_GIT_VERSION[0] ||
    (parsed[0] === MIN_GIT_VERSION[0] &&
      (parsed[1] < MIN_GIT_VERSION[1] ||
        (parsed[1] === MIN_GIT_VERSION[1] && (parsed[2] ?? 0) < MIN_GIT_VERSION[2])))
  );
}

/** Returns `git --version`'s version string, or undefined when git is missing. */
export async function gitVersion(cwd: string): Promise<string | undefined> {
  if (cachedGitVersion !== undefined) {
    return cachedGitVersion;
  }
  const res = await runGit(["--version"], { cwd });
  cachedGitVersion = parseGitVersion(res.stdout);
  return cachedGitVersion;
}

/**
 * Seeds the same cache synchronously so activation can print the Git version
 * in the session header and the OutputChannel's first line. The async probe is
 * still the normal path; this only exists because `activate()` is synchronous.
 */
export function gitVersionSync(): string | undefined {
  if (cachedGitVersion !== undefined) {
    return cachedGitVersion;
  }
  try {
    const output = execFileSync("git", ["--version"], {
      encoding: "utf8",
      timeout: 2_000,
      windowsHide: true,
    });
    cachedGitVersion = parseGitVersion(output);
  } catch {
    cachedGitVersion = undefined;
  }
  return cachedGitVersion;
}

/**
 * True when the installed Git is at least `MIN_GIT_VERSION`. Accepts the
 * optional feature name to be reported when the check fails; a missing git
 * binary reports a clear failure too.
 */
export async function checkGitFeature(
  cwd: string,
  feature: string = "git rebase"
): Promise<{ ok: boolean; message?: string }> {
  const version = await gitVersion(cwd);
  if (!version) {
    return { ok: false, message: "Git not found. Install Git and reopen this panel." };
  }
  if (!isSupportedGitVersion(version)) {
    return {
      ok: false,
      message: `Git ${version} is too old for ${feature}. Git ${MIN_GIT_VERSION.join(".")} or newer is required.`,
    };
  }
  return { ok: true };
}

/**
 * The argv a display range expands to, already separated into the two kinds of
 * argument `git log` sees.
 *
 * They are two fields rather than one space-joined string because they belong on
 * opposite sides of `--end-of-options`: options must come *before* the marker,
 * positionals *after* it. A single string cannot express that — the previous
 * `recentN` shape `"-n 20 HEAD"` put `-n` after the marker and Git rejected the
 * whole command (`fatal: option '-n' must come before non-option arguments`),
 * which blanked the commit list for anyone using the documented `recentN`
 * setting. Keeping the fields apart means a future range kind cannot reintroduce
 * that by string concatenation; it has to decide which side each argument is on.
 */
export interface RangeArgv {
  /** Command options; placed before `--end-of-options`. Never user data. */
  options: string[];
  /** Revisions/paths; placed after `--end-of-options`. May be user data. */
  positionals: string[];
}

/**
 * A stable string identity for a range, for callers that need to compare ranges
 * rather than execute one (the canonical snapshot key). Deliberately the same
 * text the fields used to be stored as, so snapshot identity does not shift
 * just because the argv is now typed.
 */
export function rangeArgvKey(range: RangeArgv): string {
  return [...range.options, ...range.positionals].join(" ");
}

/**
 * Resolves the git rev-range expression for the configured display range.
 * Returns undefined when the range cannot be resolved (e.g. no upstream set).
 */
export async function resolveRange(
  cwd: string,
  cfg: RangeConfig,
  tipRef: string = "HEAD"
): Promise<{ revRange: RangeArgv; hasBase: boolean } | { error: string }> {
  switch (cfg.kind) {
    case "upstream": {
      const res = await runGit(
        withPositionals(
          ["rev-parse", "--abbrev-ref", "--symbolic-full-name"],
          [`${tipRef}@{upstream}`]
        ),
        { cwd }
      );
      if (res.code !== 0) {
        return { error: "No upstream branch is configured for the current branch." };
      }
      return { revRange: { options: [], positionals: [`${tipRef}@{upstream}..${tipRef}`] }, hasBase: true };
    }
    case "mainBranch": {
      // `mainBranch` is a workspace setting, so it reaches Git as user data.
      // `git rev-parse` and `git log` both keep parsing options after a
      // positional, so a value such as `HEAD --output=<file>` would write that
      // file instead of resolving a base — the same shape as the push refspec
      // finding. The marker is not cosmetic here: with it, `--output=…` becomes
      // a revision that cannot resolve, and the caller reports a bad base
      // branch instead of truncating a file.
      const res = await runGit(
        withPositionals(["rev-parse", "--verify", "--quiet"], [cfg.mainBranch]),
        { cwd }
      );
      if (res.code !== 0) {
        return { error: `Base branch '${cfg.mainBranch}' not found.` };
      }
      return {
        revRange: { options: [], positionals: [`${cfg.mainBranch}..${tipRef}`] },
        hasBase: true,
      };
    }
    case "recentN":
      // `-n` is an option, so it belongs before the marker; only the tip is a
      // positional. `cfg.count` is a `number` from settings, never a string that
      // could carry an option.
      return {
        revRange: { options: ["-n", String(Math.max(1, cfg.count))], positionals: [tipRef] },
        hasBase: false,
      };
    case "all":
      return { revRange: { options: [], positionals: [tipRef] }, hasBase: false };
  }
}

/**
 * When a rebase is in progress, returns the name of the branch being rebased
 * (from rebase-merge/head-name), so the UI can show that branch's commits
 * instead of failing on the detached HEAD.
 */
export async function rebasingBranch(cwd: string): Promise<string | undefined> {
  // Interactive rebases use rebase-merge while `git rebase --apply` uses
  // rebase-apply. Both record the original branch in head-name. Checking both
  // keeps refreshes attached to the rebased branch while an apply-backend
  // conflict has detached HEAD.
  const paths = await Promise.all(
    ["rebase-merge/head-name", "rebase-apply/head-name"].map((gitPath) =>
      runGit(
        ["rev-parse", "--path-format=absolute", "--git-path", gitPath],
        { cwd }
      )
    )
  );
  const fs = await import("fs");
  for (const result of paths) {
    if (result.code !== 0) {
      continue;
    }
    const abs = result.stdout.trim();
    try {
      if (fs.existsSync(abs)) {
        const ref = fs.readFileSync(abs, "utf8").trim(); // refs/heads/main
        return ref.replace(/^refs\/heads\//, "");
      }
    } catch {
      // Try the other backend path.
    }
  }
  return undefined;
}

/**
 * Returns commits newest-first for the given resolved range.
 *
 * `range` keeps options and positionals apart (see `RangeArgv`) so the marker
 * lands between them: every command option first, `--end-of-options`, then only
 * revisions. `mainBranch` is settings-controlled and `git log` keeps parsing
 * options after a positional, so a base of `HEAD --output=<file>` would
 * otherwise write that file; with this ordering it is a revision that cannot
 * resolve and the caller reports a bad base branch.
 */
export async function getCommits(
  cwd: string,
  range: RangeArgv
): Promise<Commit[]> {
  const format = ["%H", "%h", "%s", "%an", "%ae", "%ad"].join(SEP) + REC;
  const args = withPositionals(
    ["log", "--date=short", `--pretty=format:${format}`, ...range.options],
    range.positionals
  );
  const out = await git(args, { cwd });
  if (!out) {
    return [];
  }
  return out
    .split(REC)
    .map((r) => r.replace(/^\n/, ""))
    .filter((r) => r.trim().length > 0)
    .map((rec) => {
      const [hash, shortHash, subject, author, authorEmail, date] = rec.split(SEP);
      return { hash, shortHash, subject, author, authorEmail, date };
    });
}

/** True when a rebase (interactive or otherwise) is currently in progress. */
export async function isRebaseInProgress(cwd: string): Promise<boolean> {
  const [merge, apply] = await Promise.all(
    ["rebase-merge", "rebase-apply"].map((name) =>
      runGit(["rev-parse", "--path-format=absolute", "--git-path", name], { cwd })
    )
  );
  const fs = await import("fs");
  for (const abs of [merge.stdout.trim(), apply.stdout.trim()].filter(Boolean)) {
    try {
      if (fs.existsSync(abs)) {
        return true;
      }
    } catch {
      // ignore
    }
  }
  return false;
}

/** Returns the current branch name, or undefined when detached. */
export async function currentBranch(cwd: string): Promise<string | undefined> {
  const res = await runGit(["symbolic-ref", "--short", "-q", "HEAD"], { cwd });
  return res.code === 0 ? res.stdout.trim() : undefined;
}

async function rebaseMergePath(cwd: string, name: string): Promise<string | undefined> {
  const res = await runGit(
    ["rev-parse", "--path-format=absolute", "--git-path", `rebase-merge/${name}`],
    { cwd }
  );
  return res.code === 0 && res.stdout.trim() ? res.stdout.trim() : undefined;
}

/**
 * When rebase-merge records a stopped commit, returns its full hash. Git keeps
 * this file for both `edit` stops and replay conflicts, so callers that need
 * the reason must also use `rebaseAtEditStop`.
 */
export async function rebaseStoppedSha(cwd: string): Promise<string | undefined> {
  const abs = await rebaseMergePath(cwd, "stopped-sha");
  if (!abs) {
    return undefined;
  }
  const fs = await import("fs");
  try {
    if (fs.existsSync(abs)) {
      const sha = fs.readFileSync(abs, "utf8").trim();
      // Expand to full hash for reliable comparison.
      const full = await runGit(["rev-parse", sha], { cwd });
      return full.code === 0 ? full.stdout.trim() : sha;
    }
  } catch {
    // ignore
  }
  return undefined;
}

/**
 * True only when the current rebase-merge step is an explicit interactive
 * `edit` stop. On a replay conflict `done` ends in the preceding successful
 * todo action while `git-rebase-todo` still starts with the failed `pick`, so
 * inspecting the last completed action avoids reporting a stale stopped-sha
 * as an edit stop.
 */
/** Reads interactive todo files when available. Other rebase backends are intentionally unknown. */
export async function rebaseTodoFiles(cwd: string): Promise<{ doneLines?: string[]; todoLines?: string[] }> {
  const [donePath, todoPath] = await Promise.all([
    rebaseMergePath(cwd, "done"),
    rebaseMergePath(cwd, "git-rebase-todo"),
  ]);
  if (!donePath || !todoPath) return {};
  const fs = await import("fs");
  try {
    if (!fs.existsSync(donePath) || !fs.existsSync(todoPath)) return {};
    return {
      doneLines: fs.readFileSync(donePath, "utf8").split(/\r?\n/),
      todoLines: fs.readFileSync(todoPath, "utf8").split(/\r?\n/),
    };
  } catch {
    return {};
  }
}

export async function rebaseAtEditStop(cwd: string): Promise<boolean> {
  const donePath = await rebaseMergePath(cwd, "done");
  if (!donePath) {
    return false;
  }
  const fs = await import("fs");
  try {
    if (!fs.existsSync(donePath)) {
      return false;
    }
    const doneLines = fs.readFileSync(donePath, "utf8").split(/\r?\n/);
    const lastAction = [...doneLines]
      .reverse()
      .map((line) => line.trim())
      .find((line) => line && !line.startsWith("#"));
    const match = lastAction?.match(/^edit\s+([0-9a-f]{7,40})\b/i);
    if (!match) {
      return false;
    }
    // `stopped-sha` is updated to the currently replayed commit. A conflict
    // after an earlier edit therefore has `done` ending in that edit but a
    // different stopped SHA; comparing them prevents the resolved-conflict
    // polling window from being mislabeled as another edit stop. The next todo
    // command is deliberately irrelevant: a legitimate edit stop can be
    // followed immediately by another `edit` command.
    const stopped = await rebaseStoppedSha(cwd);
    return !!stopped && stopped.startsWith(match[1]);
  } catch {
    return false;
  }
}

/**
 * In-memory cache for `repoRoot`. Looking up a patch-id for N commits used to
 * spawn an extra `rev-parse --show-toplevel` per commit (3 Git processes per
 * commit instead of 2); the top-level directory of a workspace cannot change
 * during an extension session, so the lookup is repeated work. `undefined`
 * results are deliberately not cached: a folder can become a repository later
 * (or be re-initialized after `git init`).
 *
 * There is intentionally no production invalidation path beyond
 * `clearRepoRootCache`. The key is the extension's workspace folder, and an
 * extension host session cannot change that folder's Git top-level: moving or
 * re-initializing the repository means opening a different folder, which
 * reloads the extension host (and therefore this module). Deleting `.git` under
 * a live workspace is not a supported transition. Tests recreate repositories
 * at reused temporary paths, so they clear this cache through
 * `clearPatchIdCache`; the exported clearer also serves a manual recovery path.
 */
const repoRootCache = new Map<string, string>();

/** Clears the in-memory repo-root cache (used between tests and on demand). */
export function clearRepoRootCache(): void {
  repoRootCache.clear();
}

/** Returns the repository top-level directory, or undefined when not a repo. */
export async function repoRoot(cwd: string): Promise<string | undefined> {
  const cached = repoRootCache.get(cwd);
  if (cached !== undefined) {
    return cached;
  }
  const res = await runGit(["rev-parse", "--show-toplevel"], { cwd });
  const root = res.code === 0 ? res.stdout.trim() : undefined;
  if (root) {
    repoRootCache.set(cwd, root);
  }
  return root;
}

/**
 * Returns the full commit message (subject + body) for a commit.
 *
 * The marker is not decorative: `git log -1 --pretty=format:%B --output=<file>`
 * treats the value as an option and truncates/writes that file (measured), and
 * `hash` here is caller-supplied — the `copyMessage` webview message passes one
 * that has been gated by `requiresCurrentCommitHash` + `isCurrentCommitHash`,
 * but the argument must be safe on its own rather than by that coupling.
 */
export async function fullMessage(cwd: string, hash: string): Promise<string> {
  return git(withPositionals(["log", "-1", "--pretty=format:%B"], [hash]), { cwd });
}

/**
 * True when `ancestor` is an ancestor of (or equal to) `descendant`.
 * `merge-base --is-ancestor` exits 0 when the relationship holds.
 *
 * Both arguments can be revisions that start with `-`: `descendant` is literally
 * `"@{upstream}"` at two call sites and `ancestor` is a 40-hex hash (never
 * option-shaped), but a branch name that begins with `-` is reachable through
 * `git push origin HEAD:refs/heads/-foo` even though the *shorthand* `-foo`
 * cannot be created locally. The marker keeps both on the revision side.
 */
export async function isAncestor(
  cwd: string,
  ancestor: string,
  descendant: string
): Promise<boolean> {
  const res = await runGit(
    withPositionals(["merge-base", "--is-ancestor"], [ancestor, descendant]),
    { cwd }
  );
  return res.code === 0;
}

/**
 * True when `hash` has no parents, i.e. it is the root commit of its history.
 *
 * A rebase whose upstream is the root commit still produces
 * `{root:false, base:<root>}` from `resolveBase`, because the root itself is not
 * in the rendered range. Treating that base as an exact boundary would silently
 * turn the lock audit into a whole-branch scan; callers use this structural
 * check instead of trusting the `root` flag alone.
 */
export async function isRootCommit(cwd: string, hash: string): Promise<boolean> {
  const res = await runGit(
    withPositionals(["rev-list", "--parents", "-n", "1"], [hash]),
    { cwd }
  );
  if (res.code !== 0) {
    return false;
  }
  const fields = res.stdout.trim().split(/\s+/).filter(Boolean);
  // `<commit> <parent>...`; a root commit has exactly the commit field.
  return fields.length === 1;
}

export interface CommitDetail {
  author: string;
  email: string;
  relDate: string;
  absDate: string;
  message: string;
  stat: string; // e.g. "8 files changed, 30 insertions(+), 2843 deletions(-)"
}

/**
 * Parses `git show --numstat` output into a human-readable summary. Structured
 * columns (added/deleted per path) avoid the locale-sensitive text parsing of
 * `--shortstat`. Lines that are not `<added>\t<deleted>\t<path>` (commit hash
 * headers, subjects, merge lines) are skipped; binary/rename lines (`-` in a
 * column) count as changed files without +/- contributions.
 */
export function summarizeNumstat(numstat: string[]): string {
  let files = 0;
  let insertions = 0;
  let deletions = 0;
  for (const line of numstat) {
    const parts = line.trim().split("\t");
    if (parts.length < 3) {
      continue; // header/blank/subject line — not a numstat data row
    }
    files += 1;
    // A `-` in either column marks a binary/rename row: count it as a changed
    // file but omit its +/- contributions (matching `--shortstat`).
    if (parts[0] === "-" || parts[1] === "-") {
      continue;
    }
    const added = Number(parts[0]);
    const deleted = Number(parts[1]);
    if (Number.isFinite(added)) {
      insertions += added;
    }
    if (Number.isFinite(deleted)) {
      deletions += deleted;
    }
  }
  if (files === 0) {
    return "";
  }
  const parts = [`${files} file${files === 1 ? "" : "s"} changed`];
  if (insertions > 0) {
    parts.push(`${insertions} insertion${insertions === 1 ? "" : "s"}(+)`);
  }
  if (deletions > 0) {
    parts.push(`${deletions} deletion${deletions === 1 ? "" : "s"}(-)`);
  }
  return parts.join(", ");
}

/**
 * Fetches rich details for a commit, used for the hover tooltip.
 *
 * The caller (`requestDetail`) gates `hash` with `requiresCurrentCommitHash` +
 * `isCurrentCommitHash`, and this function re-asserts the 40-hex shape before
 * handing it to Git. That makes the argument provably option-free, so the three
 * `git show` calls can pass it positionally without `--end-of-options`; the
 * marker is only needed when the revision string is caller-supplied and not
 * validated.
 */
export async function commitDetail(cwd: string, hash: string): Promise<CommitDetail> {
  if (!/^[0-9a-f]{40}$/i.test(hash)) {
    throw new Error("commitDetail: hash must be a full 40-hex commit id");
  }
  // `%ar` is the relative date, rendered through Git's message catalog and shown
  // in the hover. It is display text, never parsed, so the locale is deliberately
  // left alone here: pinning C would change what every user sees in the tooltip.
  const fmt = ["%an", "%ae", "%ar", "%ad", "%B"].join("\x1f");
  const meta = await git(
    ["show", "-s", "--date=format:%Y-%m-%d %H:%M", `--pretty=format:${fmt}`, hash],
    { cwd }
  );
  const [author, email, relDate, absDate, message] = meta.split("\x1f");

  // Structured stat: `--numstat` prints "added\tdeleted\tpath" per changed file,
  // using "-" for binary files and omitting rename targets. Preferred over
  // parsing the localized `--shortstat` prose. `--format=%H` keeps the header
  // minimal (a bare hash the summarizer skips).
  const numstat = await runGit(
    ["show", "--numstat", "--format=%H", "--no-color", hash],
    { cwd }
  );
  const statLine = summarizeNumstat(numstat.stdout.split("\n"));
  if (statLine) {
    return { author, email, relDate, absDate, message, stat: statLine };
  }
  // Fallback: parse the last `--shortstat` summary line. The words in it
  // ("3 files changed, 4 insertions(+)") are gettext msgids, so `LC_ALL=C` is
  // pinned to keep the filter below matching; the primary `--numstat` path above
  // is locale-independent and is what normally answers.
  const statRes = await runGit(
    ["show", "--shortstat", "--oneline", "--no-color", hash],
    { cwd, env: C_LOCALE }
  );
  const shortstatLine =
    statRes.stdout
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => /files? changed|insertion|deletion/.test(l))
      .pop() ?? "";
  return { author, email, relDate, absDate, message, stat: shortstatLine };
}

// `isDirty` remains a light read-only query outside the structured file list.
const BACKGROUND_STATUS_ENV: NodeJS.ProcessEnv = { GIT_OPTIONAL_LOCKS: "0" };

export interface WorkingStatus {
  hasStaged: boolean;
  hasUnstaged: boolean; // includes untracked
  /** Number of porcelain entries that have an index-side change. */
  stagedCount: number;
  /** Number of porcelain entries that have a worktree-side change. */
  unstagedCount: number;
}

/** Reports staged/unstaged state and file counts. */
export async function workingStatus(cwd: string): Promise<WorkingStatus> {
  // Share the porcelain v2 -z parser with the file list. This keeps counts and
  // per-file UI semantics identical for spaces/newlines, renames and entries
  // with both index and working-tree changes.
  return summarizeWorktreeChanges(await getWorktreeChanges(cwd));
}

/** True when the working tree has any staged or unstaged changes. */
export async function isDirty(cwd: string): Promise<boolean> {
  const res = await runGit(
    ["status", "--porcelain"],
    { cwd, env: BACKGROUND_STATUS_ENV }
  );
  return res.stdout.trim().length > 0;
}

/** Returns paths that Git marks as unresolved in the index. */
export async function conflictedFiles(cwd: string): Promise<string[]> {
  // `-z`: the paths are shown to the user and handed back to Git as pathspecs
  // (stage/resolve/restore). Without it a non-ASCII path arrives quoted and
  // octal-escaped and matches nothing, and trimming would eat a leading space.
  const res = await runGit(["diff", "--name-only", "-z", "--diff-filter=U"], { cwd });
  return splitNul(res.stdout);
}

/**
 * In-memory session cache for patch-id lookups. The patch-id of a commit is
 * stable unless the commit itself is rewritten, and a refresh can ask for the
 * same hash multiple times (hover detail + lock check + push guard). Caching
 * avoids repeating the two git calls (`diff-tree` + `patch-id`) per lookup.
 * Keyed by absolute repo root so concurrent worktrees never collide.
 */
const patchIdCache = new Map<string, string | undefined>();

/** Clears the in-memory patch-id cache (used between tests and on demand). */
export function clearPatchIdCache(): void {
  patchIdCache.clear();
  // Both caches derive from the same repository identity. Test repos are
  // created and removed repeatedly, so a root cached for a reused temporary
  // path must not outlive the repository it described.
  clearRepoRootCache();
}

/**
 * Computes a stable patch-id for a commit's diff. The patch-id stays the same
 * across cherry-pick and rebase (as long as the diff is unchanged), so it is a
 * reliable identity for "the same change" even when the commit hash changes.
 * Returns undefined for commits with no diff (e.g. merges).
 *
 * Results are memoized for the current extension session keyed by
 * `<repoRoot>:<hash>`; call `clearPatchIdCache()` to force a fresh computation
 * (tests do this between cases).
 */
export async function patchId(cwd: string, hash: string): Promise<string | undefined> {
  if (!/^[0-9a-f]{40}$/i.test(hash)) {
    throw new Error("patchId: hash must be a full 40-hex commit id");
  }
  const root = (await repoRoot(cwd)) ?? cwd;
  const key = `${root}:${hash}`;
  if (patchIdCache.has(key)) {
    return patchIdCache.get(key);
  }
  // `--root` includes root commits (whose parent-less diff-tree output is
  // otherwise empty); it is harmless on non-root commits. The 40-hex assertion
  // above makes `hash` provably a revision, not an option, so no marker is
  // needed here.
  const diff = await runGit(
    ["diff-tree", "-p", "--no-color", "--root", hash],
    { cwd }
  );
  if (diff.code !== 0 || !diff.stdout.trim()) {
    patchIdCache.set(key, undefined);
    return undefined;
  }
  const res = await runGit(["patch-id", "--stable"], { cwd, input: diff.stdout });
  if (res.code !== 0) {
    patchIdCache.set(key, undefined);
    return undefined;
  }
  const id = res.stdout.trim().split(/\s+/)[0] || undefined;
  patchIdCache.set(key, id);
  return id;
}

/**
 * Upper bound for the diff stream produced while batch-computing patch-ids.
 * At the audit cap (512 commits), 128 MiB is ~256 KiB of diff per commit; larger
 * streams throw instead of letting Git fall back to hundreds of per-commit
 * processes and risking the mutation watchdog.
 */
const PATCH_ID_BATCH_MAX_BUFFER = 128 * 1024 * 1024;

/**
 * Computes patch-ids for many commits in one pass.
 *
 * The per-commit path runs `diff-tree` and `patch-id` separately for every
 * commit. A 512-commit audit would therefore spawn over a thousand Git
 * processes, which is far too slow for the mutation watchdog. `git log
 * --no-walk --stdin` reads the exact requested hashes (no traversal), emits
 * their diffs in the same form as `diff-tree -p --root` (including root
 * commits), and one `patch-id --stable` process maps each diff back to its
 * commit id. Merge and empty commits simply produce no patch-id line, matching
 * the per-commit path's `undefined`.
 *
 * Results join the same session cache as `patchId`. Throws if Git itself fails
 * (including exceeding the output bound) so an audit can report an
 * indeterminate result rather than silently treating every expected patch as
 * absent.
 */
export async function patchIds(
  cwd: string,
  hashes: readonly string[]
): Promise<Map<string, string | undefined>> {
  for (const hash of hashes) {
    if (!/^[0-9a-f]{40}$/i.test(hash)) {
      throw new Error("patchIds: hashes must be full 40-hex commit ids");
    }
  }
  const root = (await repoRoot(cwd)) ?? cwd;
  const wanted = [...new Set(hashes.map((hash) => hash.toLowerCase()))];
  const result = new Map<string, string | undefined>();
  const missing: string[] = [];
  for (const hash of wanted) {
    const key = `${root}:${hash}`;
    if (patchIdCache.has(key)) {
      result.set(hash, patchIdCache.get(key));
    } else {
      missing.push(hash);
    }
  }
  if (missing.length === 0) {
    return result;
  }

  // `--no-walk --stdin` makes the hashes an explicit revision list; without it
  // the batch would walk every ancestor of every hash. `--root` adds the diff
  // of parent-less commits so their patch-id matches `diff-tree --root`.
  // `--no-renames` is essential: `git log` enables rename detection by default
  // (diff.renames), while `diff-tree` does not. Without it, a pure rename yields
  // a different patch-id from the per-commit path, so a persisted lock created
  // through `patchId` would silently fail to match an audited batch.
  const diff = await runGit(
    ["log", "--no-walk", "--stdin", "-p", "--no-color", "--root", "--no-renames"],
    { cwd, input: `${missing.join("\n")}\n`, maxBuffer: PATCH_ID_BATCH_MAX_BUFFER }
  );
  if (diff.code !== 0) {
    throw new Error(`patchIds: git log failed (${diff.stderr.trim() || `exit ${diff.code}`})`);
  }
  const ids = new Map<string, string>();
  if (diff.stdout.trim()) {
    const res = await runGit(["patch-id", "--stable"], {
      cwd,
      input: diff.stdout,
      maxBuffer: 8 * 1024 * 1024,
    });
    if (res.code !== 0) {
      throw new Error(`patchIds: git patch-id failed (${res.stderr.trim() || `exit ${res.code}`})`);
    }
    for (const line of res.stdout.split(/\r?\n/)) {
      const [id, commit] = line.trim().split(/\s+/);
      if (id && commit) {
        ids.set(commit.toLowerCase(), id);
      }
    }
  }
  for (const hash of missing) {
    const id = ids.get(hash);
    patchIdCache.set(`${root}:${hash}`, id);
    result.set(hash, id);
  }
  return result;
}

export type CommitObjectPresence = "commit" | "missing" | "other";

/**
 * Checks many commit objects in one `git cat-file --batch-check` process.
 *
 * Used by the post-rewrite audit for locks that fall outside the complete
 * rewritten segment. Their hashes were not replayed, so their existence proves
 * this rewrite did not drop them; a missing object is inconclusive (it may have
 * been pruned independently) and must be reported as an incomplete audit, never
 * as a confirmed loss. One process regardless of lock count keeps a large lock
 * set away from the mutation watchdog, unlike two `merge-base --is-ancestor`
 * processes per hash.
 *
 * Throws when Git fails or its output does not line up one-for-one with the
 * requested hashes; callers treat that as indeterminate.
 */
export async function commitObjectsPresence(
  cwd: string,
  hashes: readonly string[]
): Promise<Map<string, CommitObjectPresence>> {
  for (const hash of hashes) {
    if (!/^[0-9a-f]{40}$/i.test(hash)) {
      throw new Error("commitObjectsPresence: hashes must be full 40-hex commit ids");
    }
  }
  const wanted = [...new Set(hashes.map((hash) => hash.toLowerCase()))];
  const result = new Map<string, CommitObjectPresence>();
  if (wanted.length === 0) {
    return result;
  }
  const res = await runGit(["cat-file", "--batch-check"], {
    cwd,
    input: `${wanted.join("\n")}\n`,
    maxBuffer: 4 * 1024 * 1024,
  });
  if (res.code !== 0) {
    throw new Error(`commitObjectsPresence: git cat-file failed (${res.stderr.trim() || `exit ${res.code}`})`);
  }
  const lines = res.stdout.split(/\r?\n/).filter((line) => line.length > 0);
  if (lines.length !== wanted.length) {
    throw new Error(
      `commitObjectsPresence: expected ${wanted.length} cat-file lines, got ${lines.length}`
    );
  }
  for (let i = 0; i < wanted.length; i++) {
    const fields = lines[i].trim().split(/\s+/);
    // `<oid> <type> <size>` for a present object, `<input> missing` otherwise.
    const type = fields[1];
    const presence: CommitObjectPresence =
      type === "commit" ? "commit" : type === "missing" ? "missing" : "other";
    result.set(wanted[i], presence);
  }
  return result;
}
