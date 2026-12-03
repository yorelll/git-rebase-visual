import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import test from "node:test";
import { JSDOM } from "jsdom";

const root = path.resolve(__dirname, "..");
const mainSource = fs.readFileSync(path.join(root, "media", "main.js"), "utf8");
const hash = (letter: string) => letter.repeat(40);
const a = hash("a");
const b = hash("b");
const c = hash("c");
const d = hash("d");
const e = hash("e");
const f = hash("f");
const g = hash("g");

interface Harness {
  dom: JSDOM;
  messages: any[];
  postState(state: Record<string, unknown>): void;
  row(id: string): HTMLElement;
  /** The last value the webview persisted through `vscode.setState`. */
  uiState(): Record<string, unknown> | undefined;
  close(): void;
}

function state(commits: string[], revision: number): Record<string, unknown> {
  return {
    type: "state",
    canonicalRevision: revision,
    canonicalOrder: commits,
    commits: commits.map((commit, index) => ({
      hash: commit,
      shortHash: commit.slice(0, 8),
      subject: `commit-${index + 1}`,
      author: `Author ${index + 1}`,
      authorEmail: `author-${index + 1}@example.test`,
      authorInitial: "A",
      authorColorKey: String(index),
      date: "today",
      locked: false,
    })),
    rebaseInProgress: false,
    llmConfigured: true,
    hasStaged: false,
    hasUnstaged: false,
    changes: [],
  };
}

function createHarness(persistedState?: Record<string, unknown>): Harness {
  // Keep the fixture's element order identical to the real template
  // (src/ui/rebaseViewProvider.ts): #changes → #direction → #list. An older
  // fixture put #list first, so it could not catch a regression that moved
  // #direction below or inside the list — the very shift this row exists to
  // prevent.
  const dom = new JSDOM(`<!doctype html><body>
    <div id="repository-bar" class="hidden"><label for="repository-select">仓库</label><select id="repository-select" aria-label="选择 Git 仓库"></select></div>
    <div id="banner"></div><div id="context"></div>
    <span id="context-text"></span><div id="inline-toast"></div>
    <div id="changes"></div><div id="direction" class="hidden"></div><div id="list"></div>
    <div id="menu" class="hidden"></div><div id="tooltip" class="hidden"></div><div id="live"></div>
  </body>`, { runScripts: "outside-only", url: "https://webview.test/" });
  const messages: any[] = [];
  const { window } = dom;
  // Persisted UI state is a real survival path (view mode, collapsed dirs), so
  // the harness keeps it instead of discarding every setState call.
  let uiState = persistedState;
  Object.defineProperty(window, "acquireVsCodeApi", {
    value: () => ({
      postMessage: (message: unknown) => { messages.push(message); return true; },
      getState: () => uiState,
      setState: (value: Record<string, unknown>) => { uiState = JSON.parse(JSON.stringify(value)); },
    }),
  });
  Object.defineProperty(window, "confirm", { value: () => true });
  Object.defineProperty(window.document, "elementFromPoint", {
    configurable: true,
    value: () => null,
  });
  window.eval(mainSource);
  messages.length = 0; // Ignore ready.
  return {
    dom,
    messages,
    postState(next) {
      window.dispatchEvent(new window.MessageEvent("message", { data: next }));
    },
    row(id) {
      const row = window.document.querySelector(`.commit[data-hash="${id}"]`);
      assert.ok(row, `commit row ${id} exists`);
      return row as HTMLElement;
    },
    uiState() { return uiState; },
    close() { window.close(); },
  };
}

function mouseEvent(window: Window & typeof globalThis, type: string, init: Record<string, unknown> = {}): MouseEvent {
  const { dataTransfer, ...mouseInit } = init;
  const event = new window.MouseEvent(type, { bubbles: true, cancelable: true, ...mouseInit });
  if (dataTransfer) Object.defineProperty(event, "dataTransfer", { value: dataTransfer });
  return event;
}

function pointerEvent(window: Window & typeof globalThis, type: string, init: Record<string, unknown> = {}): Event {
  const event = new window.Event(type, { bubbles: true, cancelable: true }) as Event & Record<string, unknown>;
  Object.assign(event, { pointerId: 1, clientX: 5, clientY: 5, ...init });
  return event;
}

test("actual webview pointer and native drop preserve the original session across a routine same-revision refresh", () => {
  const view = createHarness();
  try {
    view.postState(state([a, b, c], 7));
    const sourceGrip = view.row(c).querySelector(".grip") as HTMLElement;
    const target = view.row(a);
    Object.defineProperty(view.dom.window.document, "elementFromPoint", { configurable: true, value: () => target });
    Object.defineProperty(target, "getBoundingClientRect", { configurable: true, value: () => ({ top: 10, height: 20 }) });

    sourceGrip.dispatchEvent(pointerEvent(view.dom.window, "pointerdown", { pointerId: 4, clientY: 0 }));
    // A routine status refresh now preserves canonical revision. The same drag is
    // valid; external history changes would carry a different revision instead.
    view.postState(state([a, b, c], 7));
    sourceGrip.dispatchEvent(pointerEvent(view.dom.window, "pointerup", { pointerId: 4, clientY: 0 }));

    const pointerPayload = JSON.parse(JSON.stringify(view.messages.filter((message) => message.type === "reorder").map((message) => ({
      sourceHash: message.sourceHash,
      anchorHash: message.anchorHash,
      placement: message.placement,
      revision: message.revision,
      order: message.order,
    }))));
    assert.deepEqual(pointerPayload, [{ sourceHash: c, anchorHash: a, placement: "before", revision: 7, order: [c, a, b] }]);
    assert.equal(view.dom.window.__grvUiTrace().deferredRefresh, false);

    view.messages.length = 0;
    view.postState(state([a, b, c], 11));
    const nativeSourceGrip = view.row(c).querySelector(".grip") as HTMLElement;
    nativeSourceGrip.dispatchEvent(mouseEvent(view.dom.window, "dragstart", { dataTransfer: { effectAllowed: "", setData() {} } }));
    view.postState(state([a, b, c], 11));
    const nativeTarget = view.row(a);
    Object.defineProperty(nativeTarget, "getBoundingClientRect", { configurable: true, value: () => ({ top: 10, height: 20 }) });
    nativeTarget.dispatchEvent(mouseEvent(view.dom.window, "drop", { clientY: 0 }));
    const nativePayload = JSON.parse(JSON.stringify(view.messages.filter((message) => message.type === "reorder").map((message) => ({ revision: message.revision, order: message.order }))));
    assert.deepEqual(nativePayload, [{ revision: 11, order: [c, a, b] }]);
  } finally {
    view.close();
  }
});

/**
 * `#direction` sits between #changes and #list and stays in the document flow.
 * The old implementation hid the row at idle and un-hid it on the first
 * pointerdown, which pushed the whole commit list down ~24px exactly when the
 * drag began — moving the row under the cursor and changing what
 * elementFromPoint resolved to. The row must be resident from ready onward, and
 * only its text may change between idle, dragging, and idle again.
 *
 * The fixture deliberately gives the row class="hidden", which is stricter than
 * the real template: src/ui/rebaseViewProvider.ts renders #direction without
 * `hidden`. Keeping the stricter initial state forces this test to prove which
 * code makes the row visible rather than passing on the template's own markup;
 * it is not evidence that the real first frame hides the row.
 */
test("actual webview keeps the direction row resident across the drag lifecycle", () => {
  const view = createHarness();
  try {
    const doc = view.dom.window.document;
    const direction = doc.getElementById("direction")!;
    const list = doc.getElementById("list")!;
    // Document order is load-bearing: a regression that moved #direction below
    // (or inside) #list would reintroduce a shift at drag start while every
    // behavioural assertion below still passed.
    assert.equal(direction.nextElementSibling, list, "#direction is the immediate previous sibling of #list");
    assert.equal(direction.classList.contains("hidden"), false, "the row is visible after ready");
    // At ready no state has arrived yet. The bootstrap default is commits: [],
    // which must not be mistaken for a genuinely empty timeline: show a neutral
    // one-line loading copy, never "", which would collapse the row's height and
    // move the list again when the first state lands.
    const beforeState = direction.textContent ?? "";
    assert.match(beforeState, /正在加载 commit/, "startup copy says loading, not 'no commits'");
    assert.equal(beforeState.length > 0, true, "the loading copy is not empty, so the row height stays constant");
    assert.equal(direction.getAttribute("aria-live"), "off", "the idle discovery copy is silent");

    view.postState(state([a, b, c], 7));
    assert.match(direction.textContent ?? "", /Alt\+↑↓/, "the first state switches from loading to the static drag hint");
    assert.doesNotMatch(direction.textContent ?? "", /正在加载 commit/, "the loading copy is gone once state arrived");
    assert.equal(direction.getAttribute("aria-live"), "off", "the static hint stays out of the live region");

    const sourceGrip = view.row(c).querySelector(".grip") as HTMLElement;
    const target = view.row(a);
    Object.defineProperty(doc, "elementFromPoint", { configurable: true, value: () => target });
    Object.defineProperty(target, "getBoundingClientRect", { configurable: true, value: () => ({ top: 10, height: 20 }) });

    sourceGrip.dispatchEvent(pointerEvent(view.dom.window, "pointerdown", { pointerId: 4, clientY: 0 }));
    assert.equal(direction.classList.contains("hidden"), false, "pointerdown never toggles the row's visibility");
    assert.match(direction.textContent ?? "", /正在移动/, "pointerdown swaps in the live grab hint");
    assert.doesNotMatch(direction.textContent ?? "", /Alt\+↑↓/, "the static hint is replaced while dragging");
    assert.equal(direction.getAttribute("aria-live"), "polite", "drag changes must still be announced");

    sourceGrip.dispatchEvent(pointerEvent(view.dom.window, "pointermove", { pointerId: 4, clientY: 0 }));
    assert.equal(direction.classList.contains("hidden"), false, "pointermove keeps the row resident");
    assert.match(direction.textContent ?? "", /移动到/, "pointermove shows the live insertion target");
    assert.equal(direction.getAttribute("aria-live"), "polite", "the insertion target is announced while dragging");

    // Back to no hit target so pointerup takes the endDrag path rather than
    // posting a reorder; the visible regression is the hint, not the payload.
    Object.defineProperty(doc, "elementFromPoint", { configurable: true, value: () => null });
    sourceGrip.dispatchEvent(pointerEvent(view.dom.window, "pointerup", { pointerId: 4, clientY: 0 }));
    assert.equal(direction.classList.contains("hidden"), false, "drag end keeps the row resident instead of re-hiding it");
    assert.match(direction.textContent ?? "", /Alt\+↑↓/, "drag end restores the static hint");
    assert.equal(direction.getAttribute("aria-live"), "off", "returning to idle silences the row; #live owns the completion announcement");
  } finally {
    view.close();
  }
});

test("the direction row states why reordering is unavailable instead of promising it", () => {
  const view = createHarness();
  try {
    const doc = view.dom.window.document;
    const direction = () => doc.getElementById("direction")!;

    view.postState(state([], 1));
    assert.match(direction().textContent ?? "", /没有可重排的 commit/, "an empty timeline has nothing to drag");

    view.postState(state([a, b, c], 2));
    assert.match(direction().textContent ?? "", /拖动 ⋮⋮ 重排/, "a draggable timeline gets the actionable hint");

    // applySearch() only calls renderList(), not render(). The hint must still
    // refresh, so renderDirection() has to hang off the list render.
    const search = view.row(a).closest("#list")!.querySelector(".commit-search") as HTMLInputElement;
    search.value = "no-such-commit";
    search.dispatchEvent(new view.dom.window.Event("input", { bubbles: true }));
    assert.match(direction().textContent ?? "", /过滤中无法重排/, "an active filter stops claiming drag is available");
    assert.equal(direction().getAttribute("aria-live"), "off", "the unavailable copy is not a live announcement");

    const clear = doc.querySelector<HTMLButtonElement>('#list button[data-action="clear-filter"]');
    assert.ok(clear, "the filter renders a clear button");
    // The visible label is now the × glyph, so the spoken name has to come
    // from aria-label/title rather than textContent.
    assert.equal(clear!.textContent, "×", "the clear control renders as an icon");
    assert.equal(clear!.getAttribute("aria-label"), "清除搜索", "the icon has a spoken name");
    assert.equal(clear!.title, "清除搜索", "the icon has a pointer tooltip");
    assert.ok(clear!.classList.contains("clear-filter"), "the icon gets the compact-button class");
    clear!.click();
    assert.match(direction().textContent ?? "", /拖动 ⋮⋮ 重排/, "clearing the filter restores the actionable hint");

    // A rebase only arrives through render(), never through the filter path.
    view.postState({ ...state([a, b, c], 3), rebaseInProgress: true });
    assert.match(direction().textContent ?? "", /变基进行中 · 重排已禁用/, "a running rebase disables reordering");
    assert.equal(direction().getAttribute("aria-live"), "off", "the disabled copy is not a live announcement");
  } finally {
    view.close();
  }
});

// ---------------------------------------------------- E4: in-field clear
test("the clear control is nested inside the search field and still restores focus", () => {
  const view = createHarness();
  try {
    const doc = view.dom.window.document;
    view.postState(state([a, b, c], 4));
    const search = doc.querySelector(".commit-search") as HTMLInputElement;
    search.value = "commit-1";
    search.dispatchEvent(new view.dom.window.Event("input", { bubbles: true }));

    const field = doc.querySelector(".search-field") as HTMLElement;
    assert.ok(field, "the input and the clear icon share one positioned wrapper");
    assert.ok(field.classList.contains("has-clear"), "only the filtered field establishes the icon's containing block");
    assert.equal(field.children[0], field.querySelector(".commit-search"), "the input is first in DOM order, so Tab reaches it first");
    const clear = field.querySelector<HTMLButtonElement>('button[data-action="clear-filter"]');
    assert.ok(clear, "the clear icon lives in the same wrapper, not beside it");
    assert.equal(field.children[1], clear, "the icon follows the input inside the wrapper");
    assert.equal(doc.querySelector(".list-controls")!.children[0], field, "the wrapper occupies the input's old flex slot");
    assert.equal(clear!.getAttribute("aria-label"), "清除搜索", "the icon keeps its spoken name");

    clear!.click();
    const rebuilt = doc.querySelector(".commit-search") as HTMLInputElement;
    assert.equal(rebuilt.value, "", "clearing empties the query");
    assert.equal(doc.querySelector('.search-field button[data-action="clear-filter"]'), null, "the icon disappears");
    assert.equal(doc.querySelector(".selection-count")?.textContent, "3 / 3", "the count returns to all commits");
    assert.equal(doc.activeElement, rebuilt, "focus returns to the rebuilt input");
  } finally {
    view.close();
  }
});

test("an empty timeline never points at the filter controls it does not render", () => {
  const view = createHarness();
  try {
    const doc = view.dom.window.document;
    const direction = () => doc.getElementById("direction")!;
    view.postState(state([a, b, c], 1));
    const search = doc.querySelector("#list .commit-search") as HTMLInputElement;
    search.value = "persisted-filter";
    search.dispatchEvent(new view.dom.window.Event("input", { bubbles: true }));
    assert.match(direction().textContent ?? "", /过滤中无法重排/, "an active filter is reported while its controls exist");

    // The filter lives in the webview's saved UI state, so a refresh can return
    // an empty commit list while it is still active. renderList() returns before
    // building the search input or its clear button; the copy must not send the
    // user to a control that is not on screen.
    view.postState(state([], 2));
    assert.match(direction().textContent ?? "", /没有可重排的 commit/, "an empty timeline wins over the stale filter copy");
    assert.doesNotMatch(direction().textContent ?? "", /清空搜索后可用/, "the copy does not point at a missing clear button");
    assert.equal(doc.querySelector("#list .commit-search"), null, "the empty list really renders no search input");
    assert.equal(doc.querySelector('#list button[data-action="clear-filter"]'), null, "and no clear button");
  } finally {
    view.close();
  }
});

test("pointercancel and native dragstart/dragend close the drag session and its live hint", () => {
  const view = createHarness();
  try {
    const doc = view.dom.window.document;
    const direction = doc.getElementById("direction")!;
    const reorders = () => view.messages.filter((message) => message.type === "reorder");
    view.postState(state([a, b, c], 4));
    const grip = () => view.row(c).querySelector(".grip") as HTMLElement;

    // A cancelled pointer abandons the drag: nothing is posted and the row goes
    // back to its silent idle copy.
    grip().dispatchEvent(pointerEvent(view.dom.window, "pointerdown", { pointerId: 9, clientY: 0 }));
    assert.equal(view.dom.window.__grvUiTrace().dragging, true, "pointerdown starts a drag session");
    assert.equal(direction.getAttribute("aria-live"), "polite", "the drag session is announced");
    grip().dispatchEvent(pointerEvent(view.dom.window, "pointercancel", { pointerId: 9, clientY: 0 }));
    assert.equal(view.dom.window.__grvUiTrace().dragging, false, "pointercancel ends the session");
    assert.match(direction.textContent ?? "", /Alt\+↑↓/, "pointercancel restores the idle copy");
    assert.equal(direction.getAttribute("aria-live"), "off", "pointercancel silences the row again");
    assert.deepEqual(reorders(), [], "pointercancel posts no reorder");

    // Native HTML5 drag: dragstart opens the session and the live hint; dragend
    // closes it even when no drop ever happened.
    const dataTransfer = { effectAllowed: "", setData() {} };
    grip().dispatchEvent(mouseEvent(view.dom.window, "dragstart", { dataTransfer }));
    assert.equal(view.dom.window.__grvUiTrace().dragging, true, "native dragstart starts a drag session");
    assert.match(direction.textContent ?? "", /正在移动/, "native dragstart shows the live grab hint");
    assert.equal(direction.getAttribute("aria-live"), "polite", "the native drag session is announced");
    grip().dispatchEvent(mouseEvent(view.dom.window, "dragend", { dataTransfer }));
    assert.equal(view.dom.window.__grvUiTrace().dragging, false, "native dragend ends the session");
    assert.match(direction.textContent ?? "", /Alt\+↑↓/, "native dragend restores the idle copy");
    assert.equal(direction.getAttribute("aria-live"), "off", "native dragend silences the row again");
    assert.deepEqual(reorders(), [], "an abandoned native drag posts no reorder");
  } finally {
    view.close();
  }
});

test("dragging in the viewport edge band auto-scrolls and every exit path cancels the frame", () => {
  const view = createHarness();
  try {
    const window = view.dom.window;
    Object.defineProperty(window, "innerHeight", { configurable: true, value: 400 });
    const frames: { callback?: FrameRequestCallback } = {};
    let cancels = 0;
    Object.defineProperty(window, "requestAnimationFrame", {
      configurable: true,
      value: (callback: FrameRequestCallback) => { frames.callback = callback; return 7; },
    });
    Object.defineProperty(window, "cancelAnimationFrame", {
      configurable: true,
      value: () => { cancels += 1; frames.callback = undefined; },
    });
    const scrolls: number[] = [];
    Object.defineProperty(window, "scrollBy", {
      configurable: true,
      value: (_x: number, y: number) => { scrolls.push(y); },
    });

    view.postState(state([a, b, c], 5));
    const grip = () => view.row(c).querySelector(".grip") as HTMLElement;
    const trace = () => window.__grvUiTrace();
    grip().dispatchEvent(pointerEvent(window, "pointerdown", { pointerId: 3, clientY: 200 }));
    assert.equal(trace().autoScrolling, false, "starting a drag in the middle of the viewport scrolls nothing");

    grip().dispatchEvent(pointerEvent(window, "pointermove", { pointerId: 3, clientX: 5, clientY: 3 }));
    assert.equal(trace().autoScrolling, true, "moving into the top band arms one animation frame");
    assert.ok(frames.callback, "a frame was requested");
    frames.callback(0);
    assert.equal(scrolls.length, 1, "the frame scrolls once");
    assert.ok(scrolls[0] < 0, `the top band scrolls up (delta ${scrolls[0]})`);
    assert.equal(trace().autoScrolling, true, "the loop re-arms while the pointer stays in the band");

    grip().dispatchEvent(pointerEvent(window, "pointermove", { pointerId: 3, clientX: 5, clientY: 200 }));
    assert.equal(trace().autoScrolling, false, "leaving the band stops the loop instead of idling");
    assert.equal(typeof frames.callback, "undefined", "and cancels the queued frame");

    grip().dispatchEvent(pointerEvent(window, "pointermove", { pointerId: 3, clientX: 5, clientY: 398 }));
    assert.equal(trace().autoScrolling, true, "the bottom band arms too");
    assert.ok(frames.callback, "the bottom band requested a frame");
    frames.callback(0);
    assert.ok(scrolls.at(-1)! > 0, `the bottom band scrolls down (delta ${scrolls.at(-1)})`);

    view.dom.window.document.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    assert.equal(trace().autoScrolling, false, "Escape cancels the loop");

    grip().dispatchEvent(pointerEvent(window, "pointermove", { pointerId: 3, clientX: 5, clientY: 3 }));
    window.dispatchEvent(new window.Event("blur"));
    assert.equal(trace().autoScrolling, false, "window blur cancels the loop");

    grip().dispatchEvent(pointerEvent(window, "pointermove", { pointerId: 3, clientX: 5, clientY: 3 }));
    window.dispatchEvent(new window.Event("pointerup"));
    assert.equal(trace().autoScrolling, false, "a window-level pointerup cancels the loop");

    grip().dispatchEvent(pointerEvent(window, "pointermove", { pointerId: 3, clientX: 5, clientY: 3 }));
    grip().dispatchEvent(pointerEvent(window, "pointercancel", { pointerId: 3, clientY: 3 }));
    assert.equal(trace().autoScrolling, false, "pointercancel ends both the drag and the loop");
    assert.equal(trace().dragging, false, "the drag session is closed");
    assert.ok(cancels >= 3, `each stop cancels its frame (${cancels} cancellations)`);
  } finally {
    view.close();
  }
});

test("auto-scroll repaints the drop target that moved under the stationary pointer", () => {
  const view = createHarness();
  try {
    const window = view.dom.window;
    Object.defineProperty(window, "innerHeight", { configurable: true, value: 400 });
    const frames: { callback?: FrameRequestCallback } = {};
    Object.defineProperty(window, "requestAnimationFrame", {
      configurable: true,
      value: (callback: FrameRequestCallback) => { frames.callback = callback; return 11; },
    });
    Object.defineProperty(window, "cancelAnimationFrame", {
      configurable: true,
      value: () => { frames.callback = undefined; },
    });
    const scrolls: number[] = [];
    Object.defineProperty(window, "scrollBy", {
      configurable: true,
      value: (_x: number, y: number) => { scrolls.push(y); },
    });

    view.postState(state([a, b, c], 6));
    const rowA = view.row(a);
    const rowB = view.row(b);
    Object.defineProperty(rowA, "getBoundingClientRect", {
      configurable: true,
      value: () => ({ top: 0, height: 20, bottom: 20, left: 0, right: 100, width: 100 }),
    });
    Object.defineProperty(rowB, "getBoundingClientRect", {
      configurable: true,
      value: () => ({ top: 30, height: 20, bottom: 50, left: 0, right: 100, width: 100 }),
    });
    let pointed: HTMLElement = rowA;
    Object.defineProperty(window.document, "elementFromPoint", {
      configurable: true,
      value: () => pointed,
    });

    const grip = view.row(c).querySelector(".grip") as HTMLElement;
    grip.dispatchEvent(pointerEvent(window, "pointerdown", { pointerId: 5, clientY: 200 }));
    grip.dispatchEvent(pointerEvent(window, "pointermove", { pointerId: 5, clientX: 5, clientY: 3 }));
    assert.equal(rowA.classList.contains("drop-before"), true, "the first frame targets row A");
    assert.match(view.dom.window.document.getElementById("direction")!.textContent ?? "", new RegExp(a.slice(0, 8)));

    // The scroll happened between frames, so the next repaint must discover B
    // even though no pointermove fired.
    pointed = rowB;
    assert.ok(frames.callback, "the loop is still armed");
    frames.callback(0);
    assert.equal(scrolls.length, 1, "one frame scrolled once");
    assert.equal(rowA.classList.contains("drop-before"), false, "the stale A marker is cleared");
    assert.equal(rowB.classList.contains("drop-before"), true, "the newly visible B row gets the marker");
    const hint = view.dom.window.document.getElementById("direction")!.textContent ?? "";
    assert.match(hint, new RegExp(b.slice(0, 8)), "the drag hint names the row under the pointer after scrolling");
    assert.doesNotMatch(hint, new RegExp(a.slice(0, 8)), "the hint no longer names the row scrolled away");
    grip.dispatchEvent(pointerEvent(window, "pointercancel", { pointerId: 5, clientY: 3 }));
  } finally {
    view.close();
  }
});

test("actual webview author dots show a two-character label for same-initial authors", () => {
  const view = createHarness();
  try {
    const initial = state([a, b], 3);
    const commits = initial.commits as Array<Record<string, unknown>>;
    commits[0].author = "Alice";
    commits[0].authorInitial = "A";
    commits[0].authorColorKey = "0";
    commits[1].author = "Andrew";
    commits[1].authorInitial = "A";
    commits[1].authorColorKey = "1";
    view.postState(initial);

    const dots = [...view.dom.window.document.querySelectorAll(".commit .dot")];
    assert.deepEqual(dots.map((dot) => dot.textContent), ["Al", "An"]);
    assert.equal(dots.every((dot) => dot.classList.contains("author-label-two")), true);

    commits[1].author = "Alicia";
    view.postState(initial);
    assert.deepEqual(
      [...view.dom.window.document.querySelectorAll(".commit .dot")].map((dot) => dot.textContent),
      ["Alice", "Alici"],
      "same two-character prefix expands to distinct textual author labels"
    );
  } finally {
    view.close();
  }
});

test("actual webview context menus reconcile selection with their pointer target and retain selected batches", () => {
  const view = createHarness();
  try {
    view.postState(state([a, b, c], 3));
    const click = (id: string, extra: Record<string, unknown> = {}) =>
      view.row(id).dispatchEvent(mouseEvent(view.dom.window, "click", extra));
    click(a, { ctrlKey: true });
    click(b, { ctrlKey: true });
    assert.deepEqual(JSON.parse(JSON.stringify(view.dom.window.__grvUiTrace().selectedHashes)).sort(), [a, b]);

    view.row(c).dispatchEvent(mouseEvent(view.dom.window, "contextmenu", { clientX: 10, clientY: 10 }));
    assert.deepEqual(JSON.parse(JSON.stringify(view.dom.window.__grvUiTrace().selectedHashes)), []);
    const menu = view.dom.window.document.getElementById("menu");
    assert.equal(menu?.classList.contains("hidden"), false, "the sidebar's own menu opens in place");
    assert.match(menu?.textContent ?? "", new RegExp(c.slice(0, 8)));
    assert.doesNotMatch(menu?.textContent ?? "", /批量删除/);
    const singleGeneratedDiff = [...view.dom.window.document.querySelectorAll<HTMLButtonElement>("#menu button")]
      .find((button) => button.textContent?.includes("生成 Diff"));
    assert.ok(singleGeneratedDiff, "single menu exposes generated Diff");
    singleGeneratedDiff.click();
    assert.deepEqual(
      JSON.parse(JSON.stringify(view.messages.at(-1))),
      { type: "generateDiff", hash: c, revision: 3, source: "webview:read" },
      "single menu payload uses the pointer target"
    );

    click(a, { ctrlKey: true });
    click(b, { ctrlKey: true });
    view.row(a).dispatchEvent(mouseEvent(view.dom.window, "contextmenu", { clientX: 10, clientY: 10 }));
    assert.deepEqual(JSON.parse(JSON.stringify(view.dom.window.__grvUiTrace().selectedHashes)).sort(), [a, b]);
    const menuText = view.dom.window.document.getElementById("menu")?.textContent ?? "";
    assert.match(menuText, /已选择 2 个 commit/);
    assert.match(menuText, /批量删除 commit/);
    assert.match(menuText, /编辑 message/);
    // AI exists in exactly two executable places; the batch menu has no entry
    // at all, not even a disabled placeholder.
    assert.doesNotMatch(menuText, /AI 生成 message/, "the batch menu has no AI entry");
    const edit = [...view.dom.window.document.querySelectorAll<HTMLButtonElement>("#menu button")].find((button) => button.textContent?.includes("编辑 message"));
    assert.ok(edit?.classList.contains("disabled"), "single-commit action is disabled for a retained batch");
    const bulkGeneratedDiff = [...view.dom.window.document.querySelectorAll<HTMLButtonElement>("#menu button")]
      .find((button) => button.textContent?.includes("生成 Diff"));
    assert.ok(bulkGeneratedDiff, "batch menu exposes generated Diff");
    bulkGeneratedDiff.click();
    assert.deepEqual(
      JSON.parse(JSON.stringify(view.messages.at(-1))),
      { type: "bulkGenerateDiff", hashes: [a, b], revision: 3, source: "webview:read" },
      "contiguous batch payload retains exactly the selected rows"
    );

    view.dom.window.document.getElementById("list")?.dispatchEvent(mouseEvent(view.dom.window, "contextmenu"));
    assert.deepEqual(
      JSON.parse(JSON.stringify(view.dom.window.__grvUiTrace().selectedHashes)),
      [],
      "blank list context menu clears multi-selection"
    );
  } finally {
    view.close();
  }
});

test("actual webview hover requests and renders detail in the sidebar tooltip", async () => {
  const view = createHarness();
  try {
    view.postState(state([a, b, c], 3));
    view.messages.length = 0;
    view.row(c).dispatchEvent(mouseEvent(view.dom.window, "mouseenter"));
    await new Promise((resolve) => setTimeout(resolve, 420));
    assert.deepEqual(
      JSON.parse(JSON.stringify(view.messages.filter((message) => message.type === "requestDetail").at(-1))),
      { type: "requestDetail", hash: c, source: "webview:read" },
      "hover asks the host for commit detail after the 400ms delay"
    );
    assert.equal(
      view.messages.some((message) => message.type === "openCommitInspector"),
      false,
      "no editor-area panel is opened"
    );

    view.postState({
      type: "detail",
      hash: c,
      author: "Carol",
      relDate: "1 hour ago",
      absDate: "today",
      stat: "2 files changed, 3 insertions(+), 1 deletion(-)",
      message: "subject-c\n\nbody",
    });
    const tooltip = view.dom.window.document.getElementById("tooltip");
    assert.equal(tooltip?.classList.contains("hidden"), false, "detail renders in the sidebar tooltip");
    assert.match(tooltip?.textContent ?? "", /subject-c/);
    assert.match(tooltip?.textContent ?? "", /Carol/);
    assert.match(tooltip?.textContent ?? "", /2 files · \+3 −1/);

    view.postState({
      type: "detail",
      hash: a,
      author: "Alice",
      relDate: "1 hour ago",
      absDate: "today",
      stat: "1 file changed",
      message: "stale",
    });
    assert.doesNotMatch(tooltip?.textContent ?? "", /stale/, "a late detail for another row is ignored");

    view.row(c).dispatchEvent(mouseEvent(view.dom.window, "mouseleave"));
    await new Promise((resolve) => setTimeout(resolve, 240));
    assert.equal(tooltip?.classList.contains("hidden"), true, "leaving the row hides the tooltip");
  } finally {
    view.close();
  }
});

test("actual webview worktree rows expose paths at rest and route file and section actions", () => {
  const view = createHarness();
  try {
    const next = state([a], 9);
    Object.assign(next, {
      hasStaged: true,
      hasUnstaged: true,
      stagedCount: 1,
      unstagedCount: 2,
      changes: [
        { path: "src/long/path/added.ts", staged: true, unstaged: false, indexKind: "add", conflicted: false },
        { path: "src/long/path/modified.ts", staged: false, unstaged: true, worktreeKind: "modify", conflicted: false },
        { path: "tmp/generated.bin", staged: false, unstaged: true, worktreeKind: "untracked", conflicted: false },
      ],
    });
    view.postState(next);
    const details = view.dom.window.document.querySelector(".changes-more") as HTMLDetailsElement;
    details.open = true;
    details.dispatchEvent(new view.dom.window.Event("toggle"));
    const firstTarget = view.dom.window.document.querySelector(".change-file .file-open") as HTMLButtonElement;
    assert.equal(firstTarget.title, "src/long/path/added.ts", "file hover is the path only");
    const fileActions = [...view.dom.window.document.querySelectorAll(".change-file .file-actions .file-action")];
    assert.equal(fileActions.some((button) => button.getAttribute("aria-label")?.includes("打开")), false, "no redundant open icon; only per-file restore/stage/delete actions remain");
    assert.equal(fileActions.length, 5, "the staged row restores, while each unstaged row has its meaningful action pair");
    assert.ok(view.dom.window.document.querySelector(".file-path")?.textContent?.includes("src/long/path/"));

    firstTarget.click();
    assert.deepEqual(JSON.parse(JSON.stringify(view.messages.at(-1))), { type: "openWorktreeDiff", path: "src/long/path/added.ts", source: "webview:read" });

    const headers = [...view.dom.window.document.querySelectorAll(".file-group-header")];
    const changesHeader = headers.find((header) => header.querySelector(".file-group-label")?.textContent?.startsWith("Changes"))!;
    const stageAll = changesHeader.querySelector("button") as HTMLButtonElement;
    stageAll.click();
    assert.equal(view.messages.at(-1)?.type, "stageAllFiles");

    const stagedHeader = headers.find((header) => header.querySelector(".file-group-label")?.textContent?.startsWith("Staged Changes"))!;
    const unstageAll = stagedHeader.querySelector("button") as HTMLButtonElement;
    unstageAll.click();
    assert.equal(view.messages.at(-1)?.type, "unstageAllFiles");

    const remove = [...view.dom.window.document.querySelectorAll(".file-action")]
      .find((button) => button.getAttribute("aria-label") === "删除未跟踪文件") as HTMLButtonElement;
    remove.click();
    assert.deepEqual(JSON.parse(JSON.stringify(view.messages.at(-1))), { type: "restoreFile", path: "tmp/generated.bin", side: "working", deleteUntracked: true, source: "webview:worktree-mutation" });
  } finally {
    view.close();
  }
});

// ------------------------------------------------------- changes view modes
const viewToggle = (doc: Document) =>
  doc.querySelector<HTMLButtonElement>('[data-action="toggle-changes-view"]');

/** A file set that exercises ordering, nesting and both copies of one path. */
function treeChangesState(): Record<string, unknown> {
  return {
    ...state([a], 12),
    // The collapse key is repository-scoped; a named root makes the persistence
    // assertion test the real identity rather than the empty-prefix fallback.
    selectedRepository: "/work/alpha",
    hasStaged: true,
    hasUnstaged: true,
    stagedCount: 6,
    unstagedCount: 4,
    changes: [
      { path: "src/z.ts", staged: true, unstaged: false, indexKind: "modify", conflicted: false },
      { path: "src/a.ts", staged: true, unstaged: false, indexKind: "modify", conflicted: false },
      { path: "src/sub/b.ts", staged: true, unstaged: false, indexKind: "modify", conflicted: false },
      { path: "docs/readme.md", staged: true, unstaged: false, indexKind: "modify", conflicted: false },
      { path: "docs/file2.md", staged: true, unstaged: false, indexKind: "modify", conflicted: false },
      { path: "docs/file10.md", staged: true, unstaged: false, indexKind: "modify", conflicted: false },
      { path: "src/z.ts", staged: false, unstaged: true, worktreeKind: "modify", conflicted: false },
      { path: "alpha.ts", staged: false, unstaged: true, worktreeKind: "untracked", conflicted: false },
      { path: "src/conflict.ts", staged: false, unstaged: true, worktreeKind: "unmerged", conflicted: true },
      { path: "docs/readme.md", staged: false, unstaged: true, worktreeKind: "modify", conflicted: false },
    ],
  };
}

function groupTree(doc: Document, title: string): HTMLElement {
  const header = [...doc.querySelectorAll(".file-group-header")]
    .find((candidate) => candidate.querySelector(".file-group-label")?.textContent?.startsWith(title));
  assert.ok(header, `${title} header exists`);
  const tree = header!.nextElementSibling as HTMLElement;
  assert.equal(tree.className, "change-tree", `${title} renders its own tree`);
  return tree;
}

/** Direct rows only: the group container after each directory is not a row. */
function directTreeRows(tree: HTMLElement): string[] {
  return [...tree.children]
    .filter((child) => !child.classList.contains("change-dir-children"))
    .map((child) => child.classList.contains("change-dir")
      ? `dir:${child.querySelector(".dir-name")?.textContent}`
      : `file:${child.querySelector(".file-name")?.textContent}`);
}

function directory(doc: Document, title: string, path: string): HTMLButtonElement {
  const row = [...groupTree(doc, title).querySelectorAll<HTMLButtonElement>(".change-dir")]
    .find((candidate) => candidate.dataset.dirKey === path);
  assert.ok(row, `directory ${path} exists under ${title}`);
  return row!;
}

function directoryGroup(doc: Document, row: HTMLButtonElement): HTMLElement {
  const group = doc.getElementById(row.getAttribute("aria-controls") ?? "");
  assert.ok(group, "the directory names its group");
  return group as HTMLElement;
}

/** Open the section so focusable targets inside it pass `isFocusableTarget`. */
function openChanges(doc: Document): void {
  const details = doc.querySelector(".changes-more") as HTMLDetailsElement;
  details.open = true;
  details.dispatchEvent(new doc.defaultView!.Event("toggle"));
}

test("tree mode keeps each side's tree, orders directories first, and sorts numerically", () => {
  const view = createHarness();
  try {
    const doc = view.dom.window.document;
    view.postState(treeChangesState());
    const before = viewToggle(doc);
    assert.ok(before, "the changes header has a view toggle");
    assert.equal(before!.closest("summary"), null, "the toggle is not a child of <summary>");
    assert.equal(before!.getAttribute("aria-label"), "切换到树状显示", "the action names the mode it will enter");
    assert.equal(before!.querySelector("svg")?.getAttribute("aria-hidden"), "true", "the inline icon is decorative");

    before!.click();
    const after = viewToggle(doc);
    assert.notEqual(after, before, "switching modes rebuilds the header");
    assert.equal(after!.getAttribute("aria-label"), "切换到列表显示", "the same button now offers the other mode");
    assert.equal(doc.querySelector(".changes-more > summary")?.textContent, "源代码管理");

    const staged = groupTree(doc, "Staged Changes");
    const unstaged = groupTree(doc, "Changes");
    assert.deepEqual(directTreeRows(staged), ["dir:docs", "dir:src"], "directories sort before files");
    assert.deepEqual(directTreeRows(unstaged), ["dir:docs", "dir:src", "file:alpha.ts"], "the two sides build independent trees");

    const docs = directory(doc, "Staged Changes", "docs");
    assert.deepEqual(
      directTreeRows(directoryGroup(doc, docs)),
      ["file:file2.md", "file:file10.md", "file:readme.md"],
      "numeric ordering puts file2 before file10"
    );
    const stagedSrc = directory(doc, "Staged Changes", "src");
    assert.equal(stagedSrc.getAttribute("aria-expanded"), "true", "directories start expanded");
    assert.equal(directoryGroup(doc, stagedSrc).hidden, false);
    assert.equal(stagedSrc.getAttribute("aria-label"), "暂存目录 src", "the side qualifies the accessible directory name");
    assert.equal(directoryGroup(doc, stagedSrc).getAttribute("aria-label"), "暂存目录 src", "the role=group repeats that name");
    assert.equal(stagedSrc.textContent, "src", "the visible leaf name stays in the accessible name (label in name)");
    assert.equal(directory(doc, "Changes", "src").getAttribute("aria-label"), "工作区目录 src", "the other side has a different name");
    assert.equal(
      new Set([...doc.querySelectorAll(".change-dir")].map((row) => row.getAttribute("aria-label"))).size,
      doc.querySelectorAll(".change-dir").length,
      "no two directory buttons share an accessible name"
    );
    const groupIds = [...doc.querySelectorAll<HTMLElement>(".change-dir-children")].map((group) => group.id);
    assert.ok(groupIds.every(Boolean), "every group has an id");
    assert.equal(new Set(groupIds).size, groupIds.length, "group ids are unique");
    for (const row of doc.querySelectorAll(".change-dir")) {
      const controlled = doc.getElementById(row.getAttribute("aria-controls") ?? "");
      assert.ok(controlled, `${row.getAttribute("aria-label")}: aria-controls resolves`);
      assert.equal(controlled!.getAttribute("role"), "group");
      assert.ok(controlled!.getAttribute("aria-label"), "the controlled group has a non-empty name");
    }
    assert.deepEqual(
      directTreeRows(directoryGroup(doc, stagedSrc)),
      ["dir:sub", "file:a.ts", "file:z.ts"],
      "nested directories stay ahead of files at every level"
    );

    // The same path exists on both sides; collapsing one must not collapse the other.
    stagedSrc.click();
    assert.equal(stagedSrc.getAttribute("aria-expanded"), "false");
    assert.equal(directoryGroup(doc, stagedSrc).hidden, true, "collapsed children are removed from the visible region");
    const unstagedSrc = directory(doc, "Changes", "src");
    assert.notEqual(unstagedSrc, stagedSrc, "each side owns its own directory row");
    assert.equal(unstagedSrc.getAttribute("aria-expanded"), "true");
    assert.equal(directoryGroup(doc, unstagedSrc).hidden, false);

    const treeFile = [...staged.querySelectorAll<HTMLElement>(".change-file")]
      .find((row) => row.dataset.path === "src/a.ts")!;
    assert.equal(treeFile.querySelector(".file-path"), null, "the tree does not repeat the parent path");
    assert.equal(treeFile.querySelector(".file-name")?.textContent, "a.ts");
    assert.equal(treeFile.style.getPropertyValue("--change-depth"), "1", "depth comes from the tree level");
  } finally {
    view.close();
  }
});

test("a collapsed directory is persisted and restored with the tree mode", () => {
  let saved: Record<string, unknown> | undefined;
  const first = createHarness();
  try {
    const doc = first.dom.window.document;
    first.postState(treeChangesState());
    viewToggle(doc)!.click();
    directory(doc, "Staged Changes", "src").click();
    saved = first.uiState();
    assert.equal(saved?.changesViewMode, "tree", "the mode is persisted");
    assert.deepEqual(
      saved?.collapsedChangeDirs,
      ["/work/alpha\u0000staged\u0000src"],
      "only the collapsed directory is stored, scoped to its repository"
    );
  } finally {
    first.close();
  }

  const second = createHarness(saved);
  try {
    const doc = second.dom.window.document;
    second.postState(treeChangesState());
    assert.ok(doc.querySelector(".change-tree"), "the second webview opens directly in tree mode");
    const src = directory(doc, "Staged Changes", "src");
    assert.equal(src.getAttribute("aria-expanded"), "false", "the collapsed state survived");
    const group = directoryGroup(doc, src);
    assert.equal(group.hidden, true);
    assert.ok(
      [...group.querySelectorAll(".change-file")].every((row) => row.closest("[hidden]") === group),
      "every descendant stays inside the hidden group"
    );
    src.click();
    assert.equal(src.getAttribute("aria-expanded"), "true", "expanding removes the persisted key");
    assert.deepEqual(second.uiState()?.collapsedChangeDirs, []);
  } finally {
    second.close();
  }
});

test("collapsed directories are scoped to the repository that owns them", () => {
  const view = createHarness({ changesViewMode: "tree" });
  try {
    const doc = view.dom.window.document;
    view.postState(treeChangesState());
    directory(doc, "Staged Changes", "src").click();
    assert.deepEqual(view.uiState()?.collapsedChangeDirs, ["/work/alpha\u0000staged\u0000src"]);

    // Same relative path, another repository: it must start expanded.
    view.postState({ ...treeChangesState(), selectedRepository: "/work/beta" });
    assert.equal(
      directory(doc, "Staged Changes", "src").getAttribute("aria-expanded"),
      "true",
      "a different repository does not inherit this collapse"
    );

    // Returning to the first repository restores its own state.
    view.postState(treeChangesState());
    assert.equal(
      directory(doc, "Staged Changes", "src").getAttribute("aria-expanded"),
      "false",
      "the first repository keeps its collapsed directory"
    );
  } finally {
    view.close();
  }
});

test("every file action and Diff target behaves identically in list and tree mode", () => {
  const snapshot = (persisted?: Record<string, unknown>) => {
    const view = createHarness(persisted);
    try {
      const doc = view.dom.window.document;
      view.postState(treeChangesState());
      openChanges(doc);
      const entries: any[] = [{ key: "$shape", directories: doc.querySelectorAll(".change-dir").length }];
      for (const row of [...doc.querySelectorAll<HTMLElement>(".change-file")]) {
        const key = `${row.dataset.group}:${row.dataset.path}`;
        const actions = [...row.querySelectorAll<HTMLButtonElement>(".file-action")];
        entries.push({ key: `${key}:actions`, labels: actions.map((action) => action.getAttribute("aria-label")) });
        for (const action of actions) {
          action.click();
          entries.push({ key: `${key}:${action.getAttribute("aria-label")}`, message: JSON.parse(JSON.stringify(view.messages.at(-1))) });
        }
        (row.querySelector(".file-open") as HTMLButtonElement).click();
        entries.push({ key: `${key}:open`, message: JSON.parse(JSON.stringify(view.messages.at(-1))) });
      }
      entries.sort((left, right) => left.key.localeCompare(right.key));
      return entries;
    } finally {
      view.close();
    }
  };
  const list = snapshot();
  const tree = snapshot({ changesViewMode: "tree" });
  assert.equal(list.find((entry) => entry.key === "$shape")?.directories, 0, "list mode really paints the flat list");
  assert.ok(
    (tree.find((entry) => entry.key === "$shape")?.directories ?? 0) > 0,
    "the second snapshot really paints a tree"
  );
  assert.deepEqual(
    tree.filter((entry) => entry.key !== "$shape"),
    list.filter((entry) => entry.key !== "$shape"),
    "the mode changes the layout, not the messages"
  );

  const labels = (key: string) => list.find((entry) => entry.key === `${key}:actions`)?.labels;
  assert.deepEqual(labels("staged:src/a.ts"), ["撤销此文件的暂存"]);
  assert.deepEqual(labels("unstaged:src/z.ts"), ["暂存此文件", "恢复此文件的工作区改动"]);
  assert.deepEqual(labels("unstaged:alpha.ts"), ["暂存此文件", "删除未跟踪文件"]);
  assert.deepEqual(labels("unstaged:src/conflict.ts"), [], "a conflicted file offers no stage or restore action");
});

test("switching the changes view leaves focus on the toggle button", () => {
  const view = createHarness();
  try {
    const doc = view.dom.window.document;
    view.postState(treeChangesState());
    assert.equal((doc.querySelector(".changes-more") as HTMLDetailsElement).open, false);
    const before = viewToggle(doc)!;
    before.focus();
    assert.equal(doc.activeElement, before, "the toggle can hold focus");
    before.click();
    const after = viewToggle(doc)!;
    assert.notEqual(after, before, "the click rebuilt the header");
    assert.equal(doc.activeElement, after, "focus is re-found by its data-action identity");
    assert.equal(after.getAttribute("aria-label"), "切换到列表显示");
    assert.equal((doc.querySelector(".changes-more") as HTMLDetailsElement).open, false, "switching the view does not open the section");
    after.click();
    const back = viewToggle(doc)!;
    assert.equal(back.getAttribute("aria-label"), "切换到树状显示");
    assert.equal(doc.activeElement, back);

    // The same invariant while the section is open: the sibling toggle must not
    // close it, either.
    openChanges(doc);
    assert.equal((doc.querySelector(".changes-more") as HTMLDetailsElement).open, true);
    viewToggle(doc)!.click();
    assert.equal((doc.querySelector(".changes-more") as HTMLDetailsElement).open, true, "switching the view does not close an open section");
  } finally {
    view.close();
  }
});

test("windows separators are normalized once for both the list and the tree", () => {
  const view = createHarness();
  try {
    const doc = view.dom.window.document;
    view.postState({
      ...state([a], 61),
      hasUnstaged: true,
      unstagedCount: 1,
      changes: [{ path: "src\\nested\\file.ts", staged: false, unstaged: true, worktreeKind: "modify", conflicted: false }],
    });
    const row = doc.querySelector<HTMLElement>("#changes .change-file")!;
    assert.equal(row.querySelector(".file-name")?.textContent, "file.ts");
    assert.equal(row.querySelector(".file-path")?.textContent, "src/nested/");

    viewToggle(doc)!.click();
    assert.deepEqual(directTreeRows(groupTree(doc, "Changes")), ["dir:src"]);
    assert.deepEqual(directTreeRows(directoryGroup(doc, directory(doc, "Changes", "src"))), ["dir:nested"]);
    assert.deepEqual(
      directTreeRows(directoryGroup(doc, directory(doc, "Changes", "src/nested"))),
      ["file:file.ts"],
      "the tree splits the same single-backslash path"
    );
  } finally {
    view.close();
  }
});

test("a background poll keeps focus on the directory row it is rebuilding", () => {
  const view = createHarness({ changesViewMode: "tree" });
  try {
    const doc = view.dom.window.document;
    view.postState(treeChangesState());
    openChanges(doc);
    const src = directory(doc, "Staged Changes", "src");
    src.focus();
    assert.equal(doc.activeElement, src);
    src.click();
    assert.equal(doc.activeElement, src, "collapsing does not move focus off the row");
    assert.equal(src.getAttribute("aria-expanded"), "false");

    view.postState({ ...treeChangesState(), stagedCount: 7 });
    const rebuilt = directory(doc, "Staged Changes", "src");
    assert.notEqual(rebuilt, src, "the poll replaced the row");
    assert.equal(doc.activeElement, rebuilt, "focus follows the path + group identity");
    assert.equal(rebuilt.getAttribute("aria-expanded"), "false", "the rebuilt row keeps the persisted collapse");
  } finally {
    view.close();
  }
});

test("an edit stop keeps its own summary and still exposes the view toggle", () => {
  const view = createHarness();
  try {
    const doc = view.dom.window.document;
    view.postState({ ...treeChangesState(), rebaseInProgress: true, pausedReason: "edit", stoppedAt: a, conflictCount: 0 });
    const summary = doc.querySelector(".changes-more > summary")!;
    assert.equal(summary.textContent, "本次 edit stop 的文件", "the stop reason is not replaced by the panel title");
    assert.equal(summary.getAttribute("aria-label"), "本次 edit stop 的文件");
    assert.ok(viewToggle(doc), "the mode can still be switched while stopped");
  } finally {
    view.close();
  }
});

function worktreeState(count = 1): Record<string, unknown> {
  return {
    ...state([a], 7),
    hasStaged: true,
    hasUnstaged: true,
    stagedCount: 1,
    unstagedCount: count,
    changes: [
      { path: "src/staged.ts", staged: true, unstaged: false, indexKind: "add", conflicted: false },
      { path: "src/working.ts", staged: false, unstaged: true, worktreeKind: "modify", conflicted: false },
    ],
  };
}

/**
 * Poll until `condition()` holds. The hold fallback is a timer, so a fixed
 * sleep around it both slows the suite and flakes when the event loop is busy;
 * poll the observable result instead, with a 2s cap well above the 1s timer.
 */
async function waitFor(condition: () => boolean, message: string, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition() && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.ok(condition(), message);
}

test("a state posted between pointerdown and pointerup inside #changes waits for the click", async () => {
  const view = createHarness();
  try {
    const doc = view.dom.window.document;
    view.postState(worktreeState());
    const changes = doc.getElementById("changes")!;
    const action = () => [...doc.querySelectorAll<HTMLButtonElement>(".change-file .file-action")]
      .find((button) => button.getAttribute("aria-label") === "暂存此文件")!;
    const row = action().closest(".change-file")!;
    const label = () => doc.querySelector("#changes .changes-label")!.textContent!;
    assert.match(label(), /1 个工作区文件/);
    const batches: MutationRecord[][] = [];
    const observer = new view.dom.window.MutationObserver((list) => batches.push(list));
    observer.observe(changes, { childList: true });
    const before = action();

    action().dispatchEvent(pointerEvent(view.dom.window, "pointerdown", { button: 0, isPrimary: true }));
    // The counter moved, so changesRenderKey() changed: without the hold this
    // would replace every row immediately.
    view.postState(worktreeState(2));
    assert.equal(action(), before, "the pressed button survives the held state");
    assert.equal(row.isConnected, true);
    assert.match(label(), /1 个工作区文件/, "the held state is not painted while the pointer is down");

    // The browser dispatches pointerup and then click in the same task; the
    // release flush is a 0ms timer, so the click still reaches this button.
    view.dom.window.dispatchEvent(pointerEvent(view.dom.window, "pointerup", { button: 0, isPrimary: true }));
    assert.equal(action(), before, "pointerup itself does not rebuild before the click");
    action().click();
    assert.equal(view.messages.at(-1)?.type, "stageFile", "the click reaches the action");

    await waitFor(() => !row.isConnected, "the held state is applied after the click");
    assert.match(label(), /2 个工作区文件/);
    assert.equal(batches.filter((list) => list.some((record) => record.removedNodes.length > 0)).length, 1, "the region was rebuilt exactly once");
    observer.disconnect();
  } finally {
    view.close();
  }
});

test("a held changes refresh still applies after the 1s fallback when the pointer never releases", async () => {
  const view = createHarness();
  try {
    const doc = view.dom.window.document;
    view.postState(worktreeState());
    const changes = doc.getElementById("changes")!;
    const action = () => [...doc.querySelectorAll<HTMLButtonElement>(".change-file .file-action")]
      .find((button) => button.getAttribute("aria-label") === "暂存此文件")!;
    const row = action().closest(".change-file")!;
    const label = () => doc.querySelector("#changes .changes-label")!.textContent!;
    const batches: MutationRecord[][] = [];
    const observer = new view.dom.window.MutationObserver((list) => batches.push(list));
    observer.observe(changes, { childList: true });

    action().dispatchEvent(pointerEvent(view.dom.window, "pointerdown", { button: 0, isPrimary: true }));
    view.postState(worktreeState(2));
    assert.match(label(), /1 个工作区文件/);
    await waitFor(() => !row.isConnected, "the 1s timeout applied the held state without a release");
    assert.match(label(), /2 个工作区文件/);

    // A late release must not apply it a second time.
    view.dom.window.dispatchEvent(pointerEvent(view.dom.window, "pointerup", { button: 0, isPrimary: true }));
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(batches.filter((list) => list.some((record) => record.removedNodes.length > 0)).length, 1);
    observer.disconnect();
  } finally {
    view.close();
  }
});

test("a pointer hold inside #changes does not override a drag session's deferred refresh", () => {
  const view = createHarness();
  try {
    const doc = view.dom.window.document;
    view.postState(worktreeState());
    const action = () => [...doc.querySelectorAll<HTMLButtonElement>(".change-file .file-action")]
      .find((button) => button.getAttribute("aria-label") === "暂存此文件")!;
    const label = () => doc.querySelector("#changes .changes-label")!.textContent!;
    const row = action().closest(".change-file")!;
    const before = action();

    // Start a real pointer drag on the only commit's grip.
    const grip = view.row(a).querySelector(".grip") as HTMLElement;
    const target = view.row(a);
    Object.defineProperty(doc, "elementFromPoint", { configurable: true, value: () => target });
    Object.defineProperty(target, "getBoundingClientRect", { configurable: true, value: () => ({ top: 10, height: 20 }) });
    grip.dispatchEvent(pointerEvent(view.dom.window, "pointerdown", { pointerId: 4, clientY: 0 }));

    // A press inside #changes is also held, but the drag owns the refresh.
    action().dispatchEvent(pointerEvent(view.dom.window, "pointerdown", { button: 0, isPrimary: true }));
    view.postState(worktreeState(2));
    assert.equal(view.dom.window.__grvUiTrace().deferredRefresh, true, "the drag receives the state");
    assert.equal(row.isConnected, true, "nothing rebuilt during the drag");
    assert.equal(action(), before);
    assert.match(label(), /1 个工作区文件/);

    grip.dispatchEvent(pointerEvent(view.dom.window, "pointerup", { pointerId: 4, clientY: 0 }));
    assert.equal(view.dom.window.__grvUiTrace().deferredRefresh, false, "the drag applied its deferred state");
    assert.match(label(), /2 个工作区文件/);
    assert.equal(row.isConnected, false);
  } finally {
    view.close();
  }
});

test("several states posted during one pointer hold keep only the newest", async () => {
  const view = createHarness();
  try {
    const doc = view.dom.window.document;
    view.postState(worktreeState(1));
    const changes = doc.getElementById("changes")!;
    const action = () => [...doc.querySelectorAll<HTMLButtonElement>(".change-file .file-action")]
      .find((button) => button.getAttribute("aria-label") === "暂存此文件")!;
    const label = () => doc.querySelector("#changes .changes-label")!.textContent!;
    const row = action().closest(".change-file")!;
    const before = action();
    const batches: MutationRecord[][] = [];
    const observer = new view.dom.window.MutationObserver((list) => batches.push(list));
    observer.observe(changes, { childList: true });

    action().dispatchEvent(pointerEvent(view.dom.window, "pointerdown", { button: 0, isPrimary: true }));
    view.postState(worktreeState(3));
    view.postState(worktreeState(4));
    view.postState(worktreeState(5));
    assert.equal(action(), before, "none of the held states replaced the pressed button");
    assert.equal(row.isConnected, true);
    assert.match(label(), /1 个工作区文件/, "nothing was painted while the pointer is down");

    view.dom.window.dispatchEvent(pointerEvent(view.dom.window, "pointerup", { button: 0, isPrimary: true }));
    action().click();
    assert.equal(view.messages.filter((message) => message.type === "stageFile").length, 1, "the click still reaches the action");
    await waitFor(() => !row.isConnected, "the held state is applied after the click");
    assert.match(label(), /5 个工作区文件/, "the last state wins; 3 and 4 were coalesced away");
    assert.equal(batches.filter((list) => list.some((record) => record.removedNodes.length > 0)).length, 1, "the region was rebuilt exactly once");
    observer.disconnect();
  } finally {
    view.close();
  }
});

test("pointercancel and window blur each apply a held refresh exactly once", async () => {
  const view = createHarness();
  try {
    const doc = view.dom.window.document;
    view.postState(worktreeState(1));
    const changes = doc.getElementById("changes")!;
    const action = () => [...doc.querySelectorAll<HTMLButtonElement>(".change-file .file-action")]
      .find((button) => button.getAttribute("aria-label") === "暂存此文件")!;
    const label = () => doc.querySelector("#changes .changes-label")!.textContent!;
    const batches: MutationRecord[][] = [];
    const observer = new view.dom.window.MutationObserver((list) => batches.push(list));
    observer.observe(changes, { childList: true });
    const rebuilds = () => batches.filter((list) => list.some((record) => record.removedNodes.length > 0)).length;

    action().dispatchEvent(pointerEvent(view.dom.window, "pointerdown", { button: 0, isPrimary: true }));
    view.postState(worktreeState(2));
    assert.match(label(), /1 个工作区文件/);
    view.dom.window.dispatchEvent(pointerEvent(view.dom.window, "pointercancel", { button: 0, isPrimary: true }));
    await waitFor(() => rebuilds() === 1, "pointercancel applied the held state");
    assert.match(label(), /2 个工作区文件/);

    action().dispatchEvent(pointerEvent(view.dom.window, "pointerdown", { button: 0, isPrimary: true }));
    view.postState(worktreeState(3));
    assert.match(label(), /2 个工作区文件/);
    view.dom.window.dispatchEvent(new view.dom.window.Event("blur"));
    await waitFor(() => rebuilds() === 2, "window blur applied the held state");
    assert.match(label(), /3 个工作区文件/);
    assert.equal(action().isConnected, true);
    observer.disconnect();
  } finally {
    view.close();
  }
});

/**
 * Record-only: this is the known boundary of the 1s fallback, not desired
 * behaviour. Once the fallback rebuilds the row while the pointer is still
 * down, the release no longer reaches the original button, so the click is
 * intentionally sacrificed to keep the held state from staling forever. Do
 * not "fix" this by extending or removing the timeout.
 */
test("KNOWN BOUNDARY: a 1s+ press applies the held state and its release no longer clicks the replaced button", async () => {
  const view = createHarness();
  try {
    const doc = view.dom.window.document;
    view.postState(worktreeState(1));
    const action = () => [...doc.querySelectorAll<HTMLButtonElement>(".change-file .file-action")]
      .find((button) => button.getAttribute("aria-label") === "暂存此文件")!;
    const label = () => doc.querySelector("#changes .changes-label")!.textContent!;
    const row = action().closest(".change-file")!;
    const before = action();

    action().dispatchEvent(pointerEvent(view.dom.window, "pointerdown", { button: 0, isPrimary: true }));
    view.postState(worktreeState(2));
    await waitFor(() => !row.isConnected, "the 1s fallback applied the state while the pointer was still down");
    assert.match(label(), /2 个工作区文件/);
    assert.notEqual(action(), before, "the pressed button was replaced by the fallback rebuild");
    assert.equal(view.messages.filter((message) => message.type === "stageFile").length, 0, "no click reached the replaced button");

    // A late release must not apply the state a second time.
    view.dom.window.dispatchEvent(pointerEvent(view.dom.window, "pointerup", { button: 0, isPrimary: true }));
    await new Promise((resolve) => setTimeout(resolve, 25));
    assert.match(label(), /2 个工作区文件/);
  } finally {
    view.close();
  }
});

/**
 * The user asked for AI-generated commit messages in exactly two places:
 *
 *   1. a commit's context menu — `AI 生成 message…`; and
 *   2. the Staged Changes group — `✦ AI 生成 message 并提交暂存区`, next to
 *      unstage.
 *
 * The old draft-only entry (`AI 仅生成 message（不提交）`) is gone from both the
 * edit-stop banner and the Changes file list. This matrix keeps the per-state coverage the
 * old draft-entry test provided (idle with all/none/mixed staged, paused,
 * conflict, edit stop) but now asserts the absence of that entry and the exact
 * payloads of the two allowed ones. It is deliberately per region: a paused edit
 * stop must not grow a banner AI action while the normal Staged Changes entry
 * stays available.
 */
test("only the two allowed AI compose entries exist in every UI state", () => {
  const view = createHarness();
  try {
    // Icon buttons (`✦`, `↶`) carry their meaning in `aria-label`, not
    // textContent, so search both. Do not search `title`: ordinary buttons use
    // it for tooltip prose (the edit-stop 新建 commit tooltip mentions AI)
    // without being an AI entry.
    const buttonLabel = (button: HTMLButtonElement): string =>
      [button.textContent ?? "", button.getAttribute("aria-label") ?? ""].join(" ");
    const textButtons = (region: string, predicate: (text: string) => boolean): HTMLButtonElement[] =>
      [...view.dom.window.document.querySelectorAll(`${region} button`)]
        .filter((button) => predicate(buttonLabel(button as HTMLButtonElement))) as HTMLButtonElement[];
    const draftButtons = (region: string) => textButtons(region, (text) => text.includes("仅生成 message"));
    const aiButtons = (region: string) => textButtons(region, (text) => text.includes("AI"));

    const files = {
      both: [
        { path: "src/a.ts", staged: true, unstaged: false, indexKind: "add", conflicted: false },
        { path: "src/b.ts", staged: false, unstaged: true, worktreeKind: "modify", conflicted: false },
      ],
      stagedOnly: [{ path: "src/a.ts", staged: true, unstaged: false, indexKind: "add", conflicted: false }],
      workingOnly: [{ path: "src/b.ts", staged: false, unstaged: true, worktreeKind: "modify", conflicted: false }],
    };

    const cases: {
      name: string;
      expectStagedEntry: number;
      extra: Record<string, unknown>;
    }[] = [
      { name: "idle, all staged", expectStagedEntry: 1, extra: { hasStaged: true, hasUnstaged: false, stagedCount: 1, unstagedCount: 0, changes: files.stagedOnly } },
      { name: "idle, nothing staged", expectStagedEntry: 0, extra: { hasStaged: false, hasUnstaged: true, stagedCount: 0, unstagedCount: 1, changes: files.workingOnly } },
      { name: "idle, mixed", expectStagedEntry: 1, extra: { hasStaged: true, hasUnstaged: true, stagedCount: 1, unstagedCount: 1, changes: files.both } },
      { name: "rebase paused", expectStagedEntry: 1, extra: { rebaseInProgress: true, pausedReason: "paused", hasStaged: true, hasUnstaged: false, stagedCount: 1, unstagedCount: 0, changes: files.stagedOnly } },
      { name: "rebase paused, working only", expectStagedEntry: 0, extra: { rebaseInProgress: true, pausedReason: "paused", hasStaged: false, hasUnstaged: true, stagedCount: 0, unstagedCount: 1, changes: files.workingOnly } },
      { name: "conflict", expectStagedEntry: 1, extra: { rebaseInProgress: true, pausedReason: "conflict", conflictCount: 1, conflictFiles: ["src/a.ts"], hasStaged: true, hasUnstaged: true, stagedCount: 1, unstagedCount: 1, changes: files.both } },
      { name: "edit stop", expectStagedEntry: 1, extra: { rebaseInProgress: true, pausedReason: "edit", stoppedAt: a, hasStaged: true, hasUnstaged: false, stagedCount: 1, unstagedCount: 0, changes: files.stagedOnly } },
    ];

    for (const [index, item] of cases.entries()) {
      const next = state([a], 60 + index);
      Object.assign(next, item.extra);
      view.postState(next);

      // The draft-only entry is gone everywhere, including the Changes file
      // list and the edit-stop banner.
      assert.deepEqual(draftButtons("#changes"), [], `${item.name}: no draft-only entry in 源代码管理`);
      assert.deepEqual(draftButtons("#banner"), [], `${item.name}: no draft-only entry in the banner`);
      assert.deepEqual(aiButtons("#banner"), [], `${item.name}: no AI action in the banner, even at an edit stop`);

      const stagedEntries = aiButtons("#changes");
      assert.equal(stagedEntries.length, item.expectStagedEntry, `${item.name}: Staged Changes AI entry count`);
      if (item.expectStagedEntry) {
        assert.match(stagedEntries[0].getAttribute("aria-label") ?? "", /AI 生成 message 并提交暂存区/, `${item.name}: the staged entry keeps its label`);
        const header = stagedEntries[0].closest(".file-group-header") as HTMLElement;
        const headerButtons = [...header.querySelectorAll("button")];
        assert.equal(headerButtons.indexOf(stagedEntries[0]), 1, `${item.name}: the AI entry sits next to restore/unstage`);
        assert.equal(headerButtons[0].getAttribute("aria-label"), "撤销全部暂存", `${item.name}: its neighbour is still unstage`);
        stagedEntries[0].click();
        const posted = JSON.parse(JSON.stringify(view.messages.at(-1)));
        assert.equal(posted.type, "openCompose", `${item.name}: the staged entry opens Compose`);
        assert.equal(posted.mode, "staged", `${item.name}: it composes from the index`);
        assert.equal(posted.ai, true, `${item.name}: it is the AI entry`);
        assert.equal(posted.thenEdit, false, `${item.name}: it applies a commit, not an edit stop`);
        assert.equal("messageOnly" in posted, false, `${item.name}: the removed draft-only mode is not sent`);
      }

      // The other allowed entry is the commit context menu: executable outside
      // a pause, disabled with an explanation once a rebase is in progress.
      view.row(a).dispatchEvent(mouseEvent(view.dom.window, "contextmenu", { clientX: 10, clientY: 10 }));
      assert.deepEqual(draftButtons("#menu"), [], `${item.name}: no draft-only entry in the context menu`);
      const menuAi = textButtons("#menu", (text) => text.includes("AI 生成 message…"));
      assert.equal(menuAi.length, 1, `${item.name}: the single-commit menu has the one AI entry`);
      if (item.extra.rebaseInProgress) {
        assert.ok(menuAi[0].classList.contains("disabled"), `${item.name}: the AI entry is disabled during a paused rebase`);
        assert.equal(
          menuAi[0].title,
          "AI 生成 message… — 变基进行中；如需 AI message，请先暂存改动并使用暂存区的 ✦",
          `${item.name}: the tooltip keeps both the action and the staged route`
        );
        view.messages.length = 0;
        menuAi[0].click();
        assert.deepEqual(view.messages, [], `${item.name}: a disabled AI entry posts nothing`);
      } else {
        assert.equal(menuAi[0].classList.contains("disabled"), false, `${item.name}: the AI entry stays enabled normally`);
        menuAi[0].click();
        const fromMenu = JSON.parse(JSON.stringify(view.messages.at(-1)));
        assert.equal(fromMenu.type, "openCompose", `${item.name}: the menu opens Compose`);
        assert.equal(fromMenu.mode, "commit", `${item.name}: it composes for the commit`);
        assert.equal(fromMenu.hash, a, `${item.name}: it targets the right-clicked commit`);
        assert.equal(fromMenu.ai, true, `${item.name}: it is the AI entry`);
        assert.equal(fromMenu.thenEdit, false, `${item.name}: it rewrites the message`);
        assert.equal("messageOnly" in fromMenu, false, `${item.name}: the removed draft-only mode is not sent`);
      }
    }
  } finally {
    view.close();
  }
});

/**
 * The panel's group key is `staged`/`unstaged`; the host's restore vocabulary
 * is `staged`/`working` (`restoreWorktreeChange`). Posting the group key through
 * unchanged made every Changes-side restore fail host validation with
 * 缺少要恢复的文件状态, which is what clicking the untracked file's ⌫ reported.
 * These three actions are the whole surface that reaches `restoreFile`.
 */
test("every restore action posts the host's side vocabulary", () => {
  const view = createHarness();
  try {
    const next = state([a], 5);
    Object.assign(next, {
      hasStaged: true,
      hasUnstaged: true,
      stagedCount: 1,
      unstagedCount: 2,
      changes: [
        { path: "src/staged.ts", staged: true, unstaged: false, indexKind: "add", conflicted: false },
        { path: "src/modified.ts", staged: false, unstaged: true, worktreeKind: "modify", conflicted: false },
        { path: "tmp/untracked.bin", staged: false, unstaged: true, worktreeKind: "untracked", conflicted: false },
      ],
    });
    view.postState(next);
    const details = view.dom.window.document.querySelector(".changes-more") as HTMLDetailsElement;
    details.open = true;

    const actionFor = (path: string, label: string): HTMLButtonElement => {
      const row = [...view.dom.window.document.querySelectorAll(".change-file")]
        .find((candidate) => candidate.querySelector(".file-open")?.getAttribute("title") === path);
      assert.ok(row, `row for ${path} exists`);
      const action = [...row.querySelectorAll(".file-action")]
        .find((candidate) => candidate.getAttribute("aria-label") === label);
      assert.ok(action, `${label} exists on ${path}`);
      return action as HTMLButtonElement;
    };

    // ↶ in Changes: restore the working-tree half.
    actionFor("src/modified.ts", "恢复此文件的工作区改动").click();
    assert.deepEqual(JSON.parse(JSON.stringify(view.messages.at(-1))), {
      type: "restoreFile", path: "src/modified.ts", side: "working", deleteUntracked: false, source: "webview:worktree-mutation",
    });

    // ⌫ on an untracked file: the delete is the working-side restore plus the flag.
    actionFor("tmp/untracked.bin", "删除未跟踪文件").click();
    assert.deepEqual(JSON.parse(JSON.stringify(view.messages.at(-1))), {
      type: "restoreFile", path: "tmp/untracked.bin", side: "working", deleteUntracked: true, source: "webview:worktree-mutation",
    });

    // ↶ in Staged Changes: unstage, which is the one side that stays `staged`.
    actionFor("src/staged.ts", "撤销此文件的暂存").click();
    assert.deepEqual(JSON.parse(JSON.stringify(view.messages.at(-1))), {
      type: "restoreFile", path: "src/staged.ts", side: "staged", deleteUntracked: false, source: "webview:worktree-mutation",
    });
  } finally {
    view.close();
  }
});

test("locked run summary is compact and removes the expanded long rail", () => {
  const view = createHarness();
  try {
    const next = state([a, b, c], 3);
    const commits = next.commits as Array<Record<string, unknown>>;
    commits.forEach((commit, index) => { commit.locked = true; commit.author = ["alice", "bob", "carol"][index]; });
    Object.assign(next, { collapseLockedRuns: true });
    view.postState(next);
    const run = view.dom.window.document.querySelector(".locked-run") as HTMLDetailsElement;
    const summary = run.querySelector("summary")!;
    assert.match(summary.textContent ?? "", /^🔒 3 个已锁定 commit · 不会被推送 · alice 1 \/ bob 1 \/ carol 1$/);
    assert.doesNotMatch(summary.textContent ?? "", /[a-f0-9]{8}/i);
    assert.match(summary.getAttribute("aria-label") ?? "", /alice/);
    run.open = true;
    assert.equal(run.hasAttribute("open"), true, "CSS removes the long rail only while expanded");
  } finally {
    view.close();
  }
});

test("a locked run holding a not-yet-replayed commit says so after the author list", () => {
  const view = createHarness();
  try {
    const next = state([a, b, c], 5);
    const commits = next.commits as Array<Record<string, unknown>>;
    commits.forEach((commit, index) => { commit.locked = true; commit.author = ["alice", "bob", "carol"][index]; });
    // `b` is pending: Git has not replayed it yet, so the run must not look stable.
    Object.assign(next, { collapseLockedRuns: true, pendingHashes: [b] });
    view.postState(next);
    const summary = (view.dom.window.document.querySelector(".locked-run summary"))!;
    assert.match(
      summary.textContent ?? "",
      /^🔒 3 个已锁定 commit · 不会被推送 · alice 1 \/ bob 1 \/ carol 1 · 含待重放 commit$/,
      "the replay suffix follows the authors, separated by the same dot"
    );
    // The accessible name must carry the same fact; the row labels already say
    // 待重放, so the run summary dropping it silently was a real gap.
    const aria = summary.getAttribute("aria-label") ?? "";
    assert.match(aria, /尚未重放/, "the accessible name says the run is not fully replayed");
    assert.match(aria, /不会(被)?推送/, "and keeps the existing 'will not be pushed' fact");
  } finally {
    view.close();
  }
});

test("actual webview shows a dismissible recovery banner without hiding the commit list", () => {
  const view = createHarness();
  try {
    const pending = state([a, b, c], 4);
    Object.assign(pending, { recoveryNotice: "追加事务未完成，原始改动仍保存在 stash@{0}（stash: abc1234）。" });
    view.postState(pending);

    const banner = view.dom.window.document.getElementById("banner")!;
    assert.equal(banner.classList.contains("hidden"), false);
    assert.equal(banner.classList.contains("recovery"), true);
    assert.match(banner.textContent ?? "", /待恢复的改动/);
    assert.match(banner.textContent ?? "", /stash@\{0\}/);
    assert.equal(view.dom.window.document.querySelectorAll(".commit").length, 3, "stale bookkeeping never hides history");

    const buttons = [...banner.querySelectorAll("button")];
    buttons.find((button) => button.textContent === "打开日志")!.click();
    buttons.find((button) => button.textContent === "关闭提示")!.click();
    assert.deepEqual(
      view.messages.slice(-2).map((message) => message.type),
      ["openLogs", "dismissRecoveryNotice"]
    );

    const dismissed = { ...state([a, b, c], 5), recoveryNotice: undefined };
    view.postState(dismissed);
    assert.equal(view.dom.window.document.getElementById("banner")!.classList.contains("hidden"), true);
  } finally {
    view.close();
  }
});

test("actual webview disables generated Diff for a non-contiguous batch", () => {
  const view = createHarness();
  try {
    view.postState(state([a, b, c], 3));
    view.row(a).dispatchEvent(mouseEvent(view.dom.window, "click", { ctrlKey: true }));
    view.row(c).dispatchEvent(mouseEvent(view.dom.window, "click", { ctrlKey: true }));
    view.row(a).dispatchEvent(mouseEvent(view.dom.window, "contextmenu", { clientX: 10, clientY: 10 }));

    const generatedDiff = [...view.dom.window.document.querySelectorAll<HTMLButtonElement>("#menu button")]
      .find((button) => button.textContent?.includes("生成 Diff"));
    assert.ok(generatedDiff, "batch menu exposes the generated Diff action");
    assert.equal(generatedDiff.classList.contains("disabled"), true);
    assert.match(generatedDiff.getAttribute("aria-description") ?? "", /仅支持连续 commit/);
    generatedDiff.click();
    assert.equal(view.messages.some((message) => message.type === "bulkGenerateDiff"), false);
  } finally {
    view.close();
  }
});

test("a state without a commit list renders the banner and the reason instead of throwing", () => {
  // Four provider sites post `{type:"state", error}` with no `commits` at all:
  // no workspace folder, not a git repository, a failed `resolveRange`, and a
  // failed `getCommits` (the last one now also carries `...presentation`). The
  // render order is banner → context → changes → list, so the user already sees
  // the error and the upstream note when the list previously threw
  // `Cannot read properties of undefined (reading 'map')` — a half-rendered
  // screen plus a console error.
  const view = createHarness();
  try {
    const errors: unknown[] = [];
    view.dom.window.addEventListener("error", (event) => errors.push((event as ErrorEvent).error ?? "error"));

    view.postState({
      type: "state",
      error: "git rev-list origin/master...HEAD failed (128): fatal: ... is corrupt",
      rebaseInProgress: false,
      branchName: "master",
      upstreamRef: "origin/master",
      aheadCount: 0,
      behindCount: 0,
      upstreamNote: "无法计算与 origin/master 的领先/落后（fatal: ... is corrupt）",
      rangeLabel: "范围：upstream..HEAD",
    });

    const banner = view.dom.window.document.getElementById("banner")!;
    assert.match(banner.textContent ?? "", /git rev-list origin\/master\.\.\.HEAD failed/, "the reason is on screen");
    const context = view.dom.window.document.getElementById("context-text")!;
    assert.match(context.textContent ?? "", /↑\? ↓\?/, "the context bar rendered too");
    // The whole point: rendering completed rather than aborting in `renderList`.
    const list = view.dom.window.document.getElementById("list")!;
    assert.equal(list.querySelector(".empty")?.textContent, "没有可显示的 commit。", "the list renders its empty state, not a throw");
    assert.deepEqual(errors, [], "no uncaught error escaped render()");

    // The `rebaseInProgress` variant is strictly worse and must be covered too:
    // `renderBanner` reads `state.commits` to find the stopped commit, and it is
    // the first thing render() does — so the throw happens before the error text
    // is painted, leaving an empty banner. `resolveRange` / `getCommits` post
    // exactly this shape while a rebase is paused.
    view.postState({
      type: "state",
      error: "git rev-list origin/master...HEAD failed (128): fatal: ... is corrupt",
      rebaseInProgress: true,
      branchName: "master",
      upstreamRef: "origin/master",
      aheadCount: 0,
      behindCount: 0,
      upstreamNote: "无法计算与 origin/master 的领先/落后（fatal: ... is corrupt）",
      rangeLabel: "范围：upstream..HEAD",
    });
    // During a paused rebase the banner is the rebase banner, which does not
    // carry `error` (pre-existing precedence, unchanged here). The failure is
    // still visible through the context note, and the point of this half is that
    // neither the banner nor the list throws before painting.
    assert.match(banner.textContent ?? "", /变基进行中/, "the rebase banner painted");
    assert.match(context.textContent ?? "", /↑\? ↓\?/, "the note still reaches the context bar");
    assert.equal(list.querySelector(".empty")?.textContent, "没有可显示的 commit。", "and still renders a list");
    assert.deepEqual(errors, [], "no uncaught error escaped either render()");
  } finally {
    view.close();
  }
});

test("actual webview replaces the ahead/behind arrows with the reason when the range cannot be computed", () => {
  const view = createHarness();
  try {
    // `upstreamNote` and the real counts are mutually exclusive by construction.
    // Rendering "↑0 ↓0" next to "cannot compute the range" is the defect: 0/0
    // is indistinguishable from "in sync", so the note would lose.
    view.postState({ ...state([a, b, c], 2), branchName: "master", upstreamRef: "-evil/master", aheadCount: 0, behindCount: 0, rangeLabel: "范围：upstream..HEAD" });
    const text = () => view.dom.window.document.getElementById("context-text")!.textContent ?? "";
    assert.match(text(), /↑0 ↓0/, "the healthy shape still shows the real counts");

    view.postState({
      ...state([a, b, c], 3),
      branchName: "master",
      upstreamRef: "-evil/master",
      aheadCount: 0,
      behindCount: 0,
      upstreamNote: "无法计算与 -evil/master 的领先/落后（usage: git rev-list …）",
      rangeLabel: "范围：upstream..HEAD",
    });
    const shown = text();
    assert.equal(/↑0 ↓0/.test(shown), false, "the misleading zeroes are gone; saw " + shown);
    assert.match(shown, /↑\? ↓\?/, "the counts are marked unknown; saw " + shown);
    assert.match(shown, /无法计算与 -evil\/master 的领先\/落后/, "the reason is visible; saw " + shown);
  } finally {
    view.close();
  }
});

test("the menu grows from the pointer but skips the animation when opened from the keyboard", () => {
  const pointerView = createHarness();
  try {
    pointerView.postState(state([a, b, c], 3));
    const menu = pointerView.dom.window.document.getElementById("menu")!;
    pointerView.row(b).dispatchEvent(mouseEvent(pointerView.dom.window, "contextmenu", { clientX: 100, clientY: 200 }));
    assert.equal(menu.classList.contains("hidden"), false, "a pointer right-click opens the menu");
    // `openMenu` writes the clamped offset of the trigger point inside the menu;
    // jsdom reports zero-size boxes, so the value is "0px 0px" here, but the
    // shape and the property are what the CSS `transform-origin` consumes.
    assert.match(menu.style.getPropertyValue("--grv-origin"), /^\d+px \d+px$/, "the pop-in origin is set from the click point");
    assert.notEqual(menu.dataset.instant, "true", "a pointer menu keeps its entrance animation");
  } finally {
    pointerView.close();
  }

  const keyboardView = createHarness();
  try {
    keyboardView.postState(state([a, b, c], 3));
    const menu = keyboardView.dom.window.document.getElementById("menu")!;
    keyboardView.row(c).dispatchEvent(new keyboardView.dom.window.KeyboardEvent("keydown", {
      key: "ContextMenu",
      bubbles: true,
      cancelable: true,
    }));
    assert.equal(menu.classList.contains("hidden"), false, "the ContextMenu key opens the menu");
    assert.equal(menu.dataset.instant, "true", "a keyboard menu suppresses the entrance animation");
  } finally {
    keyboardView.close();
  }
});

// ------------------------------------------------- K1: menu truncation
test("every menu item keeps its full action name while its label may truncate", () => {
  const view = createHarness();
  try {
    const doc = view.dom.window.document;
    // Disable two actions so the disabled path and the normal path are both
    // represented: a disabled item's pointer title carries the action and the
    // reason, while its accessible name stays the untruncated action.
    view.postState({ ...state([a, b], 3), llmConfigured: false, hasStaged: false, hasUnstaged: false, changes: [] });
    view.row(b).dispatchEvent(mouseEvent(view.dom.window, "contextmenu", { clientX: 10, clientY: 10 }));
    const items = [...doc.querySelectorAll<HTMLButtonElement>("#menu button.item")];
    assert.ok(items.length > 0);
    for (const item of items) {
      const label = item.querySelector(".menu-label");
      assert.ok(label, `menu item "${item.textContent?.trim()}" has a shrinkable label`);
      const action = item.getAttribute("aria-label");
      assert.ok(action, "the full action is exposed as the accessible name");
      assert.equal(action, label.textContent?.trim(), "the accessible name is the untruncated action");
      if (item.getAttribute("aria-disabled") === "true") {
        const reason = item.getAttribute("aria-description") ?? "";
        assert.ok(item.title.includes(action), "a disabled item's pointer tooltip still exposes the full action");
        assert.ok(item.title.includes(reason), "a disabled item's pointer tooltip still exposes the reason");
        assert.notEqual(item.title, reason, "the truncatable action is not replaced by the reason");
      } else {
        assert.equal(item.title, action, "a normal item's title carries the full action");
      }
    }
    // The shortcut is a fixed-width tail, not part of the shrinkable label.
    const shortcut = items.find((item) => item.querySelector("kbd"));
    assert.ok(shortcut, "the shortcut-bearing item is still rendered");
    assert.equal(shortcut!.querySelector(".menu-label")?.nextElementSibling?.tagName, "KBD", "the shortcut follows the label");
  } finally {
    view.close();
  }
});

test("a second tooltip request within the grace window skips the 400ms anti-misfire delay", async () => {
  const view = createHarness();
  try {
    view.postState(state([a, b, c], 3));
    view.messages.length = 0;
    view.row(c).dispatchEvent(mouseEvent(view.dom.window, "mouseenter"));
    await new Promise((resolve) => setTimeout(resolve, 420));
    assert.deepEqual(
      view.messages.filter((message) => message.type === "requestDetail").map((message) => message.hash),
      [c],
      "the first hover still waits the full 400ms"
    );

    // The host answers, so the tooltip is actually on screen before the pointer
    // leaves. That is the path that teaches the next hover to skip the delay.
    view.postState({
      type: "detail",
      hash: c,
      author: "Carol",
      relDate: "1 hour ago",
      absDate: "today",
      stat: "1 file changed",
      message: "subject-c",
    });
    const tooltip = view.dom.window.document.getElementById("tooltip")!;
    assert.equal(tooltip.classList.contains("hidden"), false, "the first tooltip is visible before the pointer leaves");

    // Leaving hides the shown tooltip after its own 200ms grace and arms the window.
    view.row(c).dispatchEvent(mouseEvent(view.dom.window, "mouseleave"));
    await new Promise((resolve) => setTimeout(resolve, 240));
    assert.equal(tooltip.classList.contains("hidden"), true, "the shown tooltip really was hidden");
    view.messages.length = 0;

    view.row(b).dispatchEvent(mouseEvent(view.dom.window, "mouseenter"));
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.deepEqual(
      view.messages.filter((message) => message.type === "requestDetail").map((message) => message.hash),
      [b],
      "the next hover requests detail immediately instead of paying 400ms again"
    );
  } finally {
    view.close();
  }
});

test("opening a menu or leaving before the tooltip shows does not arm the instant window", async () => {
  const detailFor = (hash: string) => ({
    type: "detail",
    hash,
    author: "Author",
    relDate: "1 hour ago",
    absDate: "today",
    stat: "1 file changed",
    message: "subject",
  });

  // Path 1: `openMenu()` calls `hideTooltip()` even though no tooltip is on
  // screen. That must not masquerade as "the user just dismissed a tooltip".
  const menuView = createHarness();
  try {
    menuView.postState(state([a, b, c], 3));
    menuView.row(c).dispatchEvent(mouseEvent(menuView.dom.window, "contextmenu", { clientX: 10, clientY: 10 }));
    menuView.messages.length = 0;

    menuView.row(b).dispatchEvent(mouseEvent(menuView.dom.window, "mouseenter"));
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.deepEqual(
      menuView.messages.filter((message) => message.type === "requestDetail"),
      [],
      "a menu opened before the hover does not make the request immediate"
    );
    await new Promise((resolve) => setTimeout(resolve, 380));
    assert.deepEqual(
      menuView.messages.filter((message) => message.type === "requestDetail").map((message) => message.hash),
      [b],
      "the first hover after a menu open still pays the full 400ms"
    );
    menuView.postState(detailFor(b));
    const menuTooltip = menuView.dom.window.document.getElementById("tooltip")!;
    assert.notEqual(menuTooltip.dataset.instant, "true", "and the tooltip keeps its entrance animation");
  } finally {
    menuView.close();
  }

  // Path 2: a hover shorter than 400ms is cancelled before `requestDetail` is
  // ever posted, so `hideTooltip()` runs with the tooltip still hidden.
  const passView = createHarness();
  try {
    passView.postState(state([a, b, c], 3));
    passView.row(a).dispatchEvent(mouseEvent(passView.dom.window, "mouseenter"));
    await new Promise((resolve) => setTimeout(resolve, 100));
    passView.row(a).dispatchEvent(mouseEvent(passView.dom.window, "mouseleave"));
    await new Promise((resolve) => setTimeout(resolve, 240));
    assert.deepEqual(
      passView.messages.filter((message) => message.type === "requestDetail"),
      [],
      "the quick pass never requested detail, so no tooltip was shown"
    );
    passView.messages.length = 0;

    passView.row(c).dispatchEvent(mouseEvent(passView.dom.window, "mouseenter"));
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.deepEqual(
      passView.messages.filter((message) => message.type === "requestDetail"),
      [],
      "a hover that never showed a tooltip does not make the next request immediate"
    );
    await new Promise((resolve) => setTimeout(resolve, 380));
    assert.deepEqual(
      passView.messages.filter((message) => message.type === "requestDetail").map((message) => message.hash),
      [c],
      "the next hover still waits the full 400ms"
    );
    passView.postState(detailFor(c));
    const passTooltip = passView.dom.window.document.getElementById("tooltip")!;
    assert.notEqual(passTooltip.dataset.instant, "true", "and keeps its entrance animation too");
  } finally {
    passView.close();
  }
});

test("a status refresh keeps keyboard focus on the same commit row", () => {
  const view = createHarness();
  try {
    view.postState(state([a, b, c], 7));
    const first = view.row(b);
    first.focus();
    assert.equal(view.dom.window.document.activeElement, first, "the row really has focus before the poll");

    // The 1.5s poll resends the same state. It must be a no-op: rebuilding the
    // same DOM would drop focus to <body>.
    view.postState(state([a, b, c], 7));
    assert.equal(view.row(b), first, "an identical state does not rebuild the row");
    assert.equal(view.dom.window.document.activeElement, first, "focus survives a same-state poll");

    // A genuine commit-list change still rebuilds the rows, so the restoration
    // path has to find the row by data-hash rather than hold the removed node.
    view.postState(state([a, b, c, "d".repeat(40)], 8));
    const rebuilt = view.row(b);
    assert.notEqual(rebuilt, first, "the changed state really replaced the row node");
    assert.equal(view.dom.window.document.activeElement, rebuilt, "focus is restored to the rebuilt row");
    assert.equal((view.dom.window.document.activeElement as HTMLElement).dataset.hash, b);
  } finally {
    view.close();
  }
});

test("resending the same state does not mutate the banner or its live region", async () => {
  const view = createHarness();
  try {
    const banner = view.dom.window.document.getElementById("banner")!;
    const withError = { ...state([a, b, c], 7), error: "fatal: ... is corrupt" };
    view.postState(withError);
    const text = banner.textContent;
    const records: MutationRecord[] = [];
    const observer = new view.dom.window.MutationObserver((list) => records.push(...list));
    observer.observe(banner, { childList: true, subtree: true, characterData: true });
    view.postState({ ...withError });
    await new Promise((resolve) => setTimeout(resolve, 0));
    observer.disconnect();
    assert.deepEqual(records, [], `an identical state wrote the live region: ${records.length} mutations`);
    assert.equal(banner.textContent, text, "the error text is byte-for-byte unchanged");

    // The guard must not swallow a real change: new error text repaints.
    view.postState({ ...withError, error: "fatal: a different failure" });
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.match(banner.textContent ?? "", /a different failure/, "a changed error still repaints the banner");
  } finally {
    view.close();
  }
});

test("a refresh whose focused commit row disappeared moves focus to the list instead of throwing", () => {
  const view = createHarness();
  try {
    const errors: unknown[] = [];
    view.dom.window.addEventListener("error", (event) => errors.push((event as ErrorEvent).error ?? event));
    view.postState(state([a, b, c], 7));
    const row = view.row(b);
    row.focus();
    assert.equal(view.dom.window.document.activeElement, row);

    // b is gone after the refresh; the identity cannot be re-found.
    view.postState(state([a, c], 8));
    const active = view.dom.window.document.activeElement as HTMLElement;
    assert.equal(active.className.includes("commit-search"), true, "focus lands on the list's search control");
    assert.deepEqual(errors, [], "losing the focused row does not throw");
  } finally {
    view.close();
  }
});

test("a background webview does not pull focus back on a refresh", () => {
  const view = createHarness();
  try {
    view.postState(state([a, b, c], 7));
    view.row(b).focus();
    // The user moved to the editor: the webview document is no longer focused,
    // even though its last activeElement still points at the row.
    Object.defineProperty(view.dom.window.document, "hasFocus", { configurable: true, value: () => false });
    view.postState(state([a, b, c, "d".repeat(40)], 8));
    assert.equal(view.dom.window.document.activeElement, view.dom.window.document.body, "focus is not stolen back from the editor");
  } finally {
    view.close();
  }
});

test("the error banner is a tab stop only while it actually overflows", () => {
  const view = createHarness();
  try {
    const doc = view.dom.window.document;
    const banner = doc.getElementById("banner")!;
    const body = () => banner.querySelector<HTMLElement>(".banner-body")!;
    // jsdom has no layout, so the scroll geometry the CSS would produce at a
    // real viewport is supplied explicitly. The body is rebuilt on every state
    // change, so the getters live on the prototype and only answer for it.
    let scrollHeight = 400;
    Object.defineProperty(view.dom.window.HTMLElement.prototype, "scrollHeight", {
      configurable: true,
      get(this: HTMLElement) { return this.classList?.contains("banner-body") ? scrollHeight : 0; },
    });
    Object.defineProperty(view.dom.window.HTMLElement.prototype, "clientHeight", {
      configurable: true,
      get(this: HTMLElement) { return this.classList?.contains("banner-body") ? 200 : 0; },
    });

    view.postState({ ...state([a], 7), error: "fatal: " + "long ".repeat(200) });
    assert.equal(body().getAttribute("tabindex"), "0", "an overflowing banner body is keyboard reachable");
    body().focus();
    assert.equal(doc.activeElement, body(), "the scroll body can hold focus");
    // A still-overflowing body must keep focus across a content change.
    view.postState({ ...state([a], 8), error: "fatal: " + "long ".repeat(200) + "again" });
    assert.equal(doc.activeElement, body(), "focus survives a banner rebuild while it still scrolls");

    // Once the content fits, the body must leave the tab order.
    scrollHeight = 120;
    view.postState({ ...state([a], 9), error: "fatal: a short failure" });
    assert.equal(body().hasAttribute("tabindex"), false, "a fitting banner body is not a tab stop");
  } finally {
    view.close();
  }
});

test("focus on a collapsed locked run survives a list rebuild", () => {
  const view = createHarness();
  try {
    const doc = view.dom.window.document;
    const lockedState = (hashes: string[], revision: number) => {
      const next = state(hashes, revision);
      (next.commits as Array<Record<string, unknown>>).forEach((commit) => { commit.locked = true; });
      next.collapseLockedRuns = true;
      return next;
    };
    // Three consecutive locked commits collapse into one <details>/<summary>.
    view.postState(lockedState([a, b, c], 7));
    const first = doc.querySelector("details.locked-run > summary") as HTMLElement;
    assert.ok(first, "the locked run is collapsed");
    first.focus();
    assert.equal(doc.activeElement, first, "the summary holds focus");

    // A fourth (unlocked) commit rebuilds #list; the run's hash list and its
    // summary are still the same identity.
    const rebuiltState = state([a, b, c, "d".repeat(40)], 8);
    (rebuiltState.commits as Array<Record<string, unknown>>).slice(0, 3).forEach((commit) => { commit.locked = true; });
    rebuiltState.collapseLockedRuns = true;
    view.postState(rebuiltState);
    const rebuiltRun = doc.querySelector("details.locked-run") as HTMLDetailsElement;
    assert.ok(rebuiltRun, "the locked run is rebuilt");
    assert.notEqual(rebuiltRun.firstElementChild, first, "the summary node really was replaced");
    assert.equal(doc.activeElement, rebuiltRun.firstElementChild, "focus is restored to the rebuilt summary");
    assert.equal(rebuiltRun.dataset.lockedRun, [a, b, c].join(":"), "the run carries its stable hash-list key");
  } finally {
    view.close();
  }
});

test("a banner action that became disabled does not send focus to <body>", () => {
  const view = createHarness();
  try {
    const doc = view.dom.window.document;
    const editState = {
      ...state([a], 7),
      rebaseInProgress: true,
      conflictCount: 0,
      pausedReason: "edit",
      stoppedAt: a,
      totalSteps: 8,
      completedSteps: 3,
    };
    view.postState(editState);
    const continueButton = () => [...doc.querySelectorAll<HTMLButtonElement>("#banner .btn")].find((button) => button.textContent === "Continue")!;
    continueButton().focus();
    assert.equal(doc.activeElement, continueButton(), "Continue holds focus");

    // The same identity now exists but is disabled: focus() is a silent no-op.
    // The only enabled actions left are destructive (Skip / Abort), so the
    // restore must not land on them; the list's search control is the safe
    // fallback.
    view.postState({ ...editState, conflictCount: 2, conflictFiles: ["src/a.ts", "src/b.ts"], pausedReason: "conflict" });
    assert.equal(continueButton().disabled, true, "the conflict really disabled Continue");
    const search = doc.querySelector(".commit-search") as HTMLInputElement;
    assert.notEqual(doc.activeElement, doc.body, "focus does not silently fall to <body>");
    assert.equal((doc.activeElement as HTMLElement).classList.contains("danger-btn"), false, "focus never lands on a destructive action");
    assert.equal(doc.activeElement, search, "focus falls back to the search control");
  } finally {
    view.close();
  }
});

test("banner fallback never focuses a destructive action when only danger buttons remain", () => {
  const view = createHarness();
  try {
    const doc = view.dom.window.document;
    const editState = {
      ...state([a], 7),
      rebaseInProgress: true,
      conflictCount: 0,
      pausedReason: "edit",
      stoppedAt: a,
      totalSteps: 8,
      completedSteps: 3,
    };
    view.postState(editState);
    const continueButton = () => [...doc.querySelectorAll<HTMLButtonElement>("#banner .btn")].find((button) => button.textContent === "Continue")!;
    continueButton().focus();

    // Counting up the conflicts rebuilds the banner: Continue is disabled and
    // Skip / Abort are the only enabled banner actions.
    view.postState({ ...editState, conflictCount: 3, conflictFiles: ["src/a.ts", "src/b.ts", "src/c.ts"], pausedReason: "conflict" });
    const enabled = [...doc.querySelectorAll<HTMLButtonElement>("#banner .btn")].filter((button) => !button.disabled);
    assert.ok(enabled.length > 0, "the banner still has enabled actions");
    assert.equal(enabled.every((button) => button.classList.contains("danger-btn")), true, "every enabled banner action is destructive");
    const active = doc.activeElement as HTMLElement;
    assert.equal(active.classList.contains("danger-btn"), false, "no destructive action receives fallback focus");
    assert.equal(active.classList.contains("commit-search"), true, "focus goes to the search control instead");
  } finally {
    view.close();
  }
});

test("a vanished locked run falls back to search, not an unrelated run", () => {
  const view = createHarness();
  try {
    const doc = view.dom.window.document;
    // a/b/c and e/f/g are two locked runs separated by the unlocked d.
    const twoRuns = state([a, b, c, d, e, f, g], 7);
    (twoRuns.commits as Array<Record<string, unknown>>).forEach((commit, index) => { commit.locked = index !== 3; });
    twoRuns.collapseLockedRuns = true;
    view.postState(twoRuns);
    const runs = [...doc.querySelectorAll("details.locked-run")];
    assert.equal(runs.length, 2, "two locked runs render");
    const secondSummary = runs[1].firstElementChild as HTMLElement;
    secondSummary.focus();
    assert.equal(doc.activeElement, secondSummary, "the second run's summary holds focus");

    // Unlock e/f/g: the focused run disappears while the first run survives.
    const oneRun = state([a, b, c, d, e, f, g], 8);
    (oneRun.commits as Array<Record<string, unknown>>).forEach((commit, index) => { commit.locked = index < 3; });
    oneRun.collapseLockedRuns = true;
    view.postState(oneRun);
    assert.equal(doc.querySelectorAll("details.locked-run").length, 1, "only the first run remains");
    const firstSummary = doc.querySelector("details.locked-run > summary") as HTMLElement;
    assert.notEqual(doc.activeElement, firstSummary, "focus does not jump to an unrelated run's commit set");
    assert.equal((doc.activeElement as HTMLElement).classList.contains("commit-search"), true, "focus falls back to the search control");
  } finally {
    view.close();
  }
});

test("change and banner action identities are restored across their region rebuilds", () => {
  const view = createHarness();
  try {
    const doc = view.dom.window.document;
    const withChanges = { ...state([a], 7), hasStaged: true, hasUnstaged: true, stagedCount: 1, unstagedCount: 1, changes: [
      { path: "src/staged.ts", staged: true, unstaged: false, indexKind: "add", conflicted: false },
      { path: "src/working.ts", staged: false, unstaged: true, worktreeKind: "modify", conflicted: false },
    ] };
    view.postState(withChanges);
    const details = doc.querySelector(".changes-more") as HTMLDetailsElement;
    details.open = true;
    details.dispatchEvent(new view.dom.window.Event("toggle"));
    const changeAction = () => [...doc.querySelectorAll<HTMLButtonElement>(".change-file .file-action")]
      .find((button) => button.getAttribute("aria-label") === "暂存此文件")!;
    changeAction().focus();
    assert.equal(doc.activeElement, changeAction());
    const beforeChangeAction = changeAction();
    // Only the worktree counter changes: renderChanges() rebuilds the rows.
    view.postState({ ...withChanges, unstagedCount: 2 });
    assert.notEqual(changeAction(), beforeChangeAction, "the change action node was replaced");
    assert.equal(doc.activeElement, changeAction(), "the change action is re-found by path + group + action");

    const editState = { ...state([a], 8), rebaseInProgress: true, conflictCount: 0, pausedReason: "edit", stoppedAt: a, totalSteps: 8, completedSteps: 3 };
    view.postState(editState);
    const continueButton = () => [...doc.querySelectorAll<HTMLButtonElement>("#banner .btn")].find((button) => button.textContent === "Continue")!;
    continueButton().focus();
    const beforeContinue = continueButton();
    view.postState({ ...editState, completedSteps: 4 });
    assert.notEqual(continueButton(), beforeContinue, "the banner action node was replaced");
    assert.equal(doc.activeElement, continueButton(), "the banner action is re-found by data-action");
  } finally {
    view.close();
  }
});

test("an irrelevant state change leaves the banner live region untouched", async () => {
  const view = createHarness();
  try {
    const doc = view.dom.window.document;
    const banner = doc.getElementById("banner")!;
    const withError = { ...state([a, b, c], 7), error: "fatal: the same failure" };
    view.postState(withError);
    const body = banner.querySelector(".banner-body")!;
    const textNode = body.firstChild;
    const records: MutationRecord[] = [];
    const observer = new view.dom.window.MutationObserver((list) => records.push(...list));
    observer.observe(banner, { childList: true, subtree: true, characterData: true });
    // The global state signature differs (aheadCount), so render() runs; the
    // banner's own key is unchanged, and that is the guard under test.
    view.postState({ ...withError, aheadCount: 9 });
    await new Promise((resolve) => setTimeout(resolve, 0));
    observer.disconnect();
    assert.deepEqual(records, [], "the banner live region was not rewritten");
    assert.equal(body.firstChild, textNode, "the same text node is kept, not replaced");
    assert.equal(banner.textContent, "fatal: the same failure");
  } finally {
    view.close();
  }
});

test("resize re-evaluates whether the banner is a tab stop", () => {
  const view = createHarness();
  try {
    const doc = view.dom.window.document;
    const banner = doc.getElementById("banner")!;
    const body = () => banner.querySelector<HTMLElement>(".banner-body")!;
    let scrollHeight = 400;
    Object.defineProperty(view.dom.window.HTMLElement.prototype, "scrollHeight", {
      configurable: true,
      get(this: HTMLElement) { return this.classList?.contains("banner-body") ? scrollHeight : 0; },
    });
    Object.defineProperty(view.dom.window.HTMLElement.prototype, "clientHeight", {
      configurable: true,
      get(this: HTMLElement) { return this.classList?.contains("banner-body") ? 200 : 0; },
    });
    view.postState({ ...state([a], 7), error: "fatal: " + "long ".repeat(200) });
    assert.equal(body().getAttribute("tabindex"), "0", "overflowing at the initial size");
    // A viewport change does not change the state; only the resize listener can
    // re-decide. Shrinking the content below the box must remove the tab stop.
    scrollHeight = 120;
    view.dom.window.dispatchEvent(new view.dom.window.Event("resize"));
    assert.equal(body().hasAttribute("tabindex"), false, "resize removed a no-longer-needed tab stop");
    scrollHeight = 400;
    view.dom.window.dispatchEvent(new view.dom.window.Event("resize"));
    assert.equal(body().getAttribute("tabindex"), "0", "resize restored the tab stop when it overflows again");
  } finally {
    view.close();
  }
});

test("the tooltip pops in from the row-facing edge and flips its origin when placed above", () => {
  const view = createHarness();
  try {
    view.postState(state([a, b, c], 3));
    view.messages.length = 0;
    view.row(c).dispatchEvent(mouseEvent(view.dom.window, "mouseenter"));
    const detail = {
      type: "detail",
      hash: c,
      author: "Carol",
      relDate: "1 hour ago",
      absDate: "today",
      stat: "1 file changed",
      message: "subject-c",
    };
    view.postState(detail);
    const tooltip = view.dom.window.document.getElementById("tooltip")!;
    assert.equal(tooltip.classList.contains("hidden"), false, "the detail renders");
    assert.equal(tooltip.style.getPropertyValue("--grv-origin"), "left top", "below the row, it grows from its top edge");

    // jsdom always reports offsetHeight 0, so the real fit check cannot flip.
    // Shrinking the viewport below `topPos + th` makes the flip branch observable
    // without depending on layout that this environment does not implement.
    Object.defineProperty(view.dom.window, "innerHeight", { configurable: true, value: 1 });
    view.postState(detail);
    assert.equal(tooltip.style.getPropertyValue("--grv-origin"), "left bottom", "flipped above the row, it grows from its bottom edge");
  } finally {
    view.close();
  }
});

// ------------------------------------------------- N2: listbox semantics
test("the listbox owns only options and keeps a single roving tab stop", () => {
  const view = createHarness();
  try {
    const doc = view.dom.window.document;
    view.postState(state([a, b, c], 7));
    const listEl = doc.getElementById("list")!;
    const listbox = listEl.querySelector('[role="listbox"]') as HTMLElement | null;
    assert.ok(listbox, "the options live in a dedicated listbox");
    assert.equal(listEl.hasAttribute("role"), false, "#list is a plain container, not a second listbox");
    assert.equal(listbox!.getAttribute("aria-multiselectable"), "true", "Ctrl+Space multi-select is declared");
    assert.match(listbox!.getAttribute("aria-label") ?? "", /共 3 个 commit，显示 3 个/, "every visible option is counted");
    // The search field and the two timeline labels must not be listbox children.
    assert.equal(listbox!.querySelector("input, .list-controls, .timeline-end"), null, "controls and labels are outside the listbox");
    assert.equal(listEl.querySelector(":scope > .commit"), null, "options are not direct children of #list");
    assert.equal(listbox!.querySelectorAll(".commit").length, 3);

    // Ctrl+Space rebuilds the list, so re-query the live listbox every time.
    const tabStops = () => [...doc.querySelector('[role="listbox"]')!.querySelectorAll<HTMLElement>(".commit")].filter((row) => row.tabIndex === 0);
    assert.equal(tabStops().length, 1, "exactly one option is tabbable");
    assert.equal(tabStops()[0].dataset.hash, a, "the first option is the initial roving stop");

    // Ctrl+Space selects the active row without touching the roving rule.
    const active = () => doc.activeElement as HTMLElement;
    tabStops()[0].focus();
    active().dispatchEvent(new view.dom.window.KeyboardEvent("keydown", { key: " ", ctrlKey: true, bubbles: true, cancelable: true }));
    assert.deepEqual([...view.dom.window.__grvUiTrace().selectedHashes], [a], "the active row is selected");

    const press = (key: string) => active().dispatchEvent(new view.dom.window.KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
    press("ArrowDown");
    assert.equal(active().dataset.hash, b, "Down moves focus to the next option");
    assert.equal(tabStops().length, 1, "still a single roving stop");
    assert.equal(tabStops()[0].dataset.hash, b, "the roving stop follows focus");
    assert.deepEqual([...view.dom.window.__grvUiTrace().selectedHashes], [a], "moving focus does not change the selection");
    assert.equal(view.dom.window.__grvUiTrace().activeHash, b, "the active row is synchronized");

    press("End");
    assert.equal(active().dataset.hash, c, "End moves to the last option");
    press("ArrowUp");
    assert.equal(active().dataset.hash, b, "Up moves back one option");
    press("Home");
    assert.equal(active().dataset.hash, a, "Home moves to the first option");
    assert.deepEqual([...view.dom.window.__grvUiTrace().selectedHashes], [a], "navigation never mutates the selection");
  } finally {
    view.close();
  }
});

test("a collapsed locked run is a named listbox group and is excluded from the reachable count", () => {
  const view = createHarness();
  try {
    const doc = view.dom.window.document;
    const lockedState = state([a, b, c, d], 7);
    (lockedState.commits as Array<Record<string, unknown>>).slice(0, 3).forEach((commit) => { commit.locked = true; });
    lockedState.collapseLockedRuns = true;
    view.postState(lockedState);

    const listbox = doc.querySelector('[role="listbox"]') as HTMLElement;
    assert.ok(listbox, "the listbox wrapper exists");
    const run = listbox.querySelector("details.locked-run") as HTMLDetailsElement;
    assert.ok(run, "three locked commits collapse into a run");
    assert.equal(run.getAttribute("role"), "group", "the run is a group inside the listbox");
    const label = run.getAttribute("aria-label") ?? "";
    assert.match(label, /已锁定 3 个 commit/, "the group names its commit count");
    assert.match(label, /Author 1 1 个/, "the group names the author breakdown");
    assert.equal(run.open, false, "the run really is collapsed");
    assert.deepEqual(
      [...listbox.children].map((child) => child.getAttribute("role")),
      ["group", "option"],
      "the listbox only holds the group and the one reachable option"
    );
    const ariaLabel = listbox.getAttribute("aria-label") ?? "";
    assert.match(ariaLabel, /共 4 个 commit，显示 1 个/, "the reachable count excludes the folded options");
    assert.match(ariaLabel, /另有 3 个折叠在锁定区/, "the label explains the folded options instead of silently dropping them");
    const zero = () => [...listbox.querySelectorAll<HTMLElement>(".commit")].filter((row) => row.tabIndex === 0);
    assert.deepEqual(zero().map((row) => row.dataset.hash), [d], "the unfolded option is the roving stop");
    // The option's own accessible name is what a screen reader reads, so its
    // "共 N 项" must match the reachable options, not the repository.
    const reachableNames = () => [...listbox.querySelectorAll<HTMLElement>(".commit")]
      .filter((row) => !row.closest("details.locked-run") || (row.closest("details.locked-run") as HTMLDetailsElement).open)
      .map((row) => ({
        label: row.getAttribute("aria-label") ?? "",
        posinset: row.getAttribute("aria-posinset"),
        setsize: row.getAttribute("aria-setsize"),
      }));
    assert.match(reachableNames()[0].label, /^第 1 项，共 1 项，/, "a folded run leaves only the reachable option in the count");
    assert.deepEqual([reachableNames()[0].posinset, reachableNames()[0].setsize], ["1", "1"], "position and size describe the reachable set");

    // Expanding the run makes its options reachable; the announced count and
    // the roving stop must follow without a rebuild.
    run.open = true;
    run.dispatchEvent(new view.dom.window.Event("toggle"));
    assert.match(listbox.getAttribute("aria-label") ?? "", /显示 4 个/, "expanding updates the reachable count");
    assert.doesNotMatch(listbox.getAttribute("aria-label") ?? "", /折叠在锁定区/, "no folded remainder is claimed once expanded");
    assert.deepEqual(zero().map((row) => row.dataset.hash), [a], "the first now-reachable option becomes the roving stop");
    assert.deepEqual(
      reachableNames().map((entry) => [entry.posinset, entry.setsize]),
      [["1", "4"], ["2", "4"], ["3", "4"], ["4", "4"]],
      "option names and posinset/setsize follow the expanded reachable set"
    );
    assert.match(reachableNames()[3].label, /^第 4 项，共 4 项，/, "the last option is the fourth of four");
    run.open = false;
    run.dispatchEvent(new view.dom.window.Event("toggle"));
    assert.match(listbox.getAttribute("aria-label") ?? "", /显示 1 个.*另有 3 个折叠在锁定区/, "collapsing restores the folded count");
    assert.deepEqual(zero().map((row) => row.dataset.hash), [d], "the roving stop returns to a reachable option");
    assert.match(reachableNames()[0].label, /^第 1 项，共 1 项，/, "the option name shrinks back with the fold");
  } finally {
    view.close();
  }
});

// ------------------------------------------------- N6: dead change-row stop
test("change rows are not tab stops while their file controls remain reachable", () => {
  const view = createHarness();
  try {
    const doc = view.dom.window.document;
    view.postState({
      ...state([a], 7),
      hasStaged: true,
      hasUnstaged: true,
      stagedCount: 1,
      unstagedCount: 1,
      changes: [
        { path: "src/staged.ts", staged: true, unstaged: false, indexKind: "add", conflicted: false },
        { path: "src/working.ts", staged: false, unstaged: true, worktreeKind: "modify", conflicted: false },
      ],
    });
    const rows = [...doc.querySelectorAll<HTMLElement>(".change-file")];
    assert.equal(rows.length, 2);
    for (const row of rows) {
      assert.equal(row.hasAttribute("tabindex"), false, "a change row is not a tab stop");
      assert.equal(row.tabIndex, -1, "a change row is not focusable");
    }
    // The real controls are still there: open-diff plus per-file actions.
    const opens = [...doc.querySelectorAll<HTMLElement>(".change-file .file-open")];
    assert.equal(opens.length, 2, "each row keeps its open-diff button");
    assert.equal(doc.querySelectorAll(".change-file .file-action").length, 3, "the row actions remain");
    // `:focus-within` is what reveals the action cluster when one of those
    // controls has focus; dropping the row tabIndex must not drop this rule.
    const style = fs.readFileSync(path.join(root, "media", "style.css"), "utf8");
    assert.match(style, /\.change-file:focus-within \.file-actions\s*\{[^}]*opacity:\s*1/, "focus within the row still reveals its actions");
  } finally {
    view.close();
  }
});

// ------------------------------------------------- N5: icon button names
test("icon-only tooltip buttons carry their action as the accessible name", () => {
  const view = createHarness();
  try {
    view.postState(state([a, b, c], 3));
    // The tooltip only accepts detail for the row currently hovered.
    view.row(c).dispatchEvent(mouseEvent(view.dom.window, "mouseenter"));
    view.postState({
      type: "detail",
      hash: c,
      author: "Carol",
      relDate: "1 hour ago",
      absDate: "today",
      stat: "1 file changed",
      message: "subject-c",
    });
    const buttons = [...view.dom.window.document.querySelectorAll<HTMLButtonElement>("#tooltip .tip-actions .btn")];
    assert.equal(buttons.length, 2);
    assert.deepEqual(buttons.map((button) => button.textContent), ["⧉", "◫"], "the visible content stays the symbol");
    assert.deepEqual(buttons.map((button) => button.getAttribute("aria-label")), ["复制完整 message", "打开变更"], "the accessible name is the action, not the glyph");
    assert.deepEqual(buttons.map((button) => button.title), ["复制完整 message", "打开变更"], "title remains the pointer tooltip");
  } finally {
    view.close();
  }
});

// ------------------------------------------------- N9: disabled menu items
test("disabled menu items stay in the arrow cycle and explain themselves on activation", () => {
  const view = createHarness();
  try {
    const doc = view.dom.window.document;
    view.postState({ ...state([a, b], 3), llmConfigured: false, hasStaged: false, hasUnstaged: false, changes: [] });
    view.row(b).dispatchEvent(mouseEvent(view.dom.window, "contextmenu", { clientX: 10, clientY: 10 }));
    const menu = doc.getElementById("menu")!;
    const ai = [...menu.querySelectorAll<HTMLButtonElement>("button.item")]
      .find((button) => button.textContent?.includes("AI 生成 message"))!;
    assert.ok(ai, "the AI menu item exists");
    assert.equal(ai.getAttribute("aria-disabled"), "true", "disabled is exposed as aria-disabled");
    assert.equal(ai.hasAttribute("disabled"), false, "the native disabled attribute is gone, so the item can take focus");
    assert.equal(ai.disabled, false, "the button property is not native-disabled either");
    assert.match(ai.getAttribute("aria-description") ?? "", /配置 LLM/, "the reason is attached to the focusable item");
    assert.match(ai.title, /^AI 生成 message… — 请先配置 LLM。$/, "the pointer tooltip keeps the action and the reason");

    // Real arrow handling is `menuEl.onkeydown`; dispatch on the focused item so
    // the event bubbles like a key press does.
    const visited: string[] = [];
    for (let i = 0; i < 12; i++) {
      const current = doc.activeElement as HTMLElement;
      visited.push((current.textContent ?? "").trim());
      current.dispatchEvent(new view.dom.window.KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }));
    }
    assert.equal(visited.some((text) => text.includes("AI 生成 message")), true, "the disabled item is inside the focus cycle");
    assert.equal(visited.some((text) => text.includes("追加暂存区")), true, "the other disabled item is too");

    // Activation is refused: no action message, and the reason reaches the
    // existing polite live region.
    view.messages.length = 0;
    ai.focus();
    ai.click();
    assert.equal(view.messages.some((message) => message.type === "openCompose"), false, "a disabled item never executes its action");
    assert.match(doc.getElementById("live")?.textContent ?? "", /配置 LLM/, "the reason is announced instead");
    assert.equal(menu.classList.contains("hidden"), false, "the explanation leaves the menu open");
  } finally {
    view.close();
  }
});

// ------------------------------------------------- N15: code revert destinations
test("the commit menu offers both code-revert destinations and refuses locked or multi targets", () => {
  const view = createHarness();
  try {
    const doc = view.dom.window.document;
    view.postState(state([a, b], 3));
    const openMenu = (id: string) =>
      view.row(id).dispatchEvent(mouseEvent(view.dom.window, "contextmenu", { clientX: 10, clientY: 10 }));
    const findItem = (label: string) =>
      [...doc.querySelectorAll<HTMLButtonElement>("#menu button.item")]
        .find((button) => button.textContent?.includes(label));

    openMenu(b);
    const menuText = doc.getElementById("menu")!.textContent ?? "";
    assert.match(menuText, /代码回退/, "the menu names the new action group");
    assert.ok(
      menuText.indexOf("停靠在此 (edit)") < menuText.indexOf("代码回退至工作区"),
      "the revert group follows the squash/fixup/edit-stop actions instead of captioning them"
    );
    const worktree = findItem("代码回退至工作区");
    const index = findItem("代码回退至暂存区");
    assert.ok(worktree && index, "both destinations are present");
    assert.equal(worktree.getAttribute("aria-disabled"), null, "an unlocked commit can revert to the worktree");
    assert.equal(index.getAttribute("aria-disabled"), null, "an unlocked commit can revert to the index");

    worktree.click();
    assert.deepEqual(
      JSON.parse(JSON.stringify(view.messages.at(-1))),
      { type: "revertToWorktree", hash: b, source: "webview:ui" },
      "worktree item posts the target hash, not a stale selection"
    );
    openMenu(b);
    findItem("代码回退至暂存区")!.click();
    assert.deepEqual(
      JSON.parse(JSON.stringify(view.messages.at(-1))),
      { type: "revertToIndex", hash: b, source: "webview:ui" },
      "index item posts the target hash"
    );

    const locked = state([a, b], 3);
    (locked.commits as Array<Record<string, unknown>>)[1].locked = true;
    view.postState(locked);
    openMenu(b);
    const lockedWorktree = findItem("代码回退至工作区")!;
    const lockedIndex = findItem("代码回退至暂存区")!;
    assert.equal(lockedWorktree.getAttribute("aria-disabled"), "true", "a locked commit is refused");
    assert.equal(lockedIndex.getAttribute("aria-disabled"), "true", "both destinations are refused");
    assert.match(lockedWorktree.getAttribute("aria-description") ?? "", /目标已锁定/, "the reason names the lock");
    assert.match(lockedIndex.getAttribute("aria-description") ?? "", /目标已锁定/);
    const beforeLockedClick = view.messages.length;
    lockedWorktree.click();
    lockedIndex.click();
    assert.equal(view.messages.length, beforeLockedClick, "clicking a disabled revert item posts no mutation");

    const paused = state([a, b], 3);
    paused.rebaseInProgress = true;
    view.postState(paused);
    openMenu(b);
    assert.match(findItem("代码回退至工作区")!.getAttribute("aria-description") ?? "", /变基进行中/, "a paused rebase disables both destinations");

    view.postState(state([a, b], 3));
    view.row(a).dispatchEvent(mouseEvent(view.dom.window, "click", { ctrlKey: true }));
    view.row(b).dispatchEvent(mouseEvent(view.dom.window, "click", { ctrlKey: true }));
    openMenu(b);
    const batchWorktree = findItem("代码回退至工作区")!;
    const batchIndex = findItem("代码回退至暂存区")!;
    assert.equal(batchWorktree.getAttribute("aria-disabled"), "true", "a multi-selection is refused");
    assert.equal(batchIndex.getAttribute("aria-disabled"), "true", "both batch destinations are refused");
    assert.match(batchWorktree.getAttribute("aria-description") ?? "", /只支持单一 commit/, "the batch reason explains why");
    assert.match(batchIndex.getAttribute("aria-description") ?? "", /只支持单一 commit/);
    const beforeBatchClick = view.messages.length;
    batchWorktree.click();
    batchIndex.click();
    assert.equal(view.messages.length, beforeBatchClick, "clicking a disabled batch item posts no mutation");
  } finally {
    view.close();
  }
});

// ------------------------------------------------- B2-1: option name counts
test("option names count the reachable set when a filter hides rows", () => {
  const view = createHarness();
  try {
    const doc = view.dom.window.document;
    view.postState(state([a, b, c, d], 7));
    const search = doc.querySelector(".commit-search") as HTMLInputElement;
    search.value = "commit-2";
    search.dispatchEvent(new view.dom.window.Event("input", { bubbles: true }));
    const rows = [...doc.querySelectorAll<HTMLElement>(".commit")];
    assert.equal(rows.length, 1, "the filter leaves exactly one option");
    assert.match(rows[0].getAttribute("aria-label") ?? "", /^第 1 项，共 1 项，commit-2，/, "the only reachable option is first of one");
    assert.equal(rows[0].getAttribute("aria-posinset"), "1");
    assert.equal(rows[0].getAttribute("aria-setsize"), "1");
    assert.match(doc.querySelector('[role="listbox"]')!.getAttribute("aria-label") ?? "", /共 4 个 commit，显示 1 个，过滤后 1 个/, "the listbox label agrees with the option name");
  } finally {
    view.close();
  }
});

test("option names count the reachable set while commits are pending", () => {
  const view = createHarness();
  try {
    const doc = view.dom.window.document;
    view.postState({ ...state([a, b, c], 7), rebaseInProgress: true, pausedReason: "edit", stoppedAt: a, pendingHashes: [b] });
    const rows = [...doc.querySelectorAll<HTMLElement>(".commit")];
    assert.equal(rows.length, 3, "a pending boundary does not hide options");
    assert.deepEqual(
      rows.map((row) => row.getAttribute("aria-label")?.match(/^第 \d+ 项，共 \d+ 项，/)?.[0]),
      ["第 1 项，共 3 项，", "第 2 项，共 3 项，", "第 3 项，共 3 项，"],
      "pending rows still read as positions of the same reachable set"
    );
    assert.deepEqual(rows.map((row) => row.getAttribute("aria-setsize")), ["3", "3", "3"]);
  } finally {
    view.close();
  }
});

// ------------------------------------------------- B2-2: no-match AX
test("a no-match listbox exposes no text child and the empty message is hidden from AT", () => {
  const view = createHarness();
  try {
    const doc = view.dom.window.document;
    view.postState(state([a, b, c], 7));
    const search = doc.querySelector(".commit-search") as HTMLInputElement;
    search.value = "no-such-commit";
    search.dispatchEvent(new view.dom.window.Event("input", { bubbles: true }));
    const listbox = doc.querySelector('[role="listbox"]') as HTMLElement;
    assert.equal(listbox.querySelectorAll(".commit").length, 0, "no option matches");
    const empty = listbox.querySelector(".empty") as HTMLElement;
    assert.ok(empty, "the visual no-match message is still rendered");
    assert.equal(empty.getAttribute("role"), "presentation");
    assert.equal(empty.getAttribute("aria-hidden"), "true", "the message does not become a StaticText child of the listbox");
    assert.match(listbox.getAttribute("aria-label") ?? "", /显示 0 个，过滤后 0 个/, "the honest zero count remains on the listbox");
  } finally {
    view.close();
  }
});

// ------------------------------------------------- B2-3: batch menu initial focus
test("a batch menu starts focus on its first actionable item, not a disabled one", () => {
  const view = createHarness();
  try {
    const doc = view.dom.window.document;
    view.postState(state([a, b, c], 3));
    view.row(a).dispatchEvent(mouseEvent(view.dom.window, "click", { ctrlKey: true }));
    view.row(b).dispatchEvent(mouseEvent(view.dom.window, "click", { ctrlKey: true }));
    view.row(b).dispatchEvent(mouseEvent(view.dom.window, "contextmenu", { clientX: 10, clientY: 10 }));
    const menu = doc.getElementById("menu")!;
    const items = [...menu.querySelectorAll<HTMLButtonElement>("button.item")];
    assert.equal(items[0].getAttribute("aria-disabled"), "true", "the batch menu really starts with disabled items");
    const active = doc.activeElement as HTMLButtonElement;
    assert.match(active.textContent ?? "", /生成 Diff/, "initial focus is the first actionable item");
    assert.notEqual(active.getAttribute("aria-disabled"), "true", "the focused item is actionable");
    assert.equal(active.tabIndex, 0, "the roving stop is on the focused item");
    const disabledBefore = items.slice(0, items.indexOf(active));
    assert.equal(disabledBefore.every((item) => item.tabIndex === -1), true, "the skipped disabled items keep tabIndex -1 for the arrow cycle");
  } finally {
    view.close();
  }
});

// ------------------------------------------------- B2-4: filter + collapse
test("filtering a list whose supplied active hash is absent still collapses consecutive locked commits", () => {
  const view = createHarness();
  try {
    const doc = view.dom.window.document;
    // a / b / c are locked but separated by unlocked commits, so the initial
    // list has no run at all and the default roving row is the first locked
    // commit (a). Filtering removes the separators: the three locked commits
    // become adjacent and must merge into a collapsed run.
    const lockState = state([a, d, b, e, c], 7);
    const subjects = ["lock-a", "sep-1", "lock-b", "sep-2", "lock-c"];
    (lockState.commits as Array<Record<string, unknown>>).forEach((commit, index) => {
      commit.subject = subjects[index];
      commit.locked = index % 2 === 0;
    });
    lockState.collapseLockedRuns = true;
    view.postState(lockState);
    assert.equal(doc.querySelectorAll("details.locked-run").length, 0, "separated locked commits do not form a run yet");

    const search = doc.querySelector(".commit-search") as HTMLInputElement;
    const filter = (value: string) => {
      search.value = value;
      search.dispatchEvent(new view.dom.window.Event("input", { bubbles: true }));
    };
    filter("lock");
    assert.equal(doc.querySelectorAll(".commit").length, 3, "only the locked commits match");
    assert.equal(doc.querySelectorAll("details.locked-run").length, 1, "the newly adjacent locked commits merge into a collapsed run");
    filter("lock ");
    assert.equal(doc.querySelectorAll("details.locked-run").length, 1, "a second filter keystroke does not un-collapse the run");
    assert.equal(view.dom.window.__grvUiTrace().activeHash, undefined, "the default roving row is not promoted to a user active commit");
  } finally {
    view.close();
  }
});

// ------------------------------------------------- B2-5: empty list exception
test("an empty timeline has no listbox (documented exception to the reachable-count label)", () => {
  const view = createHarness();
  try {
    const doc = view.dom.window.document;
    view.postState({ ...state([], 7), commits: [], canonicalOrder: [] });
    // Documented exception: with no options there is no listbox to label; the
    // plain "没有可显示的 commit。" text is the whole surface.
    assert.equal(doc.querySelector("#list [role=listbox]"), null, "no empty listbox is invented");
    assert.equal(doc.querySelector("#list .empty")?.textContent, "没有可显示的 commit。");
  } finally {
    view.close();
  }
});

// -------------------------------------------------- F5 #3: menu origin/focus
test("a keyboard menu anchors to the rebuilt row and restores focus by hash", () => {
  const view = createHarness();
  try {
    const doc = view.dom.window.document;
    view.postState(state([a, b, c], 7));
    const oldRow = view.row(b);
    // The re-render replaces this node. A stale node reports the old (0,0)-style
    // rect; the live row reports a different one, so the menu position tells the
    // two paths apart.
    Object.defineProperty(oldRow, "getBoundingClientRect", {
      configurable: true,
      value: () => ({ left: 0, top: 0, right: 8, bottom: 4, width: 8, height: 4 }),
    });
    Object.defineProperty(view.dom.window.HTMLElement.prototype, "getBoundingClientRect", {
      configurable: true,
      value(this: HTMLElement) {
        if (this.classList?.contains("commit")) return { left: 120, top: 250, right: 320, bottom: 300, width: 200, height: 50 };
        return { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 };
      },
    });
    oldRow.focus();
    oldRow.dispatchEvent(new view.dom.window.KeyboardEvent("keydown", { key: "F10", shiftKey: true, bubbles: true, cancelable: true }));
    const menu = doc.getElementById("menu")!;
    assert.equal(menu.classList.contains("hidden"), false, "the menu opened");
    assert.equal(menu.style.left, "128px", "the menu anchors beside the live row, not the detached one");
    assert.equal(menu.style.top, "300px", "the menu anchors below the live row");
    menu.dispatchEvent(new view.dom.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    assert.equal(doc.activeElement, view.row(b), "Escape returns focus to the surviving row with the same hash");
  } finally {
    view.close();
  }
});

test("a pointer menu restores focus to the rebuilt row when Escape closes it", () => {
  const view = createHarness();
  try {
    const doc = view.dom.window.document;
    view.postState(state([a, b, c], 7));
    view.row(b).dispatchEvent(mouseEvent(view.dom.window, "contextmenu", { clientX: 100, clientY: 200 }));
    const menu = doc.getElementById("menu")!;
    assert.equal(menu.classList.contains("hidden"), false, "the pointer menu opened");
    assert.equal(menu.style.left, "100px", "a pointer menu still opens at the pointer");
    assert.equal(menu.style.top, "200px", "a pointer menu still opens at the pointer");
    menu.dispatchEvent(new view.dom.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    assert.equal(doc.activeElement, view.row(b), "Escape restores the pointer target row");
  } finally {
    view.close();
  }
});

// ------------------------------------------------ F5 #8: banner disabled actions
test("disabled amend/new banner actions stay in the tab order and explain why", () => {
  const view = createHarness();
  try {
    const doc = view.dom.window.document;
    const base = state([a, b, c], 7);
    view.postState({
      ...base,
      rebaseInProgress: true,
      pausedReason: "edit",
      stoppedAt: c,
      totalSteps: 3,
      completedSteps: 1,
      hasStaged: false,
      stagedCount: 0,
      unstagedCount: 0,
      changes: [],
    });
    const banner = doc.getElementById("banner")!;
    for (const action of ["amend-commit", "new-commit"]) {
      const button = banner.querySelector(`[data-action="${action}"]`) as HTMLButtonElement;
      assert.ok(button, `${action} exists`);
      assert.equal(button.disabled, false, `${action} is not natively disabled`);
      assert.equal(button.getAttribute("aria-disabled"), "true", `${action} is aria-disabled`);
      assert.equal(button.tabIndex, 0, `${action} is reachable with Tab`);
      assert.match(button.getAttribute("aria-description") ?? "", /暂存/, `${action} exposes its reason as a description`);
      assert.match(button.title, /暂存/, `${action} keeps the reason in the pointer tooltip`);
      button.focus();
      button.click();
    }
    assert.deepEqual(view.messages.filter((message) => message.type === "openCompose"), [], "a disabled action posts nothing");
  } finally {
    view.close();
  }
});

// ------------------------------------------- F5 #7: banner structure
test("banner actions live outside the scrolling diagnostic body", () => {
  const view = createHarness();
  try {
    const doc = view.dom.window.document;
    const base = state([a, b, c], 7);
    view.postState({
      ...base,
      rebaseInProgress: true,
      pausedReason: "conflict",
      stoppedAt: c,
      conflictCount: 2,
      conflictFiles: ["src/a.ts", "src/b.ts"],
      totalSteps: 3,
      completedSteps: 1,
    });
    const banner = doc.getElementById("banner")!;
    const body = banner.querySelector(".banner-body");
    const footer = banner.querySelector(".banner-footer");
    assert.ok(body, "the diagnostic content has its own scroll body");
    assert.ok(footer, "the actions have a fixed footer");
    assert.equal(banner.querySelector(".banner-actions")?.parentElement, footer, "the rebase actions sit in the footer");
    assert.equal(body!.contains(banner.querySelector(".banner-actions")), false, "the actions are not inside the scroll body");
    assert.deepEqual([...banner.querySelectorAll(".banner-actions .btn")].map((button) => button.textContent), ["Continue", "Skip（丢弃 patch）", "Abort"]);
    // The error banner has no action footer but must still place its text in a
    // body the banner can scroll independently.
    view.postState({ ...base, rebaseInProgress: false, error: "git failed" });
    assert.equal(doc.querySelector("#banner > .banner-body")?.textContent, "git failed", "the error text sits in the scroll body");
  } finally {
    view.close();
  }
});

// --------------------------------------------------- F5 #9/#10: copy
test("the locked-run summary is Chinese and matches its accessible description", () => {
  const view = createHarness();
  try {
    const doc = view.dom.window.document;
    const names = ["lawrence", "Sally", "Yan"];
    const base = state([a, b, c], 7);
    view.postState({
      ...base,
      collapseLockedRuns: true,
      commits: (base.commits as Array<Record<string, unknown>>)
        .map((commit, index) => ({ ...commit, locked: true, author: names[index] })),
    });
    const summary = doc.querySelector("details.locked-run > summary")!;
    const visible = summary.textContent ?? "";
    assert.match(visible, /3 个已锁定 commit/, "the count is written in the UI language");
    assert.match(visible, /不会被推送/, "the no-push guarantee is written in the UI language");
    assert.match(visible, /lawrence 1/);
    assert.match(visible, /Sally 1/);
    assert.match(visible, /Yan 1/);
    assert.doesNotMatch(visible, /\block\b|no push|×/, "no English fragments or count glyphs remain");
    assert.match(summary.getAttribute("aria-label") ?? "", /3 个 commit/, "the accessible name describes the same run");
  } finally {
    view.close();
  }
});

test("the expanded changes list is labelled for what it actually shows", () => {
  const view = createHarness();
  try {
    const doc = view.dom.window.document;
    view.postState({
      ...state([a, b, c], 7),
      hasStaged: true,
      stagedCount: 1,
      changes: [{ path: "src/a.ts", indexKind: "modify", worktreeKind: null, staged: true, unstaged: false }],
    });
    const summary = doc.querySelector(".changes-more > summary")!;
    assert.equal(summary.textContent, "源代码管理", "the visible label mirrors the source-control panel");
    assert.equal(summary.getAttribute("title"), "源代码管理", "the pointer tooltip uses the same label");
    assert.equal(summary.getAttribute("aria-label"), "源代码管理", "the accessible name uses the same label");
  } finally {
    view.close();
  }
});

test("the repository switcher lists every repo, marks the host selection, and posts the chosen root", () => {
  const view = createHarness();
  try {
    const doc = view.dom.window.document;
    const rootA = "/work/alpha";
    const rootB = "/work/beta";
    view.postState({
      ...state([a], 1),
      repositories: [
        { root: rootA, label: "alpha", title: rootA },
        { root: rootB, label: "beta", title: rootB },
      ],
      selectedRepository: rootB,
      workspaceFolderCount: 2,
    });

    const bar = doc.getElementById("repository-bar")!;
    const select = doc.getElementById("repository-select") as HTMLSelectElement;
    assert.equal(bar.classList.contains("hidden"), false, "multiple repos show the switcher");
    assert.equal(select.tagName, "SELECT", "a native select keeps keyboard support");
    assert.equal(select.getAttribute("aria-label"), "选择 Git 仓库");
    assert.deepEqual([...select.options].map((option) => option.textContent), ["alpha", "beta"]);
    assert.deepEqual([...select.options].map((option) => option.value), [rootA, rootB]);
    assert.deepEqual([...select.options].map((option) => option.title), [rootA, rootB]);
    assert.equal(select.value, rootB, "the host's persisted selection is shown");

    select.value = rootA;
    select.dispatchEvent(new view.dom.window.Event("change", { bubbles: true }));
    const posted = view.messages.filter((message) => message.type === "selectRepository");
    assert.equal(posted.length, 1, "one switch posts one message");
    assert.equal(posted[0].root, rootA);
    assert.equal(posted[0].source, "webview:ui");

    // A selection echo must update the native control without rebuilding it.
    const optionB = select.options[1];
    view.postState({
      ...state([a], 1),
      repositories: [
        { root: rootA, label: "alpha", title: rootA },
        { root: rootB, label: "beta", title: rootB },
      ],
      selectedRepository: rootB,
      workspaceFolderCount: 2,
    });
    assert.equal(select.options[1], optionB, "the option nodes survive a selection-only state");
    assert.equal(select.value, rootB);
  } finally {
    view.close();
  }
});

test("the switch is announced only after the host echo, and a rejection is announced", () => {
  const view = createHarness();
  try {
    const doc = view.dom.window.document;
    const select = doc.getElementById("repository-select") as HTMLSelectElement;
    const live = doc.getElementById("live")!;
    const rootA = "/work/alpha";
    const rootB = "/work/beta";
    const repositories = [
      { root: rootA, label: "alpha", title: rootA },
      { root: rootB, label: "beta", title: rootB },
    ];
    view.postState({
      ...state([a], 1),
      repositories,
      selectedRepository: rootB,
      workspaceFolderCount: 2,
    });
    assert.equal(live.textContent, "", "the first state is not announced as a switch");

    // The user moves the native control: this is an intent, not a confirmed
    // switch, so nothing is spoken until the host echoes the new selection.
    select.value = rootA;
    select.dispatchEvent(new view.dom.window.Event("change", { bubbles: true }));
    assert.equal(view.messages.filter((message) => message.type === "selectRepository").length, 1);
    assert.equal(live.textContent, "", "no success announcement before host acceptance");

    view.postState({
      ...state([a], 1),
      repositories,
      selectedRepository: rootA,
      workspaceFolderCount: 2,
    });
    assert.match(live.textContent, /已切换到仓库 alpha/);

    // A busy rejection is visible and announced exactly once: the host sends
    // the visible `inlineToast` (itself a polite live region) and then
    // `selectionRejected`, which only resets the control. Copying the reason
    // into `#live` as well would make a screen reader speak it twice.
    const toast = doc.getElementById("inline-toast")!;
    const rejection = "有 Git 操作正在进行，完成后再切换仓库。";
    select.value = rootB;
    select.dispatchEvent(new view.dom.window.Event("change", { bubbles: true }));
    view.dom.window.dispatchEvent(new view.dom.window.MessageEvent("message", {
      data: { type: "inlineToast", level: "warn", message: rejection, duration: 4000 },
    }));
    view.dom.window.dispatchEvent(new view.dom.window.MessageEvent("message", {
      data: { type: "selectionRejected", message: rejection, duration: 4000 },
    }));
    assert.equal(toast.textContent, rejection, "the visible toast carries the rejection");
    assert.equal(toast.classList.contains("hidden"), false, "the rejection toast is visible");
    assert.doesNotMatch(live.textContent, /正在进行/, "#live does not repeat the toast text");
    const announcementSurfaces = [live, toast];
    assert.equal(
      announcementSurfaces.filter((element) => (element.textContent ?? "").includes("正在进行")).length,
      1,
      "exactly one live region carries the rejection"
    );
    assert.equal(select.value, rootA, "the rejected selection is not left on screen");
  } finally {
    view.close();
  }
});

test("the repository bar stays hidden when there is no choice, but appears for several folders", () => {
  const view = createHarness();
  try {
    const bar = view.dom.window.document.getElementById("repository-bar")!;
    view.postState({
      ...state([a], 1),
      repositories: [{ root: "/work/only", label: "only", title: "/work/only" }],
      selectedRepository: "/work/only",
      workspaceFolderCount: 1,
    });
    assert.equal(bar.classList.contains("hidden"), true, "one folder and one repo need no switcher");

    view.postState({
      ...state([a], 2),
      repositories: [{ root: "/work/only", label: "only + sub", title: "/work/only" }],
      selectedRepository: "/work/only",
      workspaceFolderCount: 2,
    });
    assert.equal(bar.classList.contains("hidden"), false, "two folders are worth surfacing even when they share a repo");
  } finally {
    view.close();
  }
});
