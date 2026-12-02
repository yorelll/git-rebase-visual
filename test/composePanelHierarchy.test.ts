/**
 * The two Compose panels used to look almost identical even though their jobs
 * differ. In the AI panel the blue primary button was always `应用`, while
 * `生成` sat at the far left with secondary styling; the user could not tell
 * which action moved the workflow forward. The edit panel has no generation
 * stage at all, so `应用` is its only primary action.
 *
 * These tests execute the real document produced by `ComposePanel` in JSDOM and
 * assert the hierarchy at each stage: generate is primary until there is a
 * draft, apply is primary once the user has a draft to apply, and the edit
 * panel only ever promotes apply. They also guard the keyboard path and the
 * VS Code theme tokens so the visual change is not bought with an accessibility
 * regression.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import { installVscodeStub, resetStub, vscodeStub } from "./helpers/vscodeStub";

installVscodeStub();

const { ComposePanel } = require("../src/ui/composePanel") as typeof import("../src/ui/composePanel");

interface FakePanel {
  title: string;
  posted: any[];
  webview: {
    html: string;
    onDidReceiveMessage(fn: (message: any) => void): { dispose(): void };
    postMessage(message: any): Promise<boolean>;
    asWebviewUri(uri: unknown): unknown;
    cspSource: string;
  };
  onDidDispose(fn: () => void): { dispose(): void };
  reveal(): void;
  dispose(): void;
}

function createPanelHarness(): { panels: FakePanel[]; restore(): void } {
  const panels: FakePanel[] = [];
  const original = vscodeStub.window.createWebviewPanel;
  (vscodeStub.window as any).createWebviewPanel = () => {
    const handlers: ((message: any) => void)[] = [];
    let disposed: (() => void) | undefined;
    const panel: FakePanel = {
      title: "",
      posted: [],
      webview: {
        html: "",
        onDidReceiveMessage(fn) { handlers.push(fn); return { dispose() {} }; },
        async postMessage(message) { panel.posted.push(message); return true; },
        asWebviewUri: (uri) => uri,
        cspSource: "",
      },
      onDidDispose(fn) { disposed = fn; return { dispose() {} }; },
      reveal() {},
      dispose() { disposed?.(); },
    };
    panels.push(panel);
    return panel as any;
  };
  return { panels, restore: () => { (vscodeStub.window as any).createWebviewPanel = original; } };
}

interface Page {
  window: JSDOM["window"];
  dom: JSDOM;
  messages: any[];
  close(): void;
}

function loadPage(html: string): Page {
  const dom = new JSDOM(html, { runScripts: "outside-only", url: "https://compose.test/" });
  const { window } = dom;
  const messages: any[] = [];
  Object.defineProperty(window, "acquireVsCodeApi", {
    value: () => ({
      postMessage: (message: any) => { messages.push(message); return true; },
      getState: () => undefined,
      setState: () => undefined,
    }),
  });
  Object.defineProperty(window, "confirm", { value: () => false });
  const script = window.document.querySelector("script")?.textContent ?? "";
  assert.ok(script, "the compose document carries its inline script");
  window.eval(script);
  return { window, dom, messages, close: () => window.close() };
}

function payload(ai: boolean) {
  return {
    mode: "commit",
    hash: "a".repeat(40),
    thenEdit: false,
    ai,
    original: "feat: original\n\nbody",
    trailers: "",
    subject: "feat: original",
    revision: 7,
  };
}

function deliver(page: Page, session: { sessionId: string; revision: number }, ai: boolean): void {
  page.window.dispatchEvent(new page.window.MessageEvent("message", {
    data: { type: "openCompose", ...payload(ai), sessionId: session.sessionId, revision: session.revision },
  }));
}

function byId<T extends HTMLElement>(page: Page, id: string): T {
  const element = page.window.document.getElementById(id) as T | null;
  assert.ok(element, `#${id} exists`);
  return element;
}

function classState(page: Page) {
  return {
    body: page.window.document.body.className,
    generatePrimary: byId<HTMLButtonElement>(page, "generate").classList.contains("primary"),
    applyPrimary: byId<HTMLButtonElement>(page, "apply").classList.contains("primary"),
    hint: byId(page, "stage-hint").textContent ?? "",
    aiVisible: byId<HTMLElement>(page, "ai").style.display !== "none",
  };
}

/**
 * Inline `style.display = ""` does not override a stylesheet `display:none`, so
 * visibility assertions must read the computed value JSDOM resolves from the
 * real generated document, not just the attribute the script happened to set.
 */
function displayState(page: Page, id: string): { inline: string; computed: string } {
  const element = byId<HTMLElement>(page, id);
  return {
    inline: element.style.display,
    computed: page.window.getComputedStyle(element).display,
  };
}

function open(ai: boolean): {
  page: Page;
  html: string;
  session: { sessionId: string; revision: number };
  restore(): void;
} {
  resetStub();
  const harness = createPanelHarness();
  const panel = new ComposePanel(vscodeStub.Uri.file("/tmp/grv-ext") as any, () => undefined);
  panel.open(payload(ai) as any);
  const session = (panel as any).activeSession();
  assert.ok(session, "the host session opened");
  const html = harness.panels[0].webview.html;
  const page = loadPage(html);
  deliver(page, session, ai);
  return {
    page,
    html,
    session,
    restore() {
      page.close();
      panel.dispose();
      harness.restore();
    },
  };
}

test("the AI panel promotes 生成 until a draft exists, then promotes 应用", () => {
  const opened = open(true);
  try {
    const { page } = opened;
    assert.match(page.window.document.body.className, /mode-ai/, "the document identifies the AI mode");
    assert.match(byId(page, "title").textContent ?? "", /AI 生成 commit message/, "the title names the AI workflow");
    const initial = classState(page);
    assert.equal(initial.aiVisible, true, "the supplemental AI input is visible");
    assert.equal(initial.generatePrimary, true, "生成 is the initial primary action");
    assert.equal(initial.applyPrimary, false, "应用 is not promoted before there is a draft");
    assert.match(initial.hint, /生成/, "the hint names the current step");
    assert.match(initial.hint, /应用/, "the hint also names the destination step");
    assert.equal(byId<HTMLButtonElement>(page, "generate").disabled, false, "生成 is available");
    assert.equal(byId<HTMLButtonElement>(page, "apply").disabled, false, "应用 is available for the original message");

    const subject = byId<HTMLInputElement>(page, "subject");
    subject.value = "feat: edited by hand";
    subject.dispatchEvent(new page.window.Event("input", { bubbles: true }));
    const edited = classState(page);
    assert.equal(edited.applyPrimary, true, "a manual edit creates a draft, so 应用 becomes primary");
    assert.equal(edited.generatePrimary, false, "生成 becomes secondary once a draft exists");

    page.window.dispatchEvent(new page.window.MessageEvent("message", {
      data: { type: "genResult", text: "feat: generated\n\nbody" },
    }));
    const generated = classState(page);
    assert.equal(generated.applyPrimary, true, "a generated draft makes 应用 primary");
    assert.equal(generated.generatePrimary, false, "生成 is now the secondary regeneration action");
    assert.match(generated.hint, /应用/, "the hint tells the user what to do with the draft");
  } finally {
    opened.restore();
  }
});

test("the AI panel keeps 生成 as the current step while the draft is streaming", () => {
  const opened = open(true);
  try {
    const { page } = opened;
    byId<HTMLButtonElement>(page, "generate").click();
    const started = classState(page);
    assert.match(started.hint, /正在生成/, "the hint changes as soon as generation starts, before any delta");
    assert.equal(started.generatePrimary, true, "生成 is promoted while the request is running");
    assert.equal(started.applyPrimary, false, "应用 is not promoted while generation is in flight");
    assert.equal(byId<HTMLButtonElement>(page, "apply").disabled, true, "应用 cannot commit a partial draft while generating");
    page.window.dispatchEvent(new page.window.MessageEvent("message", {
      data: { type: "genDelta", text: "feat: partial" },
    }));

    const streaming = classState(page);
    assert.equal(streaming.generatePrimary, true, "生成 remains the promoted current step while streaming");
    assert.equal(streaming.applyPrimary, false, "a partial stream is not yet a draft to apply");
    assert.match(streaming.hint, /正在生成/, "the hint says generation is still running");
    assert.equal(byId<HTMLButtonElement>(page, "generate").disabled, true, "生成 is visibly busy");

    page.window.dispatchEvent(new page.window.MessageEvent("message", {
      data: { type: "genResult", text: "feat: complete\n\nbody" },
    }));
    const complete = classState(page);
    assert.equal(complete.generatePrimary, false, "生成 hands over once the draft is complete");
    assert.equal(complete.applyPrimary, true, "应用 becomes primary only when the draft is complete");
    assert.equal(byId<HTMLButtonElement>(page, "apply").disabled, false, "应用 is re-enabled for the completed draft");
    assert.match(complete.hint, /应用/, "the hint names the completed draft's destination");
  } finally {
    opened.restore();
  }
});

test("a cancelled or failed generation restores the correct hierarchy", () => {
  for (const type of ["genCancelled", "genError"]) {
    const opened = open(true);
    try {
      const { page } = opened;
      byId<HTMLButtonElement>(page, "generate").click();
      assert.equal(classState(page).applyPrimary, false, `${type}: 应用 stays secondary while generating`);
      assert.equal(byId<HTMLButtonElement>(page, "apply").disabled, true, `${type}: 应用 cannot fire mid-generation`);
      page.window.dispatchEvent(new page.window.MessageEvent("message", {
        data: { type, message: "boom" },
      }));
      const cancelled = classState(page);
      assert.equal(cancelled.generatePrimary, true, `${type}: 生成 is primary again`);
      assert.equal(cancelled.applyPrimary, false, `${type}: no draft exists, so 应用 is not promoted`);
      assert.doesNotMatch(cancelled.hint, /正在生成/, `${type}: the stale streaming hint is cleared`);
      assert.equal(byId<HTMLButtonElement>(page, "generate").disabled, false, `${type}: 生成 is available again`);
      assert.equal(byId<HTMLButtonElement>(page, "apply").disabled, false, `${type}: 应用 is usable again`);
      const restore = displayState(page, "restore");
      assert.notEqual(restore.computed, "none", `${type}: the restore-original action is actually visible`);
      assert.equal(restore.inline, "inline-block", `${type}: the visibility override is explicit`);
    } finally {
      opened.restore();
    }
  }
});

test("恢复到生成前 is visible after a generated draft and restores the user's draft", () => {
  const opened = open(true);
  try {
    const { page } = opened;
    assert.equal(displayState(page, "restore").computed, "none", "the restore action starts hidden");
    const subject = byId<HTMLInputElement>(page, "subject");
    subject.value = "feat: mine";
    subject.dispatchEvent(new page.window.Event("input", { bubbles: true }));
    byId<HTMLButtonElement>(page, "generate").click();

    page.window.dispatchEvent(new page.window.MessageEvent("message", {
      data: { type: "genResult", text: "feat: generated\n\nbody" },
    }));
    const generated = displayState(page, "restore");
    assert.equal(generated.inline, "inline-block", "genResult exposes the restore action explicitly");
    assert.notEqual(generated.computed, "none", "the stylesheet no longer hides the restore action");

    byId<HTMLButtonElement>(page, "restore").click();
    assert.equal(subject.value, "feat: mine", "restoring returns the draft captured before generation");
    assert.equal(displayState(page, "restore").computed, "inline-block", "the action works while visible");
  } finally {
    opened.restore();
  }
});

test("switching targets mid-generation clears the busy state instead of wedging 应用", () => {
  const opened = open(true);
  try {
    const { page, session } = opened;
    page.messages.length = 0;
    byId<HTMLButtonElement>(page, "generate").click();
    deliver(page, { sessionId: session.sessionId + ":other", revision: session.revision + 1 }, true);

    assert.ok(
      page.messages.some((message) => message.type === "cancelGeneration"),
      "the abandoned request is cancelled as the target changes"
    );
    const switched = classState(page);
    assert.equal(byId<HTMLButtonElement>(page, "generate").disabled, false, "生成 is usable on the new target");
    assert.equal(byId<HTMLButtonElement>(page, "apply").disabled, false, "应用 is not disabled forever");
    assert.doesNotMatch(switched.hint, /正在生成/, "the stale streaming hint is gone");
  } finally {
    opened.restore();
  }
});

test("switching targets resets the generation label instead of claiming 重新生成", () => {
  const opened = open(true);
  try {
    const { page, session } = opened;
    // A failed generation leaves the label at 重新生成 without creating a draft,
    // so a subsequent target switch is allowed and must reset the label.
    byId<HTMLButtonElement>(page, "generate").click();
    page.window.dispatchEvent(new page.window.MessageEvent("message", {
      data: { type: "genError", message: "boom" },
    }));
    assert.equal(byId(page, "generate").textContent, "重新生成", "a failed attempt still offers regeneration");

    deliver(page, { sessionId: session.sessionId + ":other", revision: session.revision + 1 }, true);
    assert.equal(byId(page, "generate").textContent, "生成", "a different target has no draft, so its first action is 生成");
    assert.equal(byId<HTMLButtonElement>(page, "generate").disabled, false, "生成 is available on the new target");
  } finally {
    opened.restore();
  }
});

test("the edit panel has a single primary action and no generation controls", () => {
  const opened = open(false);
  try {
    const { page, session } = opened;
    assert.match(page.window.document.body.className, /mode-edit/, "the document identifies the edit mode");
    assert.match(byId(page, "title").textContent ?? "", /编辑 commit message/, "the title names the edit workflow");
    const state = classState(page);
    assert.equal(state.aiVisible, false, "the AI-only section stays hidden");
    assert.equal(state.applyPrimary, true, "应用 is the only primary action");
    assert.equal(state.generatePrimary, false, "生成 is never promoted in the edit panel");
    assert.equal(state.hint, "", "no generation hint is shown");
    // The attribute is only present after an AI session has run on this page;
    // asserting it on a fresh edit document would pass even if the cleanup in
    // `syncHierarchy` were removed.
    deliver(page, session, true);
    assert.equal(
      byId<HTMLButtonElement>(page, "generate").hasAttribute("aria-describedby"),
      true,
      "an AI session describes 生成 with the model input"
    );
    deliver(page, session, false);
    assert.equal(
      byId<HTMLButtonElement>(page, "generate").hasAttribute("aria-describedby"),
      false,
      "returning to the edit panel removes the now-dangling description"
    );
    assert.equal(classState(page).aiVisible, false, "the AI section is hidden again");
    assert.equal(byId<HTMLButtonElement>(page, "apply").disabled, false, "应用 remains available");
  } finally {
    opened.restore();
  }
});

test("the hierarchy keeps keyboard apply, generation and focus styling intact", () => {
  const opened = open(true);
  try {
    const { page, html } = opened;
    const actions = page.window.document.querySelector(".actions");
    assert.equal(actions?.getAttribute("role"), "group", "the footer is an explicit action group");
    assert.match(actions?.getAttribute("aria-label") ?? "", /操作/, "the group has an accessible name");
    assert.equal(byId(page, "stage-hint").getAttribute("aria-live"), "polite", "stage changes are announced without interrupting");
    assert.equal(byId(page, "subject").hasAttribute("autofocus"), true, "the subject keeps keyboard focus on open");
    assert.match(html, /button:focus-visible[^{]*\{[^}]*--vscode-focusBorder/, "focus rings still use the VS Code focus token");
    assert.match(html, /button\.primary\{[^}]*--vscode-button-background/, "the primary action uses the VS Code button token");
    assert.match(html, /button(?:\.secondary|:not\(\.primary\))?[^{]*\{[^}]*--vscode-button-secondaryBackground/, "secondary actions use the secondary token");
    assert.match(html, /button:disabled\{[^}]*opacity/, "disabled controls remain visibly distinct");

    // Ctrl/Cmd+Enter still applies, and the generated draft is what is sent.
    page.window.dispatchEvent(new page.window.MessageEvent("message", {
      data: { type: "genResult", text: "feat: generated\n\nbody" },
    }));
    page.messages.length = 0;
    page.window.document.dispatchEvent(new page.window.KeyboardEvent("keydown", {
      key: "Enter",
      ctrlKey: true,
      bubbles: true,
      cancelable: true,
    }));
    const apply = page.messages.find((message) => message.type === "apply");
    assert.ok(apply, "Ctrl/Cmd+Enter posts apply");
    assert.match(apply.message, /^feat: generated/, "the applied message is the draft on screen");

    page.messages.length = 0;
    byId<HTMLButtonElement>(page, "generate").click();
    const generate = page.messages.find((message) => message.type === "generate");
    assert.ok(generate, "生成 still posts its generate request");
    assert.equal(generate.hash, "a".repeat(40), "生成 targets the open session's commit");
  } finally {
    opened.restore();
  }
});
