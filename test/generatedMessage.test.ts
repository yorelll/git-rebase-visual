/**
 * The AI panel splits the generated text into Subject and Body on the first
 * line. Models regularly wrap their answer in a Markdown fence anyway — the
 * observed shape is a bare ``` as the first line, the real subject in the body,
 * and another ``` at the end. The prompt asks for plain text; the parser must
 * not trust that. These tests pin both halves of the defence, and they also pin
 * the shapes that must NOT be unwrapped (a body may legitimately contain a
 * fenced code block, and a colon-ended subject is not an introduction).
 */
import assert from "node:assert/strict";
import test from "node:test";
import { buildMessages, generatedTextSummary, normalizeCommitMessage } from "../src/llm/messageGen";

const SUBJECT = "feat(storage): rename the status field";
const BODY = "1. use the shared helper\n2. keep the public definition in sync";

test("a plain message is returned unchanged", () => {
  const message = `${SUBJECT}\n\n${BODY}`;
  assert.equal(normalizeCommitMessage(message), message);
});

test("a fenced message with a language tag is unwrapped", () => {
  assert.equal(
    normalizeCommitMessage("```text\n" + `${SUBJECT}\n\n${BODY}` + "\n```"),
    `${SUBJECT}\n\n${BODY}`
  );
});

test("a bare fence line is unwrapped", () => {
  assert.equal(
    normalizeCommitMessage("```\n" + `${SUBJECT}\n\n${BODY}` + "\n```\n"),
    `${SUBJECT}\n\n${BODY}`
  );
});

test("a preamble before the fence is dropped", () => {
  assert.equal(
    normalizeCommitMessage("Here is the commit message:\n```\n" + `${SUBJECT}\n\n${BODY}` + "\n```"),
    `${SUBJECT}\n\n${BODY}`
  );
});

test("an unterminated opening fence still yields the message", () => {
  assert.equal(
    normalizeCommitMessage("```\n" + `${SUBJECT}\n\n${BODY}`),
    `${SUBJECT}\n\n${BODY}`
  );
});

test("a code fence inside a body is content, not a wrapper", () => {
  const message = `${SUBJECT}\n\nExample:\n\`\`\`\nlog.info("x");\n\`\`\``;
  assert.equal(normalizeCommitMessage(message), message);
});

test("a colon-ended subject followed by a fenced body and more prose is not a preamble", () => {
  const message = "Update docs:\n\n```\nconst x = 1;\n```\n\nMore text follows.";
  assert.equal(normalizeCommitMessage(message), message);
});

test("a colon-ended subject that names no message is not a preamble", () => {
  const message = "Handle these cases:\n\n```\nconst x = 1;\n```";
  assert.equal(normalizeCommitMessage(message), message);
});

test("colon-ended subjects that merely mention message/output/following stay in the message", () => {
  for (const subjectLine of [
    "Update message:",
    "Improve error message:",
    "Fix the output:",
    "Handle the following:",
    "Explain the message flow:",
  ]) {
    const message = `${subjectLine}\n\n\`\`\`\nconst x = 1;\n\`\`\``;
    assert.equal(normalizeCommitMessage(message), message, subjectLine);
  }
});

test("a wrapper around a message whose body contains its own fence keeps the whole body", () => {
  const message = `\`\`\`\n${SUBJECT}\n\nExample:\n\`\`\`\nlog.info("x");\n\`\`\`\n\`\`\``;
  assert.equal(
    normalizeCommitMessage(message),
    `${SUBJECT}\n\nExample:\n\`\`\`\nlog.info("x");\n\`\`\``
  );
});

test("a four-backtick wrapper is unwrapped", () => {
  assert.equal(
    normalizeCommitMessage("````\n" + `${SUBJECT}\n\n${BODY}` + "\n````"),
    `${SUBJECT}\n\n${BODY}`
  );
});

test("a fenced block followed by prose is not treated as the whole message", () => {
  const message = "Here is the commit message:\n```\n" + `${SUBJECT}\n\n${BODY}` + "\n```\n\nHope this helps.";
  assert.equal(normalizeCommitMessage(message), message);
});

test("CRLF and surrounding blank lines are normalized", () => {
  assert.equal(
    normalizeCommitMessage("\r\n\r\n" + `${SUBJECT}\r\n\r\n${BODY}` + "\r\n\r\n"),
    `${SUBJECT}\n\n${BODY}`
  );
});

test("Subject/Body labels are removed when the model adds them", () => {
  assert.equal(
    normalizeCommitMessage(`Subject: ${SUBJECT}\n\nBody:\n${BODY}`),
    `${SUBJECT}\n\n${BODY}`
  );
});

test("a Body: line deeper in the message stays content", () => {
  const message = `${SUBJECT}\n\nIntro\n\nDetails\n\nBody: keep this line`;
  assert.equal(normalizeCommitMessage(message), message);
});

test("a fence with a spaced info string is still a wrapper", () => {
  assert.equal(
    normalizeCommitMessage("``` text/plain\n" + `${SUBJECT}\n\n${BODY}` + "\n```"),
    `${SUBJECT}\n\n${BODY}`
  );
});

test("the system prompt states the plain-text output contract", () => {
  const [system] = buildMessages("diff --git a/x b/x", {
    skillPath: "",
    diffMaxChars: 1000,
  });
  assert.match(system.content, /entire reply is the commit message/i);
  assert.match(system.content, /Nothing before it, nothing after it/i);
  assert.match(system.content, /Never wrap the message in Markdown code fences/i);
  assert.match(system.content, /The FIRST line is always the subject/i);
  assert.match(system.content, /may ask for a footer or trailer line/i);
  assert.match(system.content, /do not add a footer unless asked/i);
});

test("a footer written after the closing wrapper is kept, not dropped", () => {
  assert.equal(
    normalizeCommitMessage("```\n" + `${SUBJECT}\n\n${BODY}` + "\n```\nTICKET-12345"),
    `${SUBJECT}\n\n${BODY}\n\nTICKET-12345`
  );
});

test("a footer inside the wrapper stays the last line of the body", () => {
  assert.equal(
    normalizeCommitMessage("```\n" + `${SUBJECT}\n\n${BODY}\n\nTICKET-12345` + "\n```"),
    `${SUBJECT}\n\n${BODY}\n\nTICKET-12345`
  );
});

test("generatedTextSummary reports the last line of the raw and normalized text", () => {
  // Raw last line is the closing fence; normalized last line is the footer.
  // A mutant that printed the normalized line on both sides would fail here.
  const raw = `\`\`\`\n${SUBJECT}\n\n${BODY}\n\nTICKET-12345\n\`\`\``;
  const normalized = normalizeCommitMessage(raw);
  const summary = generatedTextSummary(raw, normalized);
  assert.match(summary, /末行="```"/);
  assert.match(summary, /规范化后.*末行="TICKET-12345"/);
  assert.doesNotMatch(summary, /未变更/);
  assert.match(generatedTextSummary("feat: x", "feat: x"), /未变更/);
});

test("a footer present both inside and outside the wrapper is not duplicated", () => {
  assert.equal(
    normalizeCommitMessage("```\n" + `${SUBJECT}\n\n${BODY}\n\nTICKET-12345` + "\n```\nTICKET-12345"),
    `${SUBJECT}\n\n${BODY}\n\nTICKET-12345`
  );
});

test("generatedTextSummary keeps the tail of a long last line", () => {
  const line = "x".repeat(100) + "TICKET-12345";
  const summary = generatedTextSummary(line, line);
  assert.ok(summary.includes("…"), "the long line is truncated");
  assert.match(summary, /TICKET-12345/);
});
