/**
 * The Compose panel splits text on the first line. A model that wraps its whole
 * answer in a Markdown fence used to put "```" into Subject and the real
 * subject into Body. The host normalizes the final text, and the page also
 * unwraps a *complete* wrapper defensively.
 *
 * The page-level cleanup must not touch legitimate content: a body may contain
 * a fenced code block, and the same `set()` path renders the original commit
 * message, a restored draft, and the text sent by Apply. These tests pin all
 * four paths, so the fallback cannot trade one corruption for another.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import { installVscodeStub, resetStub, vscodeStub } from "./helpers/vscodeStub";

installVscodeStub();

const { ComposePanel } = require("../src/ui/composePanel") as typeof import("../src/ui/composePanel");

const FENCED_BODY = 'Example:\n```\nlog.info("x");\n```';

interface Page {
  window: JSDOM["window"];
  dom: JSDOM;
  messages: any[];
  close(): void;
}

function loadPage(html: string, state?: () => unknown): Page {
  const dom = new JSDOM(html, { runScripts: "outside-only", url: "https://compose.test/" });
  const { window } = dom;
  const messages: any[] = [];
  Object.defineProperty(window, "acquireVsCodeApi", {
    value: () => ({
      postMessage: (message: any) => { messages.push(message); return true; },
      getState: () => (state ? state() : undefined),
      setState: () => undefined,
    }),
  });
  Object.defineProperty(window, "confirm", { value: () => false });
  const script = window.document.querySelector("script")?.textContent ?? "";
  assert.ok(script, "the compose document carries its inline script");
  window.eval(script);
  return { window, dom, messages, close: () => window.close() };
}

interface OpenOptions {
  ai?: boolean;
  original?: string;
  draft?: string;
}

function openPanel(options: OpenOptions = {}): {
  page: Page;
  session: { sessionId: string; revision: number };
  readonly messages: any[];
  close(): void;
} {
  resetStub();
  const original = vscodeStub.window.createWebviewPanel;
  let panel: any;
  (vscodeStub.window as any).createWebviewPanel = () => {
    const handlers: ((message: any) => void)[] = [];
    panel = {
      title: "",
      posted: [],
      webview: {
        html: "",
        onDidReceiveMessage(fn: (message: any) => void) { handlers.push(fn); return { dispose() {} }; },
        async postMessage(message: any) { panel.posted.push(message); return true; },
        asWebviewUri: (uri: unknown) => uri,
        cspSource: "",
      },
      onDidDispose() { return { dispose() {} }; },
      reveal() {},
      dispose() {},
    };
    return panel;
  };
  const payload = {
    mode: "commit",
    hash: "a".repeat(40),
    thenEdit: false,
    ai: options.ai ?? true,
    original: options.original ?? "feat: original\n\nbody",
    trailers: "",
    subject: "feat: original",
    revision: 7,
  };
  const compose = new ComposePanel(vscodeStub.Uri.file("/tmp/grv-ext") as any, () => undefined);
  compose.open(payload as any);
  const session = (compose as any).activeSession();
  assert.ok(session, "the host session opened");
  const ctxKey = `${session.sessionId}|${session.revision}`;
  const page = loadPage(
    panel.webview.html,
    options.draft === undefined
      ? undefined
      : () => ({ draft: options.draft, ctxKey, dirty: true })
  );
  page.window.dispatchEvent(new page.window.MessageEvent("message", {
    data: { type: "openCompose", ...payload, sessionId: session.sessionId, revision: session.revision },
  }));
  return {
    page,
    session,
    get messages() { return page.messages; },
    close: () => { page.close(); (vscodeStub.window as any).createWebviewPanel = original; },
  };
}

function value(page: Page, id: string): string {
  const element = page.window.document.getElementById(id) as HTMLInputElement | HTMLTextAreaElement | null;
  assert.ok(element, `#${id} exists`);
  return element.value;
}

function click(page: Page, id: string): void {
  const element = page.window.document.getElementById(id) as HTMLElement | null;
  assert.ok(element, `#${id} exists`);
  element.click();
}

test("a fenced genResult fills Subject with the real subject and strips the fences", () => {
  const { page, close } = openPanel();
  try {
    page.window.dispatchEvent(new page.window.MessageEvent("message", {
      data: { type: "genResult", text: "```\nfeat(storage): rename the status field\n\n1. use the shared helper\n2. keep the definition in sync\n```" },
    }));
    assert.equal(value(page, "subject"), "feat(storage): rename the status field");
    assert.equal(value(page, "body"), "1. use the shared helper\n2. keep the definition in sync");
  } finally {
    close();
  }
});

test("a fenced genResult with a language tag is unwrapped by the page too", () => {
  const { page, close } = openPanel();
  try {
    page.window.dispatchEvent(new page.window.MessageEvent("message", {
      data: { type: "genResult", text: "```text\nfix: guard the empty diff\n\nExplain why.\n```" },
    }));
    assert.equal(value(page, "subject"), "fix: guard the empty diff");
    assert.equal(value(page, "body"), "Explain why.");
  } finally {
    close();
  }
});

test("a generated body that contains a fenced code block keeps the closing fence", () => {
  const { page, close } = openPanel();
  try {
    page.window.dispatchEvent(new page.window.MessageEvent("message", {
      data: { type: "genResult", text: `fix: guard the empty diff\n\n${FENCED_BODY}` },
    }));
    assert.equal(value(page, "subject"), "fix: guard the empty diff");
    assert.equal(value(page, "body"), FENCED_BODY);
  } finally {
    close();
  }
});

test("the edit panel renders an original message with a fenced body unchanged", () => {
  const { page, close } = openPanel({
    ai: false,
    original: `fix: guard the empty diff\n\n${FENCED_BODY}`,
  });
  try {
    assert.equal(value(page, "subject"), "fix: guard the empty diff");
    assert.equal(value(page, "body"), FENCED_BODY);
  } finally {
    close();
  }
});

test("a restored draft with a fenced body is not damaged", () => {
  const draft = `fix: guard the empty diff\n\n${FENCED_BODY}`;
  const { page, close } = openPanel({ draft });
  try {
    assert.equal(value(page, "subject"), "fix: guard the empty diff");
    assert.equal(value(page, "body"), FENCED_BODY);
  } finally {
    close();
  }
});

test("Apply sends the body with its code fence intact", () => {
  const { page, messages, close } = openPanel();
  try {
    page.window.dispatchEvent(new page.window.MessageEvent("message", {
      data: { type: "genResult", text: `fix: guard the empty diff\n\n${FENCED_BODY}` },
    }));
    click(page, "apply");
    const applied = messages.filter((message: any) => message?.type === "apply").pop();
    assert.ok(applied, "Apply posted a message");
    assert.equal(applied.message, `fix: guard the empty diff\n\n${FENCED_BODY}`);
  } finally {
    close();
  }
});
