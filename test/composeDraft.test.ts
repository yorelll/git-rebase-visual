/**
 * The compose panel's message split, exercised through its real script.
 *
 * The previous version of this file re-implemented the join in the test, so it
 * could pass while the panel was wrong. It did: `readComposeDocument()` once
 * handed the panel an unevaluated template literal, the split saw a literal
 * backslash-n, and this mirror test stayed green. The tests below evaluate the
 * template the extension actually ships and dispatch the same `openCompose`
 * message the provider posts, so they fail with the panel, not beside it.
 */
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import test from "node:test";
import { JSDOM } from "jsdom";

const root = path.resolve(__dirname, "..");

/** The shipped compose document, with the two production interpolations filled. */
function composeDocument(): string {
  const source = fs.readFileSync(path.join(root, "src", "ui", "composePanel.ts"), "utf8");
  const start = source.indexOf("<!doctype html>");
  const end = source.indexOf("</html>", start);
  assert.ok(start >= 0 && end > start, "compose panel template is present");
  const raw = source.slice(start, end + "</html>".length);
  return new Function("nonce", "webview", `return \`${raw}\`;`)("test-nonce", { cspSource: "test-csp" }) as string;
}

function openPanel(): JSDOM {
  const dom = new JSDOM(composeDocument(), {
    runScripts: "dangerously",
    url: "https://compose.test/",
    beforeParse(window) {
      // The panel posts its first `composeReady` before any message arrives.
      (window as any).acquireVsCodeApi = () => ({
        postMessage: () => undefined,
        getState: () => undefined,
        setState: () => undefined,
      });
    },
  });
  return dom;
}

/**
 * Delivers the host's `openCompose` payload and reads what the real handler put
 * in the fields. `original` is the only input these cases vary; the rest is the
 * minimum payload the panel needs to accept a target.
 */
function split(dom: JSDOM, original: string): { subject: string; body: string; counter: string } {
  dom.window.dispatchEvent(
    new dom.window.MessageEvent("message", {
      data: {
        type: "openCompose",
        mode: "commit",
        hash: "a".repeat(40),
        ai: false,
        original,
        trailers: "",
        sessionId: "commit:subject:apply:write",
        revision: 1,
      },
    })
  );
  const document = dom.window.document;
  return {
    subject: (document.getElementById("subject") as HTMLInputElement).value,
    body: (document.getElementById("body") as HTMLTextAreaElement).value,
    counter: document.getElementById("counter")!.textContent ?? "",
  };
}

function withPanel(run: (dom: JSDOM) => void): void {
  const dom = openPanel();
  try {
    run(dom);
  } finally {
    dom.window.close();
  }
}

test("a multi-line message becomes a subject and a body without the blank separator", () => {
  withPanel((dom) => {
    const result = split(dom, "feat: subject line\n\nBody line one\nBody line two");
    assert.equal(result.subject, "feat: subject line");
    assert.equal(result.body, "Body line one\nBody line two");
  });
});

test("an overlong first line stays whole in Subject instead of being split or truncated", () => {
  withPanel((dom) => {
    const longSubject = `feat: ${"x".repeat(80)}`;
    const result = split(dom, `${longSubject}\n\nBody`);
    assert.equal(result.subject, longSubject, "the whole first line is the subject");
    assert.equal(result.subject.length, longSubject.length);
    assert.equal(result.body, "Body");
    // The panel's counter is a guideline, not a truncation: it shows the real
    // length and the caller decides what to do about it.
    assert.equal(result.counter, `${longSubject.length}/72`);
  });
});

test("a single-line message leaves the body empty", () => {
  withPanel((dom) => {
    const result = split(dom, "fix: one line only");
    assert.equal(result.subject, "fix: one line only");
    assert.equal(result.body, "");
  });
});

test("an empty message clears both fields", () => {
  withPanel((dom) => {
    const result = split(dom, "");
    assert.equal(result.subject, "");
    assert.equal(result.body, "");
    assert.equal(result.counter, "0/72");
  });
});

test("CRLF, LF and a mix of both are normalised before the split", () => {
  withPanel((dom) => {
    const result = split(dom, "Subject\r\n\r\nBody one\r\nBody two\nBody three");
    assert.equal(result.subject, "Subject");
    assert.equal(result.body, "Body one\nBody two\nBody three");
  });
});

test("a message without a blank separator still puts the rest in Body", () => {
  withPanel((dom) => {
    const result = split(dom, "Subject\nBody");
    assert.equal(result.subject, "Subject");
    assert.equal(result.body, "Body");
  });
});
