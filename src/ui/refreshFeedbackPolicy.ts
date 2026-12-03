export type RefreshSource = "command" | "webview" | "poll" | "ready";

/**
 * What happened to a manual refresh request.
 *
 * "queued" means the mutation lock was held, so the request only set the
 * deferred flag and the panel has not read the new state yet. Saying "已刷新"
 * in that case is a lie: the next release-path pump is what will repaint.
 */
export type RefreshOutcome = "completed" | "queued";

/** Manual refresh receives visible inline confirmation; automatic traffic stays quiet. */
export function refreshFeedback(source: RefreshSource, outcome: RefreshOutcome = "completed"): string | undefined {
  if (source !== "command" && source !== "webview") return undefined;
  return outcome === "queued" ? "刷新已排队，当前操作完成后会自动更新" : "已刷新";
}
