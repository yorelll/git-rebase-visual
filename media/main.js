(function () {
  const rawVsCode = acquireVsCodeApi();
  // Every webview-to-host message carries an action source. The host records it
  // for diagnostics but only explicit Git-writing actions can raise a paused
  // rebase warning.
  const sourceForAction = (type) => {
    if (["reorder"].includes(type)) return "webview:reorder";
    if (["stageFile", "restoreFile", "stageAllFiles", "discardAllFiles", "unstageAllFiles"].includes(type)) return "webview:worktree-mutation";
    if (["requestDetail", "openDiff", "generateDiff", "bulkGenerateDiff", "openWorktreeDiff", "copyHash", "copyMessage", "copyText"].includes(type)) return "webview:read";
    if (["ready", "refresh"].includes(type)) return "webview:lifecycle";
    return "webview:ui";
  };
  const vscode = {
    postMessage(message) { return rawVsCode.postMessage({ ...message, source: message.source || sourceForAction(message.type) }); },
    getState: () => rawVsCode.getState(),
    setState: (value) => rawVsCode.setState(value),
  };
  const listEl = document.getElementById("list");
  const repositoryBarEl = document.getElementById("repository-bar");
  const repositorySelectEl = document.getElementById("repository-select");
  const bannerEl = document.getElementById("banner");
  const contextEl = document.getElementById("context");
  const contextTextEl = document.getElementById("context-text");
  const inlineToastEl = document.getElementById("inline-toast");
  const changesEl = document.getElementById("changes");
  const menuEl = document.getElementById("menu");
  const tooltipEl = document.getElementById("tooltip");
  const directionEl = document.getElementById("direction");

  let state = { commits: [], rebaseInProgress: false, llmConfigured: false, canonicalOrder: [] };
  // `state.commits` starts as the bootstrap default [], which is indistinguishable
  // from a repo that genuinely has no commits. The host's first refresh awaits a
  // dozen Git calls, so that window is seconds long on a real repo: say "loading",
  // not "no commits", until the first state message actually arrives.
  let stateLoaded = false;
  let drag = null;
  let dragHint = "";
  // Viewport-edge auto-scroll for a pointer reorder. The loop exists only while
  // a drag pointer is inside an edge band; `endDrag`, pointerup/cancel, blur and
  // Escape cancel the frame, so nothing ticks once the session is over.
  let autoScrollFrame = null;
  let autoScrollPoint = null;
  const autoScrollEdge = 44;
  const autoScrollMaxStep = 16;
  // Roving tabindex: exactly one commit row is `tabIndex=0` at a time. This is
  // the row kept as active across list rebuilds; `state.activeHash` remains the
  // host-facing notion of the active commit, so a focused row also sets it.
  let activeRowHash = null;
  let filterText = "";
  let selectedHashes = new Set();
  let selectionAnchor = null;
  // Keyboard pickup is a drag session too: keep its immutable canonical
  // snapshot until Enter/Escape rather than reinterpreting it after refresh.
  let keyboardPickup = null;
  const expandedLockedRuns = new Set();
  let changesMoreOpen = false;
  // Which shape the Changes region paints. `list` is the original flat list;
  // `tree` nests each group by directory. This is local UI state, persisted in
  // `vscode.setState`, never sent to the host.
  let changesViewMode = "list";
  // Collapsed directories, keyed by `repository\0group\0path`. Empty means every
  // directory is expanded, which is also the default for paths nobody has
  // collapsed yet.
  const collapsedChangeDirs = new Set();
  let inlineToastTimer = null;
  let menuRestoreFocus = null;
  let menuClosing = false;
  let menuScrollCloseCount = 0;
  let searchFocus = null;
  let deferredState = null;
  // A primary press inside #changes may still be released over the action it
  // pressed. A state whose changes key moved rebuilds every row in that window,
  // and the browser then cannot deliver a click to the removed button. Hold the
  // newest state until after the click, with pointerup/pointercancel/blur and a
  // 1s timeout as the release points. A drag keeps using `deferredState`: it
  // starts on #list, and its session outranks a pointer hold.
  let pointerDownInChanges = false;
  let pointerDeferredState = null;
  let pointerDeferTimer = null;
  let tipTimer = null;
  let tipHideTimer = null;
  let tipHash = null;
  let tipAnchor = null;
  let tipOverTip = false;
  // After a tooltip that was actually on screen is dismissed, the next hover is
  // almost certainly the user moving down the timeline. Skip the 400ms
  // anti-misfire delay during that window so browsing rows does not pay the
  // delay on every row.
  let tipInstantUntil = 0;
  let isComposingInput = false;

  function announce(message) {
    const live = document.getElementById("live");
    if (live) live.textContent = message;
  }

  // ------------------------------------------------------------ focus identity
  // A 1.5s status poll can resend the same state, and a real one rebuilds
  // `#banner`, `#changes` and `#list` with `innerHTML = ""`. Replacing the
  // focused element drops keyboard focus to <body>: the next Alt+↓ goes
  // nowhere, Ctrl+Space loses the row, and a banner action stops working after
  // one refresh. Capture a *stable identity* before the teardown and re-find
  // the equivalent element afterwards. A node reference is deliberately not
  // used — it points at the removed element. `document.hasFocus()` is the
  // guard: a background webview must never steal focus back from the editor.
  function focusIdentityFor(el) {
    if (!el || el === document.body || el === document.documentElement) return null;
    // The search box owns its own selection restore (captureSearchFocus); do
    // not compete with it here.
    if (el.classList?.contains("commit-search")) return null;
    // Only the `.banner-body` scroll container is focusable now; the outer
    // banner is not. Both map to the same identity so a rebuild can re-find
    // whichever element is currently the tab stop.
    if (el === bannerEl || el.closest?.(".banner-body")) return { kind: "banner" };
    // A collapsed locked run is represented by its focusable <summary>. The
    // hash list is the run's stable identity; the detail rows are rebuilt on
    // every list refresh and a node reference would point at the removed copy.
    const lockedRun = el.closest?.("details.locked-run");
    if (lockedRun && lockedRun.dataset.lockedRun && lockedRun.firstElementChild === el) {
      return { kind: "locked-run", key: lockedRun.dataset.lockedRun };
    }
    const commit = el.closest?.(".commit");
    if (commit?.dataset.hash) return { kind: "commit", hash: commit.dataset.hash };
    const changeRow = el.closest?.(".change-file");
    if (changeRow) {
      const identity = { path: changeRow.dataset.path, group: changeRow.dataset.group };
      if (el === changeRow) return { kind: "change-row", ...identity };
      if (el.dataset?.action) return { kind: "change-action", ...identity, action: el.dataset.action };
      return { kind: "change-row", ...identity };
    }
    // A tree directory row also owns a tab stop. Its identity is the directory
    // path plus the group: the same path can appear once per group, and the
    // row is rebuilt on every poll that changes the file list.
    const dirRow = el.closest?.(".change-dir");
    if (dirRow?.dataset.dirKey) return { kind: "change-dir", path: dirRow.dataset.dirKey, group: dirRow.dataset.group };
    if (el.closest?.("#banner") && el.dataset?.action) return { kind: "banner-action", action: el.dataset.action };
    if (el.dataset?.action) return { kind: "action", action: el.dataset.action };
    return null;
  }
  function captureFocusIdentity() {
    // `hasFocus` reports whether the webview itself is the focused document.
    // When it is false (the user is typing in the editor next door) a poll must
    // not pull focus into the sidebar.
    if (typeof document.hasFocus === "function" && !document.hasFocus()) return null;
    const active = document.activeElement;
    // A row can receive focus without going through the arrow handler (a
    // programmatic focus, or Tab landing on the roving stop). Make it the
    // active row here as well: the rebuild below sets `tabIndex=0` only on the
    // active row, and `focusIfVerified()` rejects a `-1` target, so a stale
    // active hash would drop focus to search after every refresh.
    const focusedRow = active?.closest?.(".commit");
    if (focusedRow?.dataset.hash) activeRowHash = focusedRow.dataset.hash;
    return focusIdentityFor(active);
  }
  function findByData(el, key, value) {
    return [...el.querySelectorAll("[data-" + key + "]")].find((candidate) => candidate.dataset[key] === value) || null;
  }
  function findChangeRow(identity) {
    return [...changesEl.querySelectorAll(".change-file")]
      .find((candidate) => candidate.dataset.path === identity.path && candidate.dataset.group === identity.group) || null;
  }
  // A target can exist and still refuse focus: a Continue button that became
  // `disabled` when the rebase hit a conflict, or a control inside a collapsed
  // `<details>`. `focus()` silently leaves focus on <body> in that case, so the
  // restore path has to reject those targets before calling focus and verify
  // afterwards that the focus actually moved.
  function isFocusableTarget(el) {
    if (!el || typeof el.focus !== "function") return false;
    if (el.disabled === true) return false;
    if (el.closest?.("fieldset[disabled]")) return false;
    if (el.getAttribute?.("tabindex") === "-1") return false;
    if (el.closest?.(".hidden")) return false;
    // A collapsed tree directory hides its group with the `hidden` attribute;
    // an element inside it exists but cannot receive focus.
    if (el.closest?.("[hidden]")) return false;
    const details = el.closest?.("details");
    if (details && !details.open && details.firstElementChild !== el) return false;
    return true;
  }
  function focusIfVerified(target) {
    if (!isFocusableTarget(target)) return false;
    // `preventScroll` keeps a restored row where the user left it; the browser
    // already scrolled it into view when it first received focus.
    target.focus({ preventScroll: true });
    return document.activeElement === target;
  }
  function focusTargetFor(identity) {
    let target = null;
    if (identity.kind === "commit") target = [...listEl.querySelectorAll(".commit")].find((row) => row.dataset.hash === identity.hash) || null;
    else if (identity.kind === "banner") {
      const body = bannerBodyEl();
      target = body && body.hasAttribute("tabindex") ? body : null;
    }
    else if (identity.kind === "banner-action") target = findByData(bannerEl, "action", identity.action);
    else if (identity.kind === "locked-run") {
      const details = [...listEl.querySelectorAll("details.locked-run")].find((candidate) => candidate.dataset.lockedRun === identity.key);
      target = details ? details.firstElementChild : null;
    } else if (identity.kind === "change-row" || identity.kind === "change-action") {
      const row = findChangeRow(identity);
      if (!row) return null;
      target = identity.kind === "change-row" ? row : findByData(row, "action", identity.action);
    } else if (identity.kind === "change-dir") {
      target = [...changesEl.querySelectorAll(".change-dir")]
        .find((candidate) => candidate.dataset.dirKey === identity.path && candidate.dataset.group === identity.group) || null;
    } else if (identity.kind === "action") {
      target = findByData(document, "action", identity.action);
    }
    return isFocusableTarget(target) ? target : null;
  }
  function fallbackFocus(identity) {
    // Prefer the same region: another action in the change row, the banner
    // scroll container, or another banner button. Then the list's search
    // control. Focus is verified for each candidate because existence is not
    // focusability.
    //
    // Destructive banner actions are never fallback targets. A user who just
    // pressed Continue on a conflict banner would otherwise land on `Skip
    // （丢弃 patch）`; a second Enter (or key auto-repeat) could discard the
    // patch. If the banner has no safe, enabled action left, go to search.
    // A vanished locked-run key likewise must not jump to an unrelated run:
    // such a run holds a different commit set and is not the user's context.
    const candidates = [];
    if (identity.kind === "change-action" || identity.kind === "change-row" || identity.kind === "change-dir") {
      if (identity.kind === "change-dir") {
        const dir = focusTargetFor(identity);
        if (dir) candidates.push(dir);
      } else {
        const row = findChangeRow(identity);
        if (row) candidates.push(row, ...row.querySelectorAll("button"));
      }
      candidates.push(changesEl.querySelector(".changes-more > summary"));
    } else if (identity.kind === "banner" || identity.kind === "banner-action") {
      const body = bannerBodyEl();
      candidates.push(body || bannerEl);
      candidates.push(...bannerEl.querySelectorAll("button:not(.danger-btn)"));
    }
    candidates.push(listEl.querySelector(".commit-search"));
    return candidates.find((candidate) => focusIfVerified(candidate)) || null;
  }
  function restoreFocusIdentity(identity) {
    if (!identity) return;
    // `focusIfVerified` covers both "target disappeared" and "target exists but
    // is disabled/hidden inside a closed <details>".
    if (focusIfVerified(focusTargetFor(identity))) return;
    fallbackFocus(identity);
  }
  // utf-8 JSON of the host state. Used to prove that an identical poll is a
  // no-op: rebuilding the same DOM is both wasted work and a live-region churn.
  function stateSignature(value) {
    try { return JSON.stringify(value); } catch { return null; }
  }
  let lastStateSignature = null;

  function short(hash) { return (hash || "").slice(0, 8); }
  function setDragHint(message) { dragHint = message; renderDirection(); }
  function clearDragHint() { dragHint = ""; renderDirection(); }
  // The copy must not claim reordering is available when the conditions that
  // gate a drag say it is not, and must not claim an empty timeline before the
  // first state arrives. Priority: a live drag hint wins, then the pre-state
  // loading copy, then the rebase lock, then an empty timeline (renderList()
  // returns before rendering the search controls, so an empty list must not
  // point at them), then an active filter, then the discovery copy.
  // canStartDrag() gates the drag itself; this copy also has to stay truthful
  // before any state exists, which canStartDrag() never has to consider.
  function directionHint() {
    if (dragHint) return dragHint;
    if (!stateLoaded) return "正在加载 commit…";
    if (state.rebaseInProgress) return "变基进行中 · 重排已禁用";
    if (!(state.commits ?? []).length) return "没有可重排的 commit";
    if (isFilterActive()) return "过滤中无法重排 · 清空搜索后可用 ⋮⋮";
    return "拖动 ⋮⋮ 重排 · Alt+↑↓ 移动一位";
  }
  function renderDirection() {
    // The row sits between #changes and #list and stays in the document flow.
    // Showing it for the first time on pointerdown used to push the whole commit
    // list down, so the row under the cursor changed at the instant the drag
    // started. Keep it resident and swap only its text.
    //
    // The template gives this element role="status" and aria-live="polite". The
    // idle copy is discovery text, not a status update: leaving it live would
    // make endDrag() announce the static copy again, on top of the #live
    // completion announcement, and could announce it on startup too. An explicit
    // aria-live="off" overrides the implicit polite of role="status"; turn it
    // back on only for the duration of a drag, where target changes must speak.
    const live = dragHint ? "polite" : "off";
    if (directionEl.getAttribute("aria-live") !== live) directionEl.setAttribute("aria-live", live);
    // Writing the same text still replaces the text node and mutates the live
    // region; only write when the copy actually changed.
    const next = directionHint();
    if (directionEl.textContent !== next) directionEl.textContent = next;
    directionEl.classList.remove("hidden");
  }

  function captureSearchFocus() {
    const active = document.activeElement;
    if (active && active.classList?.contains("commit-search")) {
      searchFocus = { start: active.selectionStart, end: active.selectionEnd };
    } else searchFocus = null;
  }
  function restoreSearchFocus() {
    if (!searchFocus) return;
    const search = listEl.querySelector(".commit-search");
    if (!search) return;
    search.focus();
    search.setSelectionRange(searchFocus.start ?? search.value.length, searchFocus.end ?? search.value.length);
    searchFocus = null;
  }
  let lastRepositoriesKey = null;
  // A request is not a confirmed switch. The success announcement waits for the
  // host to echo `selectedRepository`; a rejection clears the request instead of
  // announcing a switch that never happened.
  let requestedRepository = null;
  // Last host-confirmed selection: the first state is silent, while a host
  // fallback (for example a removed folder) is still worth announcing.
  let announcedRepository = null;
  // The switcher is shown when there is an actual choice to make: several
  // repositories, or several workspace folders where one resolved and the
  // others did not. Rebuild its options only when the repositories change; a
  // 1.5s poll or a selection echo must not replace the focused native select.
  function renderRepositories() {
    if (!repositoryBarEl || !repositorySelectEl) return;
    const repositories = Array.isArray(state.repositories) ? state.repositories : [];
    const show = repositories.length > 1 || (repositories.length > 0 && (state.workspaceFolderCount || 0) > 1);
    if (!show) {
      repositoryBarEl.classList.add("hidden");
      lastRepositoriesKey = null;
      return;
    }
    repositoryBarEl.classList.remove("hidden");
    const key = JSON.stringify(repositories.map((repo) => [repo.root, repo.label]));
    if (key !== lastRepositoriesKey) {
      const hadFocus = document.activeElement === repositorySelectEl;
      repositorySelectEl.innerHTML = "";
      for (const repo of repositories) {
        const option = document.createElement("option");
        option.value = repo.root;
        option.textContent = repo.label || repo.root;
        option.title = repo.title || repo.root;
        repositorySelectEl.appendChild(option);
      }
      lastRepositoriesKey = key;
      if (hadFocus) repositorySelectEl.focus();
    }
    const selected = state.selectedRepository;
    if (selected && repositories.some((repo) => repo.root === selected) && repositorySelectEl.value !== selected) {
      repositorySelectEl.value = selected;
    }
  }
  function repositoryLabel(root) {
    const repositories = Array.isArray(state.repositories) ? state.repositories : [];
    const found = repositories.find((repo) => repo.root === root);
    return found?.label || root;
  }
  // Speak a selection only when the host's echo confirms it. The change handler
  // posts an intent; this is the point where a switch actually happened (or was
  // replaced by the host's current selection).
  function announceRepositorySelection() {
    const selected = state.selectedRepository;
    if (!selected) return;
    const label = repositoryLabel(selected);
    if (requestedRepository !== null) {
      announce(selected === requestedRepository
        ? `已切换到仓库 ${label}`
        : `切换未完成：当前仓库为 ${label}`);
      requestedRepository = null;
    } else if (announcedRepository !== null && selected !== announcedRepository) {
      announce(`当前仓库已切换为 ${label}`);
    }
    announcedRepository = selected;
  }
  function render() {
    captureSearchFocus();
    // Banner changes and the list rebuild both destroy focus. Capture once here
    // so a focus target in an earlier region survives every later region; the
    // per-region rebuilds also restore on their own for direct calls.
    const focus = captureFocusIdentity();
    renderRepositories(); renderBanner(); renderContext(); renderChanges(); renderList(); restoreSearchFocus();
    restoreFocusIdentity(focus);
  }
  function renderContext() {
    if (!state.branchName) { contextEl.classList.add("hidden"); return; }
    // Keep the stable branch text in a child: the toast is an absolute overlay,
    // not a sibling inserted before the list, so document flow never changes.
    // `upstreamNote` replaces the arrow counts rather than sitting beside them.
    // Showing "↑0 ↓0" next to "cannot compute the range" is the defect this
    // note exists to remove: 0/0 reads as "in sync" and would win.
    const counters = state.upstreamNote
      ? `↑? ↓? · ${state.upstreamNote}`
      : `↑${state.aheadCount || 0} ↓${state.behindCount || 0}`;
    const next = `${state.branchName} · ${state.upstreamRef} · ${counters} · ${state.rangeLabel || ""}`;
    if (contextTextEl.textContent !== next) contextTextEl.textContent = next;
    contextEl.classList.remove("hidden");
  }
  function showInlineToast(message, duration) {
    if (inlineToastTimer) clearTimeout(inlineToastTimer);
    inlineToastEl.textContent = message || "";
    inlineToastEl.classList.remove("hidden");
    inlineToastTimer = setTimeout(() => inlineToastEl.classList.add("hidden"), duration || 2500);
  }

  function button(label, onClick, options = {}) {
    const b = document.createElement("button");
    b.type = "button"; b.className = "btn" + (options.primary ? " primary" : "") + (options.danger ? " danger-btn" : "") + (options.className ? " " + options.className : "");
    // A natively disabled button leaves the tab order and cannot expose why it
    // is inert. Banner amend/new use this mode so they stay reachable and
    // describe themselves, matching the menu's `aria-disabled` pattern.
    const ariaDisabled = !!options.disabled && !!options.ariaDisabled;
    b.textContent = label; b.disabled = !!options.disabled && !ariaDisabled; b.title = options.title || "";
    // An icon-only button's text content is a symbol, so `textContent` is a
    // useless accessible name. `ariaLabel` carries the spoken action; `title`
    // stays the pointer tooltip. Text buttons deliberately do not get one:
    // their visible label is the name, and a title there is extra help text.
    if (options.ariaLabel) b.setAttribute("aria-label", options.ariaLabel);
    // Stable identity for focus restoration across a refresh; the label is
    // localized copy, the action is a fixed key.
    if (options.action) b.dataset.action = options.action;
    if (ariaDisabled) {
      b.setAttribute("aria-disabled", "true");
      b.setAttribute("aria-description", options.disabledReason || "");
      b.addEventListener("click", (event) => {
        event.preventDefault(); event.stopPropagation();
        announce(options.disabledReason || "此操作当前不可用。");
      });
    } else if (!b.disabled) b.onclick = onClick;
    return b;
  }

  // Everything the banner paints, as one comparable string. `renderBanner` is
  // the first region every state message touches and `#banner` is
  // `role="status" aria-live="polite"`, so rebuilding identical content both
  // wastes a frame and makes a screen reader announce the same error every
  // 1.5s. Only a changed key may touch `innerHTML`/`textContent`.
  function bannerRenderKey() {
    if (!state.rebaseInProgress) {
      if (state.error) return `error\u0000${state.error}`;
      if (state.recoveryNotice) return `recovery\u0000${state.recoveryNotice}`;
      return "hidden";
    }
    const stopped = (state.commits ?? []).find((c) => c.hash === state.stoppedAt);
    const isConflict = state.conflictCount > 0;
    const isEditStop = state.pausedReason === "edit" && !!stopped;
    return JSON.stringify([
      "rebase",
      isConflict,
      isConflict ? state.conflictCount : null,
      isConflict ? state.conflictFiles ?? [] : null,
      isEditStop ? stopped.hash : null,
      isEditStop ? stopped.subject : null,
      state.totalSteps ?? null,
      state.completedSteps || 0,
      isEditStop ? state.stagedCount || 0 : null,
      isEditStop ? state.unstagedCount || 0 : null,
      isEditStop ? !!state.hasStaged : null,
    ]);
  }
  let lastBannerKey = null;
  function bannerBodyEl() { return bannerEl.querySelector(".banner-body"); }
  // The banner's diagnostic body is the scroll container, not a natural tab
  // stop. Give it `tabindex="0"` only while it actually overflows
  // (`scrollHeight > clientHeight`), so PageDown can scroll the text; remove it
  // again when the content fits, otherwise every banner steals a Tab press.
  // Re-evaluated after each rebuild and on resize.
  function updateBannerFocusability() {
    const body = bannerBodyEl();
    // A stale tabindex on the outer banner is never useful now that only the
    // body scrolls; clear it in case an older render left one behind.
    if (bannerEl.hasAttribute("tabindex")) bannerEl.removeAttribute("tabindex");
    if (!body) return;
    const scrollable = body.scrollHeight > body.clientHeight;
    if (scrollable) {
      if (body.getAttribute("tabindex") !== "0") body.setAttribute("tabindex", "0");
    } else if (body.hasAttribute("tabindex")) {
      body.removeAttribute("tabindex");
    }
  }

  function renderBanner() {
    const key = bannerRenderKey();
    if (key === lastBannerKey) {
      // Same content: leave the live region and its buttons untouched. Focus
      // inside it therefore survives the poll without any restoration work.
      updateBannerFocusability();
      return;
    }
    lastBannerKey = key;
    const focus = captureFocusIdentity();
    bannerEl.innerHTML = "";
    if (!state.rebaseInProgress) {
      if (state.error) {
        bannerEl.className = "banner error";
        const body = document.createElement("div"); body.className = "banner-body"; body.textContent = state.error;
        bannerEl.appendChild(body);
        bannerEl.classList.remove("hidden");
      }
      else if (state.recoveryNotice) {
        // Persistent, dismissible recovery banner. The commit list stays usable
        // underneath: a stale bookkeeping record must never hide history.
        bannerEl.className = "banner recovery";
        const titleEl = document.createElement("div"); titleEl.className = "banner-title"; titleEl.textContent = "待恢复的改动";
        const textEl = document.createElement("div"); textEl.textContent = state.recoveryNotice;
        const body = document.createElement("div"); body.className = "banner-body"; body.append(titleEl, textEl);
        const footer = document.createElement("div"); footer.className = "banner-footer";
        const actions = document.createElement("div"); actions.className = "banner-actions";
        actions.append(
          button("打开日志", () => vscode.postMessage({ type: "openLogs" }), { action: "open-logs" }),
          button("关闭提示", () => vscode.postMessage({ type: "dismissRecoveryNotice" }), { action: "dismiss-recovery" })
        );
        footer.appendChild(actions);
        bannerEl.append(body, footer);
        bannerEl.classList.remove("hidden");
      }
      else bannerEl.classList.add("hidden");
      updateBannerFocusability();
      restoreFocusIdentity(focus);
      return;
    }
    // `state.commits ?? []` for the same reason as in `renderList`: the
    // `rebaseInProgress` error states from `resolveRange` / `getCommits` carry no
    // commit list. This one is worse than the list throwing: `renderBanner` is
    // the FIRST thing `render()` does, so a throw here happens before any error
    // text is painted and leaves the user looking at an empty banner with no
    // error at all.
    const stopped = (state.commits ?? []).find((c) => c.hash === state.stoppedAt);
    const isConflict = state.conflictCount > 0;
    const isEditStop = state.pausedReason === "edit" && stopped;
    bannerEl.className = "banner rebase" + (isConflict ? " conflict" : "");
    const title = isConflict
      ? `变基暂停：${state.conflictCount} 个文件存在冲突`
      : isEditStop ? `变基停靠 (edit)：${short(stopped.hash)} “${stopped.subject}”` : "变基进行中，等待继续";
    const guidance = isConflict ? `请在编辑器解决并暂存冲突文件：${(state.conflictFiles || []).join("、")}。`
      : isEditStop ? "可修改代码或提交新改动后继续。" : "确认工作区状态后继续或 Abort。";
    const titleEl = document.createElement("div"); titleEl.className = "banner-title"; titleEl.textContent = title;
    const guideEl = document.createElement("div"); guideEl.textContent = guidance;
    const progress = document.createElement("div"); progress.className = "banner-progress";
    progress.textContent = state.totalSteps === undefined ? "进度 unknown（外部 rebase 无法可靠映射）" : `步骤 ${Math.min((state.completedSteps || 0) + 1, state.totalSteps)} / ${state.totalSteps}`;
    const body = document.createElement("div"); body.className = "banner-body"; body.append(titleEl, guideEl, progress);
    const footer = document.createElement("div"); footer.className = "banner-footer";
    if (isEditStop) {
      const editActions = document.createElement("div"); editActions.className = "edit-actions";
      const counts = document.createElement("div"); counts.className = "edit-counts";
      counts.textContent = `在此 commit 上的改动：${state.stagedCount || 0} 个暂存 · ${state.unstagedCount || 0} 个工作区文件`;
      editActions.appendChild(counts);
      const amendLabel = `追加到 ${short(stopped.hash)} (amend)…`;
      editActions.append(
        button(amendLabel, () => vscode.postMessage({ type: "openCompose", mode: "commit", hash: stopped.hash, ai: false, thenEdit: true, editKind: "amend" }), { primary: true, disabled: !state.hasStaged, ariaDisabled: true, action: "amend-commit", title: state.hasStaged ? "编辑 message 后 amend 当前 edit commit" : "请先在 SCM 中暂存改动。", disabledReason: state.hasStaged ? "" : "请先在 SCM 中暂存改动。" }),
        button("新建 commit…", () => vscode.postMessage({ type: "openCompose", mode: "staged", ai: false, thenEdit: false, editKind: "new" }), { disabled: !state.hasStaged, ariaDisabled: true, action: "new-commit", title: state.hasStaged ? "创建新 commit；变基暂停时不调用 AI。" : "请先在 SCM 中暂存改动。", disabledReason: state.hasStaged ? "" : "请先在 SCM 中暂存改动。" })
      );
      footer.appendChild(editActions);
    }
    const actions = document.createElement("div"); actions.className = "banner-actions";
    actions.appendChild(button("Continue", () => vscode.postMessage({ type: "continueRebase" }), { primary: true, disabled: isConflict, action: "continue-rebase", title: isConflict ? `还有 ${state.conflictCount} 个文件未解决；解决并暂存后才能 Continue。` : "" }));
    if (isConflict) actions.appendChild(button("Skip（丢弃 patch）", () => vscode.postMessage({ type: "skipRebase" }), { danger: true, action: "skip-rebase" }));
    actions.appendChild(button("Abort", () => vscode.postMessage({ type: "abortRebase" }), { danger: true, action: "abort-rebase" }));
    footer.appendChild(actions);
    bannerEl.append(body, footer);
    bannerEl.classList.remove("hidden");
    updateBannerFocusability();
    restoreFocusIdentity(focus);
  }

  function changeState(kind) {
    return ({ modify: { mark: "M", label: "已修改" }, add: { mark: "A", label: "已添加" }, delete: { mark: "D", label: "已删除" }, rename: { mark: "R", label: "已重命名" }, untracked: { mark: "U", label: "未跟踪" }, unmerged: { mark: "U", label: "存在冲突" } })[kind] || { mark: "M", label: "已修改" };
  }
  function fileNameAndPath(filePath) {
    // Reuse the tree's separator normalization. The old regexp here matched two
    // literal backslashes, so a Windows-style path kept its separator in the
    // displayed name while the tree split it correctly.
    const segments = changePathSegments(filePath);
    const name = segments.pop() || "";
    return { name, parent: segments.length ? `${segments.join("/")}/` : "" };
  }
  function changeAction(icon, title, onClick) {
    const action = document.createElement("button");
    action.type = "button"; action.className = "btn file-action"; action.textContent = icon;
    action.title = title; action.setAttribute("aria-label", title);
    // Stable focus key; the visible glyph and localized label may change.
    action.dataset.action = title;
    action.addEventListener("pointerdown", (event) => event.stopPropagation());
    action.addEventListener("click", (event) => { event.stopPropagation(); onClick(); });
    return action;
  }
  // The flat row and the tree row must stay behaviourally identical: the same
  // status badge, the same `.file-open` Diff button and the same conditional
  // action set. Only the parent path (`hidePath`) and the indent depth differ.
  function createChangeFileRow(change, side, options = {}) {
    // Deliberately not a tab stop: the row has no keyboard action of its own.
    // `.file-open` and `.file-action` are the real controls, and
    // `.change-file:focus-within` still reveals `.file-actions` while one of
    // them holds focus. A row-level tab stop only added a dead Press of Tab
    // before every file.
    const row = document.createElement("div"); row.className = "change-file";
    // The same path can appear once per group (staged and unstaged), so the
    // focus key is path + group, never the path alone.
    row.dataset.path = change.path; row.dataset.group = side;
    if (options.depth) row.style.setProperty("--change-depth", String(options.depth));
    const kind = side === "staged" ? change.indexKind : change.worktreeKind;
    const visual = changeState(kind);
    const status = document.createElement("span"); status.className = `file-state file-state-${kind || "modify"}`; status.textContent = visual.mark; status.title = visual.label; status.setAttribute("aria-label", visual.label);
    const target = document.createElement("button"); target.type = "button"; target.className = "file-open"; target.title = change.path; target.setAttribute("aria-label", `打开 Diff：${change.path}`); target.dataset.action = "open-diff";
    const pieces = fileNameAndPath(change.path); const name = document.createElement("span"); name.className = "file-name"; name.textContent = pieces.name;
    target.append(name);
    // The tree already expresses the parent directories, so the repeated
    // `.file-path` would spend its width on information already on screen.
    if (!options.hidePath) {
      const parentPath = document.createElement("span"); parentPath.className = "file-path"; parentPath.textContent = pieces.parent;
      target.append(parentPath);
    }
    target.onclick = () => vscode.postMessage({ type: "openWorktreeDiff", path: change.path });
    const actions = document.createElement("span"); actions.className = "file-actions";
    if (side === "unstaged" && !change.conflicted) actions.append(changeAction("+", "暂存此文件", () => vscode.postMessage({ type: "stageFile", path: change.path })));
    if (!change.conflicted && !(side === "unstaged" && kind === "untracked")) {
      actions.append(changeAction("↶", side === "staged" ? "撤销此文件的暂存" : "恢复此文件的工作区改动", () => requestRestore(change, side)));
    } else if (side === "unstaged" && kind === "untracked") {
      actions.append(changeAction("⌫", "删除未跟踪文件", () => requestRestore(change, side)));
    }
    row.append(status, target, actions);
    return row;
  }
  function changePathSegments(filePath) {
    return String(filePath || "").replace(/\\/g, "/").split("/").filter(Boolean);
  }
  // The same relative path in two repositories is not the same directory, so a
  // collapsed row belongs to the repository that owns it. `selectedRepository`
  // is the host's current root (see `repositoryState()`); the empty prefix only
  // covers the first state, before the host has named a repository.
  function collapsedDirKey(side, path) {
    return `${state.selectedRepository || ""}\u0000${side}\u0000${path}`;
  }
  // Build one group's directory tree. Groups are built separately on purpose:
  // the same path can be staged and unstaged at once, and merging those two
  // views would make one row stand for two different states.
  function buildChangeTree(items) {
    const root = { children: [] };
    items.forEach((change) => {
      const segments = changePathSegments(change.path);
      const name = segments.pop() || String(change.path || "");
      let node = root;
      let directory = "";
      segments.forEach((segment) => {
        directory = directory ? `${directory}/${segment}` : segment;
        let child = node.children.find((candidate) => candidate.kind === "dir" && candidate.name === segment);
        if (!child) { child = { kind: "dir", name: segment, path: directory, children: [] }; node.children.push(child); }
        node = child;
      });
      node.children.push({ kind: "file", name, change });
    });
    const sort = (node) => {
      // Directories first, then files, each by name. `changes` arrives in Git's
      // porcelain order, which has no relationship to the tree order the reader
      // expects.
      node.children.sort((left, right) => {
        if (left.kind !== right.kind) return left.kind === "dir" ? -1 : 1;
        return left.name.localeCompare(right.name, undefined, { numeric: true });
      });
      node.children.filter((child) => child.kind === "dir").forEach(sort);
    };
    sort(root);
    return root.children;
  }
  function appendChangeTree(parent, items, side) {
    const renderNodes = (container, nodes, depth, ids) => {
      nodes.forEach((node) => {
        if (node.kind === "file") {
          container.appendChild(createChangeFileRow(node.change, side, { depth, hidePath: true }));
          return;
        }
        const key = collapsedDirKey(side, node.path);
        const expanded = !collapsedChangeDirs.has(key);
        const row = document.createElement("button");
        row.type = "button"; row.className = "change-dir";
        // A native <button> gives Enter/Space for free and is a real tab stop;
        // `aria-expanded` on it describes the group below.
        row.dataset.action = "toggle-change-dir"; row.dataset.group = side; row.dataset.dirKey = node.path;
        row.style.setProperty("--change-depth", String(depth));
        row.title = node.path;
        // The visible text is only the leaf name. The accessible name repeats
        // that leaf name and adds the side + full path, so the staged and
        // working `src` directories are distinguishable to a screen reader
        // without widening the visual row.
        const dirLabel = `${side === "staged" ? "暂存目录" : "工作区目录"} ${node.path}`;
        row.setAttribute("aria-label", dirLabel);
        row.setAttribute("aria-expanded", expanded ? "true" : "false");
        const arrow = document.createElement("span"); arrow.className = "dir-arrow"; arrow.setAttribute("aria-hidden", "true");
        const label = document.createElement("span"); label.className = "dir-name"; label.textContent = node.name;
        row.append(arrow, label);
        // Deliberately not role="tree"/"treeitem": the rows have no roving tree
        // navigation, so claiming that contract would lie to a screen reader.
        // `aria-expanded` + `role="group"` describes exactly what is implemented.
        const children = document.createElement("div");
        children.className = "change-dir-children"; children.id = `change-dir-group-${side}-${ids.next++}`;
        children.setAttribute("role", "group");
        // A role="group" has no name unless one is supplied; give it the same
        // side-qualified name as its controlling button.
        children.setAttribute("aria-label", dirLabel);
        row.setAttribute("aria-controls", children.id);
        children.hidden = !expanded;
        row.addEventListener("click", () => {
          const show = row.getAttribute("aria-expanded") !== "true";
          row.setAttribute("aria-expanded", show ? "true" : "false");
          children.hidden = !show;
          if (show) collapsedChangeDirs.delete(key); else collapsedChangeDirs.add(key);
          persistUi();
        });
        container.append(row, children);
        renderNodes(children, node.children, depth + 1, ids);
      });
    };
    const root = document.createElement("div"); root.className = "change-tree";
    renderNodes(root, buildChangeTree(items), 0, { next: 0 });
    parent.appendChild(root);
  }
  function appendChangeFiles(parent, changes) {
    const staged = changes.filter((change) => change.staged);
    const unstaged = changes.filter((change) => change.unstaged);
    const appendGroup = (title, items, side) => {
      if (!items.length) return;
      const header = document.createElement("div"); header.className = "file-group-header";
      const label = document.createElement("div"); label.className = "file-group-label"; label.textContent = `${title} (${items.length})`; header.appendChild(label);
      const groupActions = document.createElement("span"); groupActions.className = "file-group-actions";
      if (side === "unstaged") {
        groupActions.append(
          changeAction("+", "暂存全部更改", () => vscode.postMessage({ type: "stageAllFiles" })),
          changeAction("↶", "恢复全部更改", () => vscode.postMessage({ type: "discardAllFiles" }))
        );
      } else {
        groupActions.append(
          changeAction("↶", "撤销全部暂存", () => vscode.postMessage({ type: "unstageAllFiles" })),
          changeAction("✦", "AI 生成 message 并提交暂存区", () => vscode.postMessage({ type: "openCompose", mode: "staged", ai: true, thenEdit: false }))
        );
      }
      header.appendChild(groupActions); parent.appendChild(header);
      if (changesViewMode === "tree") appendChangeTree(parent, items, side);
      else items.forEach((change) => parent.appendChild(createChangeFileRow(change, side)));
    };
    appendGroup("Staged Changes", staged, "staged");
    appendGroup("Changes", unstaged, "unstaged");
  }
  function requestRestore(change, side) {
    // The extension host owns the authoritative modal after a fresh porcelain
    // read. Avoid a second webview confirm: it previously made action clicks look
    // inert and could race with a status refresh before the host received them.
    //
    // `side` here is this panel's group key ("staged"/"unstaged"); the host's
    // vocabulary is "staged"/"working" (restoreWorktreeChange). Posting the
    // group key unchanged made the host reject every Changes-side restore with
    // 缺少要恢复的文件状态, so translate at the message boundary rather than
    // teaching the host a second alias.
    const restoreSide = side === "staged" ? "staged" : "working";
    const untracked = restoreSide === "working" && change.worktreeKind === "untracked";
    vscode.postMessage({ type: "restoreFile", path: change.path, side: restoreSide, deleteUntracked: untracked });
  }
  // Everything `renderChanges()` paints. A poll can carry an unrelated field
  // change (undo bookkeeping, presentation counts) while this region is
  // identical; rebuilding it would churn focus and mutations for nothing.
  function changesRenderKey() {
    if (!state.hasStaged && !state.hasUnstaged) return "hidden";
    return JSON.stringify([
      !!state.hasStaged, !!state.hasUnstaged,
      state.stagedCount || 0, state.unstagedCount || 0,
      !!state.llmConfigured, !!state.rebaseInProgress, state.pausedReason ?? null,
      // A repository switch must rebuild even when both repositories happen to
      // have the same changes: the accessible directory names and the
      // repository-scoped collapse keys both derive from this root.
      state.selectedRepository ?? null,
      // The toggle lives outside the host state; including the mode here is
      // what lets the click force a real rebuild instead of being swallowed by
      // the cache. Collapsed directories stay out: their state is DOM-owned,
      // exactly like `changesMoreOpen`.
      changesViewMode,
      // `changesMoreOpen` is not part of the key: it is persisted UI state that
      // the `<details>` element already reflects natively. Including it makes
      // the programmatic `open` write fire a toggle event that changes the key
      // and forces a redundant rebuild on the next poll.
      (state.changes || []).map((change) => [change.path, change.indexKind ?? null, change.worktreeKind ?? null, !!change.staged, !!change.unstaged, !!change.conflicted]),
    ]);
  }
  let lastChangesKey = null;
  function renderChanges() {
    const key = changesRenderKey();
    if (key === lastChangesKey) return;
    lastChangesKey = key;
    changesEl.innerHTML = "";
    if (!state.hasStaged && !state.hasUnstaged) { changesEl.classList.add("hidden"); return; }
    changesEl.classList.remove("hidden");
    const label = document.createElement("div"); label.className = "changes-label";
    label.textContent = `未提交的改动：${[state.hasStaged ? `${state.stagedCount || 0} 个暂存文件` : "", state.hasUnstaged ? `${state.unstagedCount || 0} 个工作区文件` : ""].filter(Boolean).join(" · ")}`;
    changesEl.appendChild(label);
    const atEditStop = state.rebaseInProgress && state.pausedReason === "edit";
    if (!atEditStop && !state.llmConfigured) {
      const hint = document.createElement("div"); hint.className = "changes-hint"; hint.textContent = "配置 LLM 后可生成 AI commit message。";
      changesEl.append(hint, button("打开 LLM 设置", () => vscode.postMessage({ type: "openLlmSettings" }), { action: "open-llm-settings" }));
    }
    // The mode toggle is a sibling of <summary>, not a child of it. A button is
    // valid phrasing content in summary, but nesting one interactive control
    // inside another makes a click both switch the view and open/close the
    // section (and leaves browsers/AT to guess which action was intended). A
    // positioning wrapper lets the button sit on the title row while staying a
    // sibling of the whole <details>.
    const wrap = document.createElement("div"); wrap.className = "changes-more-wrap";
    const more = document.createElement("details"); more.className = "changes-more"; more.open = changesMoreOpen || atEditStop;
    more.addEventListener("toggle", () => { changesMoreOpen = more.open; persistUi(); });
    // This is the only entry to the Changes file list, so the label must say
    // what it shows. "源代码管理" matches the VS Code panel this view mirrors;
    // the tooltip and accessible name repeat the same copy. At an edit stop the
    // summary instead names why that stop listed the files, which is not the
    // same thing as the panel title.
    const summary = document.createElement("summary");
    const moreLabel = atEditStop ? "本次 edit stop 的文件" : "源代码管理";
    summary.textContent = moreLabel; summary.title = moreLabel; summary.setAttribute("aria-label", moreLabel);
    summary.dataset.action = "changes-more"; more.appendChild(summary);
    appendChangeFiles(more, state.changes || []);
    const nextMode = changesViewMode === "tree" ? "list" : "tree";
    const toggleLabel = nextMode === "tree" ? "切换到树状显示" : "切换到列表显示";
    const toggle = document.createElement("button");
    toggle.type = "button"; toggle.className = "changes-view-toggle";
    // Stable focus identity across the rebuild this button itself triggers.
    toggle.dataset.action = "toggle-changes-view";
    toggle.title = toggleLabel; toggle.setAttribute("aria-label", toggleLabel);
    // The icon names the mode the click will produce, not the current one.
    toggle.innerHTML = changesViewIcon(nextMode);
    toggle.addEventListener("click", (event) => { event.stopPropagation(); switchChangesView(); });
    // The toggle comes first in DOM order inside this file-list block, before
    // any directory or file row, so keyboard users reach it before the list
    // content (the optional LLM hint above this block remains earlier). Visually
    // it is pinned to the title row by the wrapper.
    wrap.append(toggle, more);
    changesEl.appendChild(wrap);
  }
  function changesViewIcon(mode) {
    const attrs = 'viewBox="0 0 16 16" width="16" height="16" aria-hidden="true" focusable="false"';
    // Inline SVG keeps the icon on `currentColor`; there is no icon font or
    // dependency to load, and the glyph inherits the themed foreground.
    if (mode === "tree") {
      return `<svg ${attrs}><path fill="none" stroke="currentColor" stroke-width="1.2" d="M4 3v10M4 6.2h4.6M4 11h4.6"/><circle cx="4" cy="3" r="1.5" fill="currentColor"/><circle cx="10" cy="6.2" r="1.5" fill="currentColor"/><circle cx="10" cy="11" r="1.5" fill="currentColor"/></svg>`;
    }
    return `<svg ${attrs}><path fill="none" stroke="currentColor" stroke-width="1.2" d="M2.8 4.2h10.4M2.8 8h10.4M2.8 11.8h10.4"/></svg>`;
  }
  function switchChangesView() {
    // Capture by identity, never by node: `renderChanges()` replaces the button
    // the click was delivered to.
    const focus = captureFocusIdentity();
    changesViewMode = changesViewMode === "tree" ? "list" : "tree";
    persistUi();
    // Unlike a poll, this call happens outside `render()`, so it restores the
    // focus itself.
    renderChanges();
    restoreFocusIdentity(focus);
  }
  function changeButton(text, ctx) {
    return button(text, () => vscode.postMessage({ type: "openCompose", mode: ctx.mode, ai: ctx.ai, thenEdit: false }), { primary: ctx.primary });
  }

  function parseSearch(raw) {
    const query = raw.trim(); if (!query) return [];
    const markers = [...query.matchAll(/(?:^|\s)(author|msg|hash):\s*/gi)];
    if (!markers.length) return query.split(/\s+/).filter(Boolean).map((value) => ({ field: "text", value: value.toLowerCase() }));
    const terms = []; const appendText = (value) => value.trim().split(/\s+/).filter(Boolean).forEach((token) => terms.push({ field: "text", value: token.toLowerCase() }));
    appendText(query.slice(0, markers[0].index));
    markers.forEach((marker, index) => { const field = marker[1].toLowerCase(); const start = marker.index + marker[0].length; const end = index + 1 < markers.length ? markers[index + 1].index : query.length; let value = query.slice(start, end).trim().toLowerCase(); if (!value) { appendText(`${field}:`); return; } if (field === "hash" && /^0x[0-9a-f]+$/i.test(value)) value = value.slice(2); terms.push({ field, value }); });
    return terms;
  }
  function queryMatch(c, raw) {
    return parseSearch(raw).every((term) => {
      if (term.field === "hash") return c.hash.toLowerCase().startsWith(term.value) || c.shortHash.toLowerCase().startsWith(term.value);
      if (term.field === "author") return `${c.author} ${c.authorEmail}`.toLowerCase().includes(term.value);
      if (term.field === "msg") return c.subject.toLowerCase().includes(term.value);
      return [c.shortHash, c.hash, c.subject, c.author, c.authorEmail, c.date].join(" ").toLowerCase().includes(term.value);
    });
  }
  // No `?? []` here on purpose: the only caller is `renderList`, which returns
  // early when `commits` is empty or absent, so `state.commits` is a non-empty
  // array by the time this runs. A guard here would be unreachable.
  function filteredCommits() { return state.commits.filter((c) => queryMatch(c, filterText)); }
  function isFilterActive() { return filterText.trim().length > 0; }
  function commitIsPending(c) { return (state.pendingHashes || []).some((hash) => c.hash.startsWith(hash) || hash.startsWith(c.hash)); }
  function commitIsStopped(c) { return state.pausedReason === "edit" && state.stoppedAt === c.hash; }
  function isUnsafeToCollapse(c) {
    // Pending locked commits remain safe to summarize: the summary states that
    // they will replay, and all reordering remains disabled during a rebase.
    return (state.activeHash && (c.hash.startsWith(state.activeHash) || state.activeHash.startsWith(c.hash))) || commitIsStopped(c) || selectedHashes.has(c.hash);
  }
  function authorIdentity(c) {
    return `${c.author || ""}${c.authorEmail || ""}`.replace(/[^\p{L}\p{N}]/gu, "") || "?";
  }
  function authorLabel(c) {
    const initial = c.authorInitial || "?";
    // In High Contrast, forced colors collapse palette distinctions. Give each
    // distinct same-initial identity its shortest unique text prefix instead of
    // relying on its palette key (or a fixed two-character prefix that can also
    // collide, e.g. Alice/Alicia).
    const visible = state.commits.filter((item) => (item.authorInitial || "?") === initial);
    const identity = authorIdentity(c);
    const identities = [...new Set(visible.map(authorIdentity))];
    if (identities.length <= 1) return initial;
    for (let length = 2; length <= identity.length; length++) {
      const label = identity.slice(0, length);
      if (identities.every((other) => other === identity || !other.startsWith(label))) return label;
    }
    return identity;
  }
  function lockedRunKey(commits) { return commits.map((c) => c.hash).join(":"); }
  function runSummary(commits) {
    const authors = new Map();
    commits.forEach((c) => authors.set(c.author || "未知作者", (authors.get(c.author || "未知作者") || 0) + 1));
    // The visible summary and the accessible name have to tell the same story
    // in the same language. The old compact string mixed English fragments
    // ("3 lock · no push · Sa ×1") with a Chinese aria-label.
    const authorText = [...authors].map(([name, count]) => `${name} ${count}`).join(" / ");
    const pending = commits.some(commitIsPending) ? " · 含待重放 commit" : "";
    return `🔒 ${commits.length} 个已锁定 commit · 不会被推送${authorText ? ` · ${authorText}` : ""}${pending}`;
  }
  function runSummaryAria(commits) {
    const authors = new Map();
    commits.forEach((c) => authors.set(c.author || "未知作者", (authors.get(c.author || "未知作者") || 0) + 1));
    // The compact text carries " · 含待重放 commit" for a not-yet-replayed
    // commit, and the individual row labels already announce 待重放; the run's
    // accessible name must not be the one place that drops the fact.
    const pending = commits.some(commitIsPending) ? "；其中包含尚未重放的 commit" : "";
    return `已锁定 ${commits.length} 个 commit，不会被推送${pending}；${[...authors].map(([name, count]) => `${name} ${count} 个`).join("，")}`;
  }

  // Everything `renderList()` paints, including the local selection/filter/
  // keyboard-pickup state that does not live in the host message. Same key =>
  // no rebuild, so an unrelated poll field cannot drop focus or churn rows.
  function listRenderKey() {
    return JSON.stringify([
      stateLoaded,
      !!state.rebaseInProgress,
      state.pausedReason ?? null,
      state.stoppedAt ?? null,
      state.activeHash ?? null,
      !!state.collapseLockedRuns,
      filterText,
      [...selectedHashes].sort(),
      keyboardPickup ? keyboardPickup.sourceHash : null,
      // `expandedLockedRuns` is DOM-owned like `changesMoreOpen`: a toggle
      // already changed the visible `<details>`, and a later rebuild reads the
      // current set. Keeping it here would force a second rebuild after every
      // programmatic open/close.
      (state.commits ?? []).map((c) => [
        c.hash, c.shortHash, c.subject, c.author, c.authorEmail,
        c.authorInitial ?? null, c.authorColorKey ?? null, c.isCurrentAuthor ?? null,
        c.date, !!c.locked,
      ]),
      state.pendingHashes ?? [],
    ]);
  }
  let lastListKey = null;
  function renderList() {
    const key = listRenderKey();
    if (key === lastListKey) return;
    lastListKey = key;
    // `listEl.innerHTML = ""` removes the focused row on every selection,
    // filter edit and Alt+↓ move. Capture first, re-find the row by data-hash at
    // the end; otherwise the second Alt+↓ of a pair lands on <body>.
    const focus = captureFocusIdentity();
    // Every path that can change whether reordering is available funnels through
    // here: a state message calls render() → renderList(), while filter edits,
    // row selection and the clear-search button call renderList() directly. A
    // single choke point at the top keeps the idle copy truthful after both; it
    // must run before the empty-list early return below.
    renderDirection();
    listEl.innerHTML = "";
    // `#list` is a plain container, not the listbox. The search controls and
    // the two timeline-end labels are siblings of the options, not options
    // themselves; announcing a search input as a child of `role="listbox"` (or
    // counting a label as an item) is the inconsistency N2 reports. The inner
    // `.listbox` only holds options and locked-run groups.
    listEl.removeAttribute("role");
    // A state posted with an `error` and nothing else — no workspace folder, not
    // a git repo, a failed range/compose query — has no `commits` key at all.
    // Rendering order is banner → context → changes → list, so without this the
    // user sees the banner and then a half-rendered panel plus an uncaught
    // `Cannot read properties of undefined`. Coercing here states the truth: we
    // know of no commits, we did not fail to show any.
    const commits = state.commits ?? [];
    const known = new Set(commits.map((c) => c.hash));
    selectedHashes = new Set([...selectedHashes].filter((h) => known.has(h)));
    // Documented exception to the "listbox label counts reachable options"
    // rule: with no commits there are no options to describe, and an empty
    // labelled listbox would announce "0 items" while hiding the reason. The
    // plain `.empty` text is the whole surface in this state.
    if (!commits.length) { const empty = document.createElement("div"); empty.className = "empty"; empty.textContent = "没有可显示的 commit。"; listEl.appendChild(empty); restoreFocusIdentity(focus); return; }
    const visible = filteredCommits();
    const controls = document.createElement("div"); controls.className = "list-controls";
    const search = document.createElement("input"); search.type = "search"; search.className = "commit-search"; search.placeholder = "搜索 hash、message、作者"; search.value = filterText;
    search.setAttribute("aria-label", "过滤 commit；过滤时禁用重排。支持 author:、hash:、msg:；hash:0x 前缀可省略。");
    // IMEs own the input's composing range. Rendering during composition would
    // replace the element and duplicate/corrupt Chinese input, so commit only
    // after compositionend. The input and its selection remain untouched until then.
    let composing = false;
    let compositionFinalValue = null;
    const applySearch = () => {
      filterText = search.value; keyboardPickup = null; persistUi(); renderList();
      const current = listEl.querySelector(".commit-search"); current?.focus();
      current?.setSelectionRange(search.selectionStart || 0, search.selectionEnd || 0);
    };
    search.addEventListener("compositionstart", () => { composing = true; compositionFinalValue = null; });
    search.addEventListener("compositionupdate", () => { /* Do not render while IME composes. */ });
    search.addEventListener("compositionend", () => { composing = false; compositionFinalValue = search.value; applySearch(); });
    search.addEventListener("input", (event) => {
      if (composing || event.isComposing) return;
      // Browsers commonly emit input again after compositionend. Its exact final
      // value was already applied above, so suppress that duplicate only.
      if (compositionFinalValue === search.value) { compositionFinalValue = null; return; }
      compositionFinalValue = null; applySearch();
    });
    // The input and its clear icon share one positioned wrapper: the icon is
    // absolutely placed inside the field's right edge (VS Code's own search box
    // does the same) instead of being a sibling flex item, so it travels with
    // the input at every sidebar width. The DOM order stays input → clear, so
    // the keyboard walk is unchanged.
    // `has-clear` establishes the containing block only while the absolute icon
    // exists: a permanently positioned wrapper changes Chromium's text
    // rasterisation for the rest of the list (measured as a subpixel-AA diff in
    // unrelated scenarios), so the unfiltered field stays static.
    const field = document.createElement("span"); field.className = "search-field" + (filterText ? " has-clear" : "");
    field.appendChild(search);
    controls.appendChild(field);
    const count = document.createElement("span"); count.className = "selection-count"; count.textContent = `${visible.length} / ${state.commits.length}`; controls.appendChild(count);
    // An icon-only button keeps its spoken name in `ariaLabel`/`title`; `×`
    // alone would be read as the literal character by a screen reader. It is
    // appended after the input so Tab reaches it next.
    if (filterText) field.appendChild(button("×", () => { filterText = ""; persistUi(); renderList(); listEl.querySelector(".commit-search")?.focus(); }, { action: "clear-filter", className: "clear-filter", title: "清除搜索", ariaLabel: "清除搜索" }));
    listEl.appendChild(controls);
    const top = document.createElement("div"); top.className = "timeline-end"; top.textContent = "↑ Base / 较早"; listEl.appendChild(top);
    // Options (and collapsed locked-run groups) live in their own listbox.
    // The wrapper is a plain block with no own box: margins still collapse
    // through it exactly as they did through #list, so the rendered geometry
    // is unchanged (proved by the layout probe).
    const listbox = document.createElement("div"); listbox.className = "listbox";
    listbox.setAttribute("role", "listbox");
    // Ctrl+Space multi-select already exists, so the listbox really is
    // multiselectable. Roving tabindex is used instead of
    // `aria-activedescendant`: DOM focus stays on the option itself, which
    // keeps `:focus-visible`, the per-row Alt+↑↓/Space handlers and batch A's
    // focus-by-hash restore working. Adding activedescendant on top would
    // announce the same row twice.
    listbox.setAttribute("aria-multiselectable", "true");
    listEl.appendChild(listbox);
    let pendingMarkerShown = false;
    let i = 0;
    while (i < visible.length) {
      const c = visible[i];
      if (commitIsPending(c) && !pendingMarkerShown) {
        const marker = document.createElement("div"); marker.className = "pending-boundary";
        // The marker is explanatory copy, not an option. Each pending row's
        // own aria-label already says 待重放, so the boundary stays out of the
        // accessibility tree instead of masquerading as a list item.
        marker.setAttribute("role", "presentation"); marker.setAttribute("aria-hidden", "true");
        const pendingCount = visible.slice(i).filter(commitIsPending).length;
        marker.textContent = `↓ 以下 ${pendingCount} 个 commit 待重放，Continue 后 hash 将变化`;
        listbox.appendChild(marker); pendingMarkerShown = true;
      }
      if (c.locked && !isUnsafeToCollapse(c)) {
        let end = i + 1;
        while (end < visible.length && visible[end].locked && !isUnsafeToCollapse(visible[end])) end++;
        if (state.collapseLockedRuns && end - i >= 3) {
          listbox.appendChild(lockedRunRow(visible.slice(i, end)));
          i = end; continue;
        }
      }
      listbox.appendChild(commitRow(c)); i++;
    }
    if (!visible.length) { const empty = document.createElement("div"); empty.className = "empty"; empty.setAttribute("role", "presentation"); empty.setAttribute("aria-hidden", "true"); empty.textContent = "无匹配 · 清空搜索以显示全部 commit。"; listbox.appendChild(empty); }
    const bottom = document.createElement("div"); bottom.className = "timeline-end"; bottom.textContent = "↓ HEAD / 较新"; listEl.appendChild(bottom);
    updateListboxLabel(listbox);
    applyRoving();
    restoreFocusIdentity(focus);
  }

  // ------------------------------------------------------- listbox navigation
  // Roving tabindex helpers. A row inside a closed locked run has no layout
  // box and cannot take focus, so it is excluded from navigation and from the
  // reachable count even though it exists in the DOM.
  function optionRows() { return [...listEl.querySelectorAll(".commit")]; }
  function optionIsReachable(row) {
    const details = row.closest("details.locked-run");
    return !details || details.open;
  }
  function setRovingActive(row, { focus = false } = {}) {
    optionRows().forEach((candidate) => { candidate.tabIndex = candidate === row ? 0 : -1; });
    if (!row) { activeRowHash = null; return; }
    activeRowHash = row.dataset.hash;
    // Focusing a row is also the active-row notion other features use (a
    // locked run containing the active row must stay expanded, and Alt+↑↓ /
    // Space act on the focused row). Keep them in sync, but never touch
    // `selectedHashes`: moving the roving stop is not a selection change.
    state.activeHash = row.dataset.hash;
    if (focus) row.focus();
  }
  // The label's counts describe what is actually reachable in the listbox:
  // "共 N 个" is the repository count, "显示 M 个" is options a screen reader
  // can walk to right now. Collapsed locked runs and the filter are named
  // rather than silently subtracted. Recomputed after a run is expanded or
  // collapsed too, because that changes reachability without a list rebuild.
  function updateListboxLabel(listbox) {
    if (!listbox) return;
    const total = (state.commits ?? []).length;
    const filtered = filteredCommits().length;
    const reachable = [...listbox.querySelectorAll(".commit")].filter(optionIsReachable).length;
    const filterNote = isFilterActive() ? `，过滤后 ${filtered} 个` : "";
    const collapsed = filtered - reachable;
    const collapsedNote = collapsed > 0 ? `，另有 ${collapsed} 个折叠在锁定区（展开后可操作）` : "";
    listbox.setAttribute("aria-label", `Commit 时间轴，共 ${total} 个 commit，显示 ${reachable} 个${filterNote}${collapsedNote}，顶部较早，底部较新`);
    applyOptionPositions(listbox);
  }
  // An option's own accessible name is what a screen reader reads while
  // walking the list; the listbox label is only heard when entering the list.
  // Keeping "第 X 项，共 N 项" in the count of the *whole repository* made
  // collapsed and filtered lists announce positions that do not exist (5
  // reachable options read as "第 4..8 项，共 8 项"). Positions and size are
  // therefore computed from the currently reachable options, and mirrored in
  // aria-posinset/aria-setsize for ATs that use those properties instead of
  // the label text.
  function applyOptionPositions(listbox) {
    if (!listbox) return;
    const options = [...listbox.querySelectorAll(".commit")].filter(optionIsReachable);
    const size = options.length;
    options.forEach((row, index) => {
      row.setAttribute("aria-posinset", String(index + 1));
      row.setAttribute("aria-setsize", String(size));
      if (row.__grvOptionLabel) row.setAttribute("aria-label", `第 ${index + 1} 项，共 ${size} 项，${row.__grvOptionLabel}`);
    });
  }
  // After every rebuild exactly one option carries tabIndex=0. Prefer the row
  // that held the roving stop, then the host's active commit, then the first
  // reachable option.
  //
  // The fallback row is only a focus stop, not a user/host active commit:
  // writing it into `state.activeHash` made `isUnsafeToCollapse()` protect a
  // locked run merely because it contained the first option, so a filtered
  // list stopped collapsing. Only `setRovingActive()` (focus, arrow, click,
  // Alt+↑↓) promotes a row to `state.activeHash`.
  function applyRoving() {
    const rows = optionRows();
    const active = rows.find((row) => row.dataset.hash === activeRowHash && optionIsReachable(row))
      || rows.find((row) => row.dataset.hash === state.activeHash && optionIsReachable(row))
      || rows.find(optionIsReachable)
      || null;
    rows.forEach((row) => { row.tabIndex = row === active ? 0 : -1; });
    activeRowHash = active ? active.dataset.hash : null;
  }
  function moveActiveOption(key) {
    const rows = optionRows().filter(optionIsReachable);
    if (!rows.length) return;
    let index = rows.indexOf(document.activeElement);
    if (index < 0) index = rows.findIndex((row) => row.dataset.hash === activeRowHash);
    if (index < 0) index = 0;
    const next = key === "Home" ? 0
      : key === "End" ? rows.length - 1
      : key === "ArrowUp" ? Math.max(0, index - 1)
      : Math.min(rows.length - 1, index + 1);
    setRovingActive(rows[next], { focus: true });
  }
  // Tab can land on the roving stop without a keydown on the row. Sync the
  // active row then, so a following refresh restores focus to it.
  listEl.addEventListener("focusin", (event) => {
    const row = event.target?.closest?.(".commit");
    if (row && row.tabIndex !== 0) setRovingActive(row);
  });

  function lockedRunRow(commits) {
    const key = lockedRunKey(commits); const details = document.createElement("details"); details.className = "locked-run"; details.open = expandedLockedRuns.has(key);
    // A `<details>` inside `role="listbox"` must not be a nameless group. The
    // label repeats the run's commit count and author breakdown so entering
    // the run is intelligible without expanding it first.
    details.setAttribute("role", "group");
    details.setAttribute("aria-label", runSummaryAria(commits));
    // Stable identity for the focusable <summary> across list rebuilds.
    details.dataset.lockedRun = key;
    details.addEventListener("toggle", () => {
      if (details.open) expandedLockedRuns.add(key); else expandedLockedRuns.delete(key);
      persistUi();
      const listbox = details.closest('[role="listbox"]');
      // Expanding makes the run's options reachable, so the announced count and
      // the Tab stop have to follow without waiting for the next rebuild. The
      // first option becomes the roving stop; collapsing a run that held it
      // falls back to the next reachable option.
      if (details.open) {
        const first = details.querySelector(".commit");
        if (first) setRovingActive(first);
      } else {
        // A user who just collapsed this run is no longer "active" on a row
        // inside it. Leaving that hash in place would make the next render
        // treat the run as protected and reopen the fold.
        const containsActive = [...details.querySelectorAll(".commit")]
          .some((row) => row.dataset.hash === state.activeHash);
        if (containsActive) state.activeHash = undefined;
        applyRoving();
      }
      updateListboxLabel(listbox);
    });
    const summary = document.createElement("summary"); summary.textContent = runSummary(commits); summary.title = runSummaryAria(commits);
    summary.setAttribute("aria-label", `${runSummaryAria(commits)}；拖入上半部插入 run 前，拖入下半部插入 run 后`);
    summary.addEventListener("dragover", (event) => { if (!drag || drag.filter || state.rebaseInProgress) return; event.preventDefault(); const after = isAfter(event, summary); clearDropMarkers(); details.classList.toggle("drop-before", !after); details.classList.toggle("drop-after", after); setDragHint(`将 ${short(drag.sourceHash)} 移动到锁定区 ${after ? "之后" : "之前"}`); });
    summary.addEventListener("dragleave", () => details.classList.remove("drop-before", "drop-after"));
    summary.addEventListener("drop", (event) => {
      if (!drag || drag.filter || state.rebaseInProgress) return;
      event.preventDefault();
      const after = isAfter(event, summary);
      details.classList.remove("drop-before", "drop-after");
      completeDrag({ anchorHash: after ? commits.at(-1).hash : commits[0].hash, after });
    });
    details.appendChild(summary); commits.forEach((c) => details.appendChild(commitRow(c))); return details;
  }

  function commitRow(c) {
    const row = document.createElement("div"); const pending = commitIsPending(c); const stopped = commitIsStopped(c); const selected = selectedHashes.has(c.hash);
    row.className = `commit${c.locked ? " locked" : ""}${pending ? " pending" : ""}${stopped ? " stopped" : ""}${selected ? " selected" : ""}${keyboardPickup?.sourceHash === c.hash ? " keyboard-pickup" : ""}`;
    // `tabIndex` is assigned by applyRoving(): exactly one row is 0.
    row.dataset.hash = c.hash; row.setAttribute("role", "option"); row.setAttribute("aria-selected", String(selected));
    // The position/size prefix is added by applyOptionPositions() from the
    // reachable set (a whole-repository count lies whenever a locked run is
    // folded or a filter hides rows). The immutable tail is kept on the node
    // so expand/collapse can regenerate the name without rebuilding rows.
    row.__grvOptionLabel = `${c.subject}，${short(c.hash)}，${c.author}${c.locked ? "，已锁定" : ""}${pending ? "，待重放" : ""}${stopped ? "，变基停靠于此" : ""}。选择后可按 Alt+上/下 移动一位。`;
    row.setAttribute("aria-label", row.__grvOptionLabel);
    const grip = document.createElement("span"); grip.className = "grip"; grip.textContent = "⋮⋮"; grip.title = isFilterActive() ? "过滤中无法重排，请先清空搜索。" : c.locked ? "已锁定的 commit 不能拖动。" : "拖拽重排；顶部较早，底部较新"; grip.setAttribute("aria-hidden", "true"); grip.draggable = !state.rebaseInProgress && !isFilterActive() && !c.locked;
    const authorDotLabel = authorLabel(c);
    const dot = document.createElement("span"); dot.className = `dot author-${c.authorColorKey || "0"}${authorDotLabel.length > 1 ? " author-label-two" : ""}`; dot.textContent = authorDotLabel; dot.title = `${c.author} <${c.authorEmail || "unknown"}>${c.isCurrentAuthor === false ? "（非当前作者）" : c.isCurrentAuthor === "unknown" ? "（当前作者未知）" : "（当前作者）"}`;
    const content = document.createElement("div"); content.className = "commit-content";
    const subject = document.createElement("span"); subject.className = "subject"; subject.textContent = c.subject;
    const meta = document.createElement("span"); meta.className = "commit-meta"; meta.textContent = `${short(c.hash)}${pending ? "*（待重放）" : ""} · ${c.author} · ${c.date}`; content.append(subject, meta);
    row.append(grip, dot, content);
    if (c.locked) { const lock = document.createElement("span"); lock.className = "lock-icon"; lock.textContent = "🔒"; lock.title = "已锁定：不可拖动、删除或追加。"; row.appendChild(lock); }
    if (stopped) { const badge = document.createElement("span"); badge.className = "stopped-badge"; badge.textContent = "⏸ 停在此"; row.appendChild(badge); }

    function canStartDrag() { return !state.rebaseInProgress && !isFilterActive() && !c.locked; }
    function startDrag(pointerId) {
      if (!canStartDrag()) return false;
      drag = { sourceHash: c.hash, revision: state.canonicalRevision, canonicalOrder: [...state.canonicalOrder], filter: isFilterActive(), pointerId };
      row.classList.add("dragging"); hideTooltip(); setDragHint(`正在移动 ${short(c.hash)}；顶部为较早，底部为较新`); return true;
    }
    grip.addEventListener("pointerdown", (event) => {
      if (!startDrag(event.pointerId)) return;
      event.preventDefault(); grip.setPointerCapture?.(event.pointerId);
      announce(`已开始移动 ${short(c.hash)}；移动到目标上方或下方后松开。`);
    });
    grip.addEventListener("pointermove", (event) => {
      if (!drag || drag.pointerId !== event.pointerId) return;
      trackAutoScroll(event.clientX, event.clientY);
      paintDragTarget(dragTargetAt(event.clientX, event.clientY));
    });
    grip.addEventListener("pointerup", (event) => {
      if (!drag || drag.pointerId !== event.pointerId) return;
      stopAutoScroll();
      const target = dragTargetAt(event.clientX, event.clientY);
      if (target) completeDrag({ anchorHash: target.hash, after: target.after });
      else endDrag();
    });
    grip.addEventListener("pointercancel", (event) => { if (drag?.pointerId === event.pointerId) endDrag(); });
    grip.addEventListener("dragstart", (event) => {
      if (!canStartDrag()) { event.preventDefault(); return; }
      startDrag(undefined); event.dataTransfer.effectAllowed = "move"; event.dataTransfer.setData("text/plain", c.hash); event.dataTransfer.setData("application/x-git-rebase-visual", JSON.stringify({ sourceHash: c.hash, revision: state.canonicalRevision }));
    });
    grip.addEventListener("dragend", () => { row.classList.remove("dragging"); endDrag(); });
    row.addEventListener("dragover", (event) => { if (!drag || isFilterActive() || state.rebaseInProgress) return; event.preventDefault(); clearDropMarkers(); const after = isAfter(event, row); row.classList.add(after ? "drop-after" : "drop-before"); setDragHint(`将 ${short(drag.sourceHash)} 移动到 ${short(c.hash)} ${after ? "之后" : "之前"}`); });
    row.addEventListener("drop", (event) => {
      if (!drag || isFilterActive() || state.rebaseInProgress || drag.sourceHash === c.hash) return;
      event.preventDefault();
      completeDrag({ anchorHash: c.hash, after: isAfter(event, row) });
    });
    row.addEventListener("contextmenu", (event) => {
      event.preventDefault();
      // `selectContextTarget` rebuilds the list, so `row` is a detached node
      // afterwards. Remember the stable identity and let `openMenu` re-find the
      // live row rather than storing the removed node for focus restoration.
      const focus = { kind: "commit", hash: c.hash };
      selectContextTarget(c);
      openMenu(event.clientX, event.clientY, c, focus);
    });
    row.addEventListener("click", (event) => selectRow(event, c));
    row.addEventListener("keydown", (event) => rowKeydown(event, c));
    row.addEventListener("mouseenter", () => scheduleTooltip(c, row)); row.addEventListener("mouseleave", cancelTooltip);
    return row;
  }
  function selectRow(event, c) {
    if (event.target.closest(".grip")) return;
    // A normal click establishes only the active/focused commit. It deliberately
    // leaves multi-selection empty, so ordinary right-click operations always
    // target the row under the pointer rather than a stale selection.
    if (event.ctrlKey || event.metaKey) {
      selectedHashes.has(c.hash) ? selectedHashes.delete(c.hash) : selectedHashes.add(c.hash);
      selectionAnchor = c.hash;
    } else {
      selectedHashes.clear();
      selectionAnchor = c.hash;
    }
    state.activeHash = c.hash;
    // A pointer click selects the row even when the browser did not move DOM
    // focus (a synthetic click, or a click on a child that suppresses it). Make
    // that row the roving stop too, so the next arrow press starts from it.
    activeRowHash = c.hash;
    renderList();
  }
  function selectContextTarget(c) {
    // A context menu is either for the existing selection containing its target
    // or for that one target. Do this before menu construction so destructive
    // batch actions can never refer to rows unrelated to the pointer.
    if (!selectedHashes.has(c.hash)) {
      selectedHashes.clear();
      selectionAnchor = c.hash;
    }
    state.activeHash = c.hash;
    activeRowHash = c.hash;
    renderList();
  }
  function clearSelection(event) {
    if (event.target.closest(".commit") || event.target.closest(".list-controls")) return;
    if (selectedHashes.size) { selectedHashes.clear(); selectionAnchor = null; renderList(); }
  }
  function rowKeydown(event, c) {
    if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) {
      event.preventDefault();
      // The rebuild inside `selectContextTarget` replaces this row node. Its
      // rect would still describe the old element and restoring focus to it
      // drops focus to <body>; use the stable hash identity and the live row.
      const focus = { kind: "commit", hash: c.hash };
      selectContextTarget(c);
      const liveRow = [...listEl.querySelectorAll(".commit")].find((row) => row.dataset.hash === c.hash) || event.currentTarget;
      const r = liveRow.getBoundingClientRect();
      openMenu(r.left + 8, r.bottom, c, focus, { instant: true });
      return;
    }
    if ((event.ctrlKey || event.metaKey) && event.key === " ") { event.preventDefault(); selectRow({ ctrlKey: true, target: event.currentTarget }, c); return; }
    // Roving tabindex navigation. Distinct from Alt+↑↓ (reorder) and from
    // Ctrl+Space (selection): arrows only move the focus/active row. These
    // stay available during a rebase or a filter, where reordering is refused,
    // because browsing a long list must not depend on those modes.
    if (!event.altKey && !event.ctrlKey && !event.metaKey && ["ArrowUp", "ArrowDown", "Home", "End"].includes(event.key)) {
      event.preventDefault();
      moveActiveOption(event.key);
      return;
    }
    if (event.altKey && (event.key === "ArrowUp" || event.key === "ArrowDown")) {
      event.preventDefault();
      if (state.rebaseInProgress || isFilterActive() || c.locked) {
        announce(state.rebaseInProgress ? "变基进行中，不能重排。" : isFilterActive() ? "过滤中无法重排，请先清空搜索。" : "已锁定的 commit 不能移动。"); return;
      }
      // Alt arrows construct a one-step intent from the key event's immutable
      // snapshot. A refresh that follows cannot change what this key meant.
      selectedHashes.clear(); selectionAnchor = c.hash; state.activeHash = c.hash; activeRowHash = c.hash;
      const session = { sourceHash: c.hash, revision: state.canonicalRevision, canonicalOrder: [...state.canonicalOrder] };
      const sourceAt = session.canonicalOrder.indexOf(c.hash); const direction = event.key === "ArrowUp" ? -1 : 1; const anchor = session.canonicalOrder[sourceAt + direction];
      if (!anchor) { announce(`已在${direction < 0 ? "最早" : "最新"}位置，不能继续移动。`); renderList(); return; }
      announce(`将 ${short(c.hash)} 移动一位；等待宿主确认。`);
      postReorderFromSession(session, anchor, direction > 0); renderList(); return;
    }
    if (state.rebaseInProgress || isFilterActive() || c.locked) return;
    if (event.key === " ") {
      event.preventDefault();
      keyboardPickup = keyboardPickup
        ? null
        : { sourceHash: c.hash, revision: state.canonicalRevision, canonicalOrder: [...state.canonicalOrder] };
      announce(keyboardPickup ? `已拾取 ${short(c.hash)}；使用箭头选择位置，Enter 放下。` : "已取消移动。");
      renderList();
      return;
    }
    if (!keyboardPickup) return;
    if (event.key === "Escape") {
      event.preventDefault();
      keyboardPickup = null;
      renderList();
      return;
    }
    if (event.key === "Enter" && keyboardPickup.sourceHash !== c.hash) {
      event.preventDefault();
      const session = keyboardPickup;
      keyboardPickup = null;
      postReorderFromSession(session, c.hash, false);
      renderList();
    }
  }
  function isAfter(event, target) { const r = target.getBoundingClientRect(); return event.clientY > r.top + r.height / 2; }
  function clearDropMarkers() { document.querySelectorAll(".commit.drop-before,.commit.drop-after,.locked-run.drop-before,.locked-run.drop-after").forEach((el) => el.classList.remove("drop-before", "drop-after")); }
  // Host state application shared by the live message handler and the pointer
  // hold. The signature guard is what makes an identical 1.5s poll a no-op.
  function applyStateMessage(next) {
    const signature = stateSignature(next);
    if (signature !== null && signature === lastStateSignature) {
      // A poll can repeat the identical frame while the local select shows a
      // requested-but-not-yet-accepted switch (for example a busy rejection).
      // The selection is DOM-local state, so reconcile it even when the rest of
      // the frame is unchanged.
      state = next;
      renderRepositories();
      announceRepositorySelection();
      return;
    }
    lastStateSignature = signature;
    state = next;
    render();
    announceRepositorySelection();
  }
  function applyPointerDeferredState() {
    if (!pointerDeferredState) return;
    const next = pointerDeferredState;
    pointerDeferredState = null;
    // A drag session outranks a pointer hold; hand the newest state to the
    // existing deferred-refresh path so its revision guard is preserved.
    if (drag) { deferredState = next; return; }
    applyStateMessage(next);
  }
  function flushPointerHold() {
    if (pointerDeferTimer) { clearTimeout(pointerDeferTimer); pointerDeferTimer = null; }
    pointerDownInChanges = false;
    applyPointerDeferredState();
  }
  function schedulePointerHoldTimeout() {
    if (pointerDeferTimer) return;
    // The fallback still applies the newest state within 1s, then ends the
    // hold so a lost release cannot delay every later poll indefinitely.
    pointerDeferTimer = setTimeout(() => {
      pointerDeferTimer = null;
      pointerDownInChanges = false;
      applyPointerDeferredState();
    }, 1000);
  }
  function applyDeferredState() {
    if (!deferredState) return;
    state = deferredState;
    lastStateSignature = stateSignature(state);
    deferredState = null;
    render();
    announceRepositorySelection();
  }
  function requestAutoScrollFrame() {
    return typeof window.requestAnimationFrame === "function"
      ? window.requestAnimationFrame(autoScrollStep)
      : setTimeout(autoScrollStep, 16);
  }
  function cancelAutoScrollFrame(frame) {
    if (typeof window.cancelAnimationFrame === "function") window.cancelAnimationFrame(frame);
    else clearTimeout(frame);
  }
  /** Pixels this frame: proportional to how far into the 44px edge band it is. */
  function autoScrollVelocity(clientY) {
    const height = window.innerHeight || document.documentElement.clientHeight || 0;
    if (!height) return 0;
    const edge = Math.min(autoScrollEdge, height / 2);
    if (clientY < edge) return -Math.ceil(((edge - clientY) / edge) * autoScrollMaxStep);
    if (clientY > height - edge) return Math.ceil(((clientY - (height - edge)) / edge) * autoScrollMaxStep);
    return 0;
  }
  function stopAutoScroll() {
    if (autoScrollFrame !== null) cancelAutoScrollFrame(autoScrollFrame);
    autoScrollFrame = null;
    autoScrollPoint = null;
  }
  /** The row under the pointer, recomputed after every auto-scroll step too. */
  function dragTargetAt(clientX, clientY) {
    const target = document.elementFromPoint(clientX, clientY)?.closest(".commit");
    if (!target || !drag) return undefined;
    const hash = target.dataset.hash;
    if (!hash || hash === drag.sourceHash) return undefined;
    const rect = target.getBoundingClientRect();
    return { row: target, hash, after: clientY > rect.top + rect.height / 2 };
  }
  function paintDragTarget(target) {
    clearDropMarkers();
    if (!target || !drag) return;
    target.row.classList.add(target.after ? "drop-after" : "drop-before");
    setDragHint(`将 ${short(drag.sourceHash)} 移动到 ${short(target.hash)} ${target.after ? "之后" : "之前"}`);
  }
  function autoScrollStep() {
    autoScrollFrame = null;
    if (!drag || !autoScrollPoint) return;
    const step = autoScrollVelocity(autoScrollPoint.y);
    if (!step) { autoScrollPoint = null; return; }
    window.scrollBy(0, step);
    // The pointer itself did not move but the row under it did.
    paintDragTarget(dragTargetAt(autoScrollPoint.x, autoScrollPoint.y));
    autoScrollFrame = requestAutoScrollFrame();
  }
  /** Arms/maintains the loop; leaving the band cancels it instead of idling. */
  function trackAutoScroll(clientX, clientY) {
    if (!drag) { stopAutoScroll(); return; }
    autoScrollPoint = { x: clientX, y: clientY };
    if (!autoScrollVelocity(clientY)) {
      if (autoScrollFrame !== null) cancelAutoScrollFrame(autoScrollFrame);
      autoScrollFrame = null;
      return;
    }
    if (autoScrollFrame === null) autoScrollFrame = requestAutoScrollFrame();
  }

  function endDrag(clear = true, applyDeferred = true) {
    stopAutoScroll();
    document.querySelectorAll(".commit.dragging").forEach((row) => row.classList.remove("dragging"));
    drag = null;
    clearDropMarkers();
    if (clear) clearDragHint();
    if (applyDeferred) applyDeferredState();
  }
  function postReorderFromSession(session, anchorHash, after) {
    if (!session || !session.sourceHash || !Array.isArray(session.canonicalOrder)) return false;
    const order = [...session.canonicalOrder];
    const sourceAt = order.indexOf(session.sourceHash);
    const anchorAt = order.indexOf(anchorHash);
    if (sourceAt < 0 || anchorAt < 0 || session.sourceHash === anchorHash) return false;
    order.splice(sourceAt, 1);
    const destination = order.indexOf(anchorHash);
    order.splice(destination + (after ? 1 : 0), 0, session.sourceHash);
    vscode.postMessage({
      type: "reorder",
      sourceHash: session.sourceHash,
      anchorHash,
      placement: after ? "after" : "before",
      revision: session.revision,
      order,
    });
    return true;
  }
  function completeDrag(target) {
    const session = drag;
    // Build and post the intent before applying any deferred refresh. The host
    // validates this original revision/order and rejects an expired session.
    const posted = target && postReorderFromSession(session, target.anchorHash, target.after);
    const source = session?.sourceHash;
    endDrag(true, false);
    if (posted) announce(`将 ${short(source)} 移动到 ${short(target.anchorHash)} ${target.after ? "之后" : "之前"}；等待确认。`);
    applyDeferredState();
  }

  function selectedMultiple() { return selectedHashes.size >= 2; }
  function selectedHashesAreContiguous() {
    if (selectedHashes.size < 2) return true;
    const indexes = state.canonicalOrder
      .map((hash, index) => selectedHashes.has(hash) ? index : -1)
      .filter((index) => index >= 0);
    return indexes.length === selectedHashes.size &&
      indexes.at(-1) - indexes[0] + 1 === selectedHashes.size;
  }
  function menuItem(item) {
    const el = document.createElement("button"); el.type = "button"; el.className = "item" + (item.disabled ? " disabled" : "") + (item.danger ? " danger" : ""); el.setAttribute("role", "menuitem"); el.tabIndex = -1;
    // The label is the only shrinkable child (see `.menu .item .menu-label`), so
    // a narrow sidebar truncates it instead of pushing the menu and its shortcut
    // past the viewport edge. Keep the full action as the accessible name: the
    // visible text may become "AI 生成 messa…", the spoken name must not.
    el.setAttribute("aria-label", item.label);
    el.innerHTML = `<span class="menu-icon" aria-hidden="true">${item.icon || ""}</span><span class="menu-label">${item.label}</span>${item.shortcut ? `<kbd>${item.shortcut}</kbd>` : ""}`;
    // A native `disabled` menu item cannot be focused, so `menuButtons()`
    // skipped it and both the keyboard cycle and `aria-description` were
    // unreachable. `aria-disabled` keeps the item in the focus cycle (the
    // canonical pattern for menus) while still describing why it is inert; the
    // activation handler refuses to run the action and speaks the reason.
    if (item.disabled) {
      el.setAttribute("aria-disabled", "true");
      // The visible label can be ellipsised at narrow widths, and a disabled item
      // cannot be activated to reveal its full name. Keep both the action and the
      // reason in the pointer tooltip; `aria-label` stays the action and
      // `aria-description` stays the reason for AT.
      el.title = item.disabledReason ? `${item.label} — ${item.disabledReason}` : item.label;
      el.setAttribute("aria-description", item.disabledReason || "");
      el.addEventListener("click", (event) => {
        // Keep the menu (and any batch selection it represents) intact; this
        // is an explanation, not a command.
        event.preventDefault(); event.stopPropagation();
        announce(item.disabledReason || "此操作当前不可用。");
      });
    } else {
      // A pointer tooltip carries the untruncated action when the label clips.
      el.title = item.label;
      el.onclick = () => { closeMenu(); item.action(); };
    }
    return el;
  }
  function sep() { const el = document.createElement("div"); el.className = "sep"; el.setAttribute("role", "separator"); return el; }
  function group(text) { const el = document.createElement("div"); el.className = "menu-group-label"; el.textContent = text; return el; }
  // Disabled items are focus stops too: arrow navigation must land on them so
  // their reason is reachable with the keyboard and from a screen reader.
  function menuButtons() { return [...menuEl.querySelectorAll("button.item")]; }
  function focusMenu(index) { const buttons = menuButtons(); if (!buttons.length) return; const next = (index + buttons.length) % buttons.length; buttons.forEach((b, i) => b.tabIndex = i === next ? 0 : -1); buttons[next].focus(); }
  // Opening a menu must not start on an inert item: the batch menu's first
  // entries are disabled single-commit actions, and focusing one put the
  // initial highlight somewhere the base menu never shows it. Disabled items
  // stay in the arrow cycle (focusMenu above does not filter); only the
  // initial choice skips them, falling back to the first item when every item
  // is disabled.
  function focusMenuInitial() {
    const buttons = menuButtons();
    if (!buttons.length) return;
    const firstEnabled = buttons.findIndex((button) => button.getAttribute("aria-disabled") !== "true");
    focusMenu(firstEnabled < 0 ? 0 : firstEnabled);
  }
  function openMenu(x, y, c, origin, options = {}) {
    hideTooltip();
    // Store an identity, not a node: the list may have been rebuilt between the
    // key/pointer event and this call. An Element origin (legacy callers) is
    // converted to its stable identity here.
    menuRestoreFocus = origin && origin.kind ? origin : focusIdentityFor(origin || document.activeElement);
    menuEl.innerHTML = "";
    const multi = selectedMultiple(); const count = selectedHashes.size;
    const header = document.createElement("div"); header.className = "menu-header"; header.textContent = multi ? `已选择 ${count} 个 commit` : `${short(c.hash)} · ${c.subject}`; menuEl.append(header, sep());
    if (multi) {
      menuEl.append(group("变基与编辑"));
      const disabledReason = `已选择 ${count} 个 commit；此操作只支持单一 commit。`;
      menuEl.append(
        menuItem({ icon: "◫", label: "打开变更…", disabled: true, disabledReason }),
        menuItem({ icon: "✎", label: "编辑 message…", disabled: true, disabledReason }),
        menuItem({ icon: "⏸", label: "停靠在此 (edit)", disabled: true, disabledReason }),
        menuItem({ icon: "⌑", label: "合并到上一个 (squash)", disabled: true, disabledReason: "已选择多个 commit；不支持批量 squash，以避免跨越隐藏提交或合并语义不明确。" }),
        menuItem({ icon: "⌑", label: "合并到上一个，丢弃 message (fixup)", disabled: true, disabledReason })
      );
      menuEl.append(sep(), group("代码回退"),
        menuItem({ icon: "↩", label: "代码回退至工作区", disabled: true, disabledReason }),
        menuItem({ icon: "↩", label: "代码回退至暂存区", disabled: true, disabledReason })
      );
      const contiguous = selectedHashesAreContiguous();
      menuEl.append(sep(), group("查看"), menuItem({ icon: "▤", label: "生成 Diff…", disabled: !contiguous, disabledReason: "仅支持连续 commit；请取消未连续选择或使用单项 Diff。", action: () => vscode.postMessage({ type: "bulkGenerateDiff", hashes: [...selectedHashes], revision: state.canonicalRevision }) }), sep(), group("保护"), menuItem({ icon: "🔒", label: "批量锁定 commit", action: () => vscode.postMessage({ type: "bulkLock", hashes: [...selectedHashes] }) }), sep(), group("危险操作"), menuItem({ icon: "⌫", label: "批量删除 commit", danger: true, action: () => vscode.postMessage({ type: "bulkDrop", hashes: [...selectedHashes] }) }));
    } else {
      menuEl.append(group("查看"));
      menuEl.append(menuItem({ icon: "⧉", label: "复制 hash", action: () => send("copyHash", c) }), menuItem({ icon: "⧉", label: "复制 message", action: () => send("copyMessage", c) }), menuItem({ icon: "◫", label: "打开变更…", action: () => send("openDiff", c) }), menuItem({ icon: "▤", label: "生成 Diff…", action: () => vscode.postMessage({ type: "generateDiff", hash: c.hash, revision: state.canonicalRevision }) }), sep(), group("变基与编辑"));
      menuEl.append(menuItem({ icon: "✎", label: "编辑 message…", shortcut: "Enter", action: () => sendCompose(c, false) }), menuItem({ icon: "✦", label: "AI 生成 message…", disabled: !state.llmConfigured || state.rebaseInProgress, disabledReason: state.rebaseInProgress ? "变基进行中；如需 AI message，请先暂存改动并使用暂存区的 ✦" : "请先配置 LLM。", action: () => sendCompose(c, true) }), menuItem({ icon: "⧉", label: "追加暂存区", disabled: c.locked || !state.hasStaged || state.rebaseInProgress, disabledReason: c.locked ? "目标已锁定。" : !state.hasStaged ? "暂存区为空。" : "变基进行中。", action: () => send("appendStaged", c) }));
      const position = state.commits.indexOf(c); const predecessor = state.commits[position - 1]; const blocked = position <= 0 || c.locked || predecessor?.locked || state.rebaseInProgress;
      const reason = position <= 0 ? "第一个 commit 不能合并到前驱。" : c.locked || predecessor?.locked ? "当前 commit 或前驱已锁定。" : state.rebaseInProgress ? "变基进行中。" : "";
      menuEl.append(menuItem({ icon: "⌑", label: "合并到上一个 (squash)", disabled: blocked, disabledReason: reason, action: () => send("squash", c) }), menuItem({ icon: "⌑", label: "合并到上一个，丢弃 message (fixup)", disabled: blocked, disabledReason: reason, action: () => send("fixup", c) }), menuItem({ icon: "⏸", label: "停靠在此 (edit)", action: () => send("rebaseTo", c) }), sep(), group("代码回退"), menuItem({ icon: "↩", label: "代码回退至工作区", disabled: c.locked || state.rebaseInProgress, disabledReason: c.locked ? "目标已锁定。" : "变基进行中。", action: () => send("revertToWorktree", c) }), menuItem({ icon: "↩", label: "代码回退至暂存区", disabled: c.locked || state.rebaseInProgress, disabledReason: c.locked ? "目标已锁定。" : "变基进行中。", action: () => send("revertToIndex", c) }), sep(), group("保护"), menuItem(c.locked ? { icon: "🔓", label: "解除锁定", action: () => send("unlock", c) } : { icon: "🔒", label: "锁定 commit", action: () => send("lock", c) }), sep(), group("危险操作"), menuItem({ icon: "⌫", label: "删除 commit (drop)", shortcut: "Delete", danger: true, disabled: c.locked, disabledReason: c.locked ? "目标已锁定。" : "", action: () => send("drop", c) }));
    }
    // `data-instant` has to be written while the menu is still hidden: CSS reads
    // it when the reveal below starts the entrance animation. Keyboard menus
    // skip that animation because the keypress already supplied the feedback.
    if (options.instant) menuEl.dataset.instant = "true"; else delete menuEl.dataset.instant;
    menuEl.classList.remove("hidden");
    const mw = menuEl.offsetWidth; const mh = menuEl.offsetHeight;
    const left = Math.max(4, Math.min(x, window.innerWidth - mw - 4));
    const top = Math.max(4, Math.min(y, window.innerHeight - mh - 4));
    menuEl.style.left = left + "px"; menuEl.style.top = top + "px";
    // Grow from the actual trigger point, not the menu's own centre, so the
    // scale-up visibly originates where the user clicked.
    menuEl.style.setProperty("--grv-origin", `${Math.max(0, x - left)}px ${Math.max(0, y - top)}px`);
    menuEl.onkeydown = (event) => { const buttons = menuButtons(); const index = buttons.indexOf(document.activeElement); if (event.key === "ArrowDown") { event.preventDefault(); focusMenu(index + 1); } else if (event.key === "ArrowUp") { event.preventDefault(); focusMenu(index - 1); } else if (event.key === "Home") { event.preventDefault(); focusMenu(0); } else if (event.key === "End") { event.preventDefault(); focusMenu(buttons.length - 1); } else if (event.key === "Escape") { event.preventDefault(); closeMenu(); } }; focusMenuInitial();
  }
  function sendCompose(c, ai) { vscode.postMessage({ type: "openCompose", mode: "commit", hash: c.hash, ai, thenEdit: false }); }
  function send(type, c) { vscode.postMessage({ type, hash: c.hash }); }
  function closeMenu(options = {}) {
    if (menuEl.classList.contains("hidden")) return;
    menuClosing = true; menuEl.classList.add("hidden"); menuEl.innerHTML = "";
    const restore = menuRestoreFocus; menuRestoreFocus = null;
    // Escape and choosing an item return to the trigger. A click elsewhere,
    // scroll or resize must not pull focus back and steal it from the new
    // target the user just interacted with.
    if (options.restoreFocus !== false) restoreFocusIdentity(restore);
    menuClosing = false;
  }
  document.addEventListener("click", (event) => { if (!menuEl.contains(event.target)) closeMenu({ restoreFocus: false }); clearSelection(event); }); document.addEventListener("contextmenu", (event) => { if (!event.target.closest(".commit")) { closeMenu({ restoreFocus: false }); clearSelection(event); } });
  // Scroll can only close the DOM menu. It deliberately neither calls
  // postMessage nor persistUi; __grvUiTrace exposes that invariant to tests.
  // Scrolling *inside* the capped menu must not close it: keyboard focus moves
  // the item into view and emits a scroll event on the menu itself.
  document.addEventListener("scroll", (event) => { if (menuEl.contains(event.target)) return; menuScrollCloseCount++; closeMenu({ restoreFocus: false }); }, true); window.addEventListener("resize", () => { closeMenu({ restoreFocus: false }); updateBannerFocusability(); });

  // Commit detail belongs to the sidebar: a hover opens a floating tooltip over
  // the adjacent timeline area. It is dismissed as soon as the pointer leaves
  // the row (with a short grace so moving onto the tooltip keeps it open).
  function scheduleTooltip(c, row) { if (tipTimer) clearTimeout(tipTimer); if (tipHideTimer) clearTimeout(tipHideTimer); tipHash = c.hash; tipAnchor = row; const instant = Date.now() < tipInstantUntil; tipTimer = setTimeout(() => vscode.postMessage({ type: "requestDetail", hash: c.hash }), instant ? 0 : 400); }
  function cancelTooltip() { if (tipTimer) clearTimeout(tipTimer); if (tipHideTimer) clearTimeout(tipHideTimer); tipHideTimer = setTimeout(() => { if (!tipOverTip) hideTooltip(); }, 200); }
  function hideTooltip() {
    // `hideTooltip()` has three callers: leaving a shown tooltip, the 200ms
    // grace callback after a hover that never reached 400ms, and `openMenu()`.
    // Only the first means a tooltip was actually on screen and the user is
    // likely walking down the list; arming from the other two made the first
    // hover after a menu open (or a quick pass) skip the anti-misfire delay.
    // Check the DOM state here rather than adding an `arm` flag to every call
    // site: one condition, no chance for a caller to pass the wrong mode.
    const wasVisible = !tooltipEl.classList.contains("hidden");
    tooltipEl.classList.add("hidden");
    tipHash = null;
    tipAnchor = null;
    if (wasVisible) tipInstantUntil = Date.now() + 800;
  }
  function compactStat(stat) { const match = (stat || "").match(/(\d+) files? changed(?:, (\d+) insertions?\(\+\))?(?:, (\d+) deletions?\(-\))?/); return match ? `${match[1]} file${match[1] === "1" ? "" : "s"}${match[2] ? ` · +${match[2]}` : ""}${match[3] ? ` −${match[3]}` : ""}` : stat; }
  function showDetail(d) {
    if (d.hash !== tipHash || !tipAnchor) return; tooltipEl.innerHTML = "";
    const top = document.createElement("div"); top.className = "tip-top"; const meta = document.createElement("div"); meta.className = "tip-meta"; meta.textContent = `${d.author} · ${d.relDate} · ${d.absDate}`;
    const actions = document.createElement("div"); actions.className = "tip-actions"; actions.append(
      button("⧉", () => vscode.postMessage({ type: "copyText", text: d.message }), { title: "复制完整 message", ariaLabel: "复制完整 message" }),
      button("◫", () => vscode.postMessage({ type: "openDiff", hash: d.hash }), { title: "打开变更", ariaLabel: "打开变更" })
    ); top.append(meta, actions);
    const stat = document.createElement("div"); stat.className = "tip-stat"; stat.textContent = `${short(d.hash)} · ${compactStat(d.stat)}`;
    const msg = document.createElement("pre"); msg.className = "tip-msg"; msg.textContent = d.message; tooltipEl.append(top, stat, msg);
    // As with the menu, the flag must be on the element before it is revealed.
    tooltipEl.dataset.instant = Date.now() < tipInstantUntil ? "true" : "false";
    tooltipEl.classList.remove("hidden");
    const r = tipAnchor.getBoundingClientRect(); const tw = tooltipEl.offsetWidth; const th = tooltipEl.offsetHeight;
    let topPos = r.bottom + 4; const above = topPos + th > window.innerHeight - 4;
    if (above) topPos = Math.max(4, r.top - th - 4);
    tooltipEl.style.left = Math.max(4, Math.min(r.left, window.innerWidth - tw - 4)) + "px"; tooltipEl.style.top = topPos + "px";
    // The pop-in must originate from the edge facing its row: the top edge when
    // the tooltip hangs below the row, the bottom edge when it flips above it.
    tooltipEl.style.setProperty("--grv-origin", above ? "left bottom" : "left top");
  }
  tooltipEl.addEventListener("mouseenter", () => { tipOverTip = true; }); tooltipEl.addEventListener("mouseleave", () => { tipOverTip = false; hideTooltip(); });

  function persistUi() { vscode.setState({ filterText, changesMoreOpen, expandedLockedRuns: [...expandedLockedRuns], changesViewMode, collapsedChangeDirs: [...collapsedChangeDirs] }); }
  function restoreUi() {
    const saved = vscode.getState(); if (!saved) return;
    filterText = typeof saved.filterText === "string" ? saved.filterText : "";
    changesMoreOpen = !!saved.changesMoreOpen;
    (saved.expandedLockedRuns || []).forEach((key) => expandedLockedRuns.add(key));
    changesViewMode = saved.changesViewMode === "tree" ? "tree" : "list";
    (saved.collapsedChangeDirs || []).forEach((key) => collapsedChangeDirs.add(key));
  }
  // Commands must never steal IME input or normal typing in editable controls.
  document.addEventListener("compositionstart", () => { isComposingInput = true; }, true);
  document.addEventListener("compositionend", () => { isComposingInput = false; }, true);
  document.addEventListener("keydown", (event) => {
    // Escape ends the viewport-edge loop even if the pointer is still parked in
    // the band; the drag itself keeps its existing cancel semantics.
    if (event.key === "Escape") stopAutoScroll();
    const target = event.target;
    const editable = target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement || target?.isContentEditable;
    if (isComposingInput || event.isComposing || editable) {
      if (event.key === " " || event.key === "ArrowUp" || event.key === "ArrowDown" || event.key === "Enter" || (event.altKey && (event.key === "ArrowUp" || event.key === "ArrowDown"))) event.stopPropagation();
    }
  }, true);
  // A primary press inside the changes region holds the next refresh until the
  // click has been delivered. `pointerup` flushes on a 0ms timer: the browser
  // dispatches `click` synchronously after pointerup/mouseup, in the same task,
  // so a synchronous render here would recreate the very node the click needs.
  // `pointercancel` and window `blur` have no click to wait for.
  changesEl.addEventListener("pointerdown", (event) => {
    if (event.button !== 0 || event.isPrimary === false) return;
    pointerDownInChanges = true;
    schedulePointerHoldTimeout();
  }, true);
  window.addEventListener("pointerup", () => { stopAutoScroll(); if (pointerDownInChanges) setTimeout(flushPointerHold, 0); }, true);
  window.addEventListener("pointercancel", () => { stopAutoScroll(); flushPointerHold(); }, true);
  window.addEventListener("blur", () => { stopAutoScroll(); flushPointerHold(); });
  repositorySelectEl?.addEventListener("change", () => {
    const root = repositorySelectEl.value;
    if (!root) return;
    // Intent only. The host may reject the switch (a mutation owns the lock) or
    // map it to a different repository (the folder disappeared); the echo in
    // `applyStateMessage` decides what is announced.
    requestedRepository = root;
    vscode.postMessage({ type: "selectRepository", root });
  });
  window.addEventListener("message", (event) => {
    const m = event.data;
    if (m.type === "state") {
      // Any state message proves the host's first refresh finished, even when it
      // is deferred behind a drag session. recoveryNotice is not a state: it only
      // merges one field into whatever we already had.
      stateLoaded = true;
      // A refresh must not destroy a native or pointer drag session. It is
      // applied after the shared session ends, preserving its revision guard.
      if (drag) { deferredState = m; return; }
      // A row pressed inside #changes owns the DOM until it is released: the
      // browser has not dispatched the click yet, and replacing the button now
      // would turn that click into a no-op. Keep only the newest state.
      if (pointerDownInChanges) { pointerDeferredState = m; schedulePointerHoldTimeout(); return; }
      // The 1.5s status poll usually resends the same state. Rebuilding the
      // same DOM would churn the aria-live regions for no reason; skip the
      // whole render when nothing the webview consumes has changed.
      applyStateMessage(m);
    } else if (m.type === "recoveryNotice") {
      // Dismissal applied without a full refresh, so a drag session in progress
      // is never disturbed by hiding the banner.
      state = { ...state, recoveryNotice: m.recoveryNotice };
      lastStateSignature = stateSignature(state);
      renderBanner();
    } else if (m.type === "detail") showDetail(m);
    else if (m.type === "inlineToast") showInlineToast(m.message, m.duration);
    else if (m.type === "selectionRejected") {
      // No switch happened: clear the request and put the native control back on
      // the host's selection immediately instead of waiting for the next 1.5 s
      // poll. The visible `inlineToast` that accompanies this message is itself a
      // polite live region, so it is the single announcement; copying the same
      // text into `#live` would make a screen reader speak it twice.
      requestedRepository = null;
      renderRepositories();
    }
    else if (m.type === "closeMenu") closeMenu({ restoreFocus: false });
  });
  // Expose only a narrow trace hook for non-browser regression harnesses. It is
  // deliberately read-only and proves scroll closes menu without postMessage/state mutation.
  window.__grvUiTrace = () => ({
    menuScrollCloseCount,
    menuClosing,
    dragging: !!drag,
    autoScrolling: autoScrollFrame !== null,
    deferredRefresh: !!deferredState,
    filterText,
    selectedHashes: [...selectedHashes],
    activeHash: state.activeHash,
  });
  restoreUi(); renderDirection(); vscode.postMessage({ type: "ready" });
})();
