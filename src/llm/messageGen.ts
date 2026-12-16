import * as fs from "fs";
import { git } from "../git/gitRunner";
import { ChatMessage, LlmConfig, LlmRequestOptions, streamChat } from "./client";

const BASE_PROMPT = `You are an expert software engineer writing a git commit message.
Given the diff of a single commit, produce a concise, conventional commit message.

Output contract (strict):
- Your entire reply is the commit message. Nothing before it, nothing after it.
- The FIRST line is always the subject: a short imperative summary under 72 characters.
- Optionally, a blank line, then a body explaining what changed and why.
- Never wrap the message in Markdown code fences (no \`\`\` lines).
- Never add labels such as "Subject:" or "Body:", never add a preamble like "Here is the commit message", and never add commentary, apologies, or sign-offs.
- Additional guidelines or user instructions may ask for a footer or trailer line (for example an issue id or "Fixes:"). If they do, keep it as the last lines of the body, inside the message; do not add a footer unless asked.
- Additional user guidelines below refine the wording, language, and conventions; they never change this output contract.

Correct shape:
feat(storage): rename the status field

Explain what changed and why.

Wrong shapes: a \`\`\` fence around the message; a sentence introducing it; a labelled subject/body pair.`;

/**
 * Returns the diff introduced by a single commit (parent..commit).
 *
 * `hash` reaches `git show` as a positional, and this command keeps parsing
 * options after one: `git show --no-color --format= --output=<file>` exits 0 and
 * writes that file (measured). The 40-hex assertion below is the argument-level
 * defence: a validated commit id cannot be option-shaped, so no marker is
 * needed.
 */
export async function getCommitDiff(cwd: string, hash: string): Promise<string> {
  if (!/^[0-9a-f]{40}$/i.test(hash)) {
    throw new Error("getCommitDiff: hash must be a full 40-hex commit id");
  }
  return git(["show", "--no-color", "--format=", hash], { cwd });
}

/** Diff of staged changes (the index). */
export async function getStagedDiff(cwd: string): Promise<string> {
  return git(["diff", "--cached", "--no-color"], { cwd });
}

/** Diff of all working-tree changes vs HEAD (tracked files). */
export async function getWorkingDiff(cwd: string): Promise<string> {
  return git(["diff", "HEAD", "--no-color"], { cwd });
}

/**
 * Normalizes the text returned by the model before it reaches the Compose
 * panel. Models regularly wrap the message in a Markdown fence, add a
 * "Here is the commit message:" preamble, or label the parts; the panel splits
 * on the first line, so a single leading fence turns the subject into "```"
 * and pushes the real subject into the body. See the unit tests for the
 * shapes this must preserve (a fenced code block *inside* a body is content).
 */
export function normalizeCommitMessage(text: string): string {
  let value = text.replace(/^﻿/, "").replace(/\r\n?/g, "\n");
  value = trimBlankLines(value);

  // Peel up to two wrapper layers: models occasionally fence a fenced answer.
  for (let pass = 0; pass < 2; pass++) {
    const lines = value.split("\n");
    const bounds = fenceBounds(lines);
    if (!bounds) {
      // Unterminated opening fence: everything after it is the message.
      const open = lines.findIndex((line) => fenceMarker(line) !== undefined);
      if (open === 0) {
        value = trimBlankLines(lines.slice(1).join("\n"));
        continue;
      }
      break;
    }
    const inner = lines.slice(bounds.open + 1, bounds.close).join("\n");
    const prefix = lines.slice(0, bounds.open);
    const after = lines.slice(bounds.close + 1);
    // A wrapper is only a wrapper when nothing meaningful follows it; a
    // "Subject:" line followed by a body code fence and more prose is a real
    // message, not an introduction plus a fenced answer.
    const onlyBlankAfter = after.every((line) => !line.trim());
    if (
      inner.trim() &&
      (bounds.open === 0 || (onlyBlankAfter && isPreamble(prefix)))
    ) {
      // Keep whatever follows the closing fence: a required footer line (an
      // issue id, "Fixes:") often lands outside the block. Dropping it
      // silently is worse than leaving a stray sentence for the user to edit.
      const trailing = trimBlankLines(after.join("\n"));
      const body = trimBlankLines(inner);
      value =
        bounds.open === 0 && trailing && !body.endsWith(trailing)
          ? `${body}\n\n${trailing}`
          : body;
      continue;
    }
    break;
  }

  // "Subject: …" / "Body: …" labels are not part of the message.
  const labelled = value.split("\n");
  labelled[0] = labelled[0].replace(/^(?:commit message|subject)\s*:\s*/i, "");
  // A "Body:" label only belongs directly under the subject; the same words
  // later in the message are content.
  const bodyIndex = labelled.findIndex(
    (line, index) => index > 0 && index <= 2 && /^body\s*:\s*/i.test(line)
  );
  if (bodyIndex > 0) {
    const rest = labelled[bodyIndex].replace(/^body\s*:\s*/i, "");
    if (rest.trim()) {
      labelled[bodyIndex] = rest;
    } else {
      labelled.splice(bodyIndex, 1);
    }
  }
  return trimBlankLines(labelled.join("\n"));
}

interface FenceMarker {
  char: string;
  length: number;
  /** A line with an info string ("```js") opens a block; it never closes one. */
  info: boolean;
}

/**
 * Structural summary of the raw and normalized model output for the session
 * log. It answers "did the model omit the footer, or did normalization drop
 * it?" without writing the whole message to the log: compare the last line of
 * each side. Truncated to keep each log line short.
 */
export function generatedTextSummary(raw: string, normalized: string): string {
  const lastLine = (text: string): string => {
    const lines = text
      .replace(/\r\n?/g, "\n")
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean);
    if (!lines.length) {
      return "(empty)";
    }
    const line = lines[lines.length - 1];
    // Keep the tail: a footer or issue id at the end is what matters.
    const chars = Array.from(line);
    return chars.length > 80 ? `…${chars.slice(-80).join("")}` : line;
  };
  const unchanged = raw === normalized ? "（未变更）" : "";
  return `LLM 输出 ${raw.length} 字符，末行="${lastLine(raw)}"；规范化后 ${normalized.length} 字符，末行="${lastLine(normalized)}"${unchanged}`;
}

/** A fence line: three or more backticks or tildes, optionally an info string. */
function fenceMarker(line: string): FenceMarker | undefined {
  // The info string may contain spaces ("``` text/plain"); a body line such as
  // "```log.info(1);" is also a fence opener, which is how Markdown reads it.
  const match = /^[ \t]*(`{3,}|~{3,})([ \t]*[^`~][^\n]*)?[ \t]*$/.exec(line);
  if (!match) {
    return undefined;
  }
  return {
    char: match[1][0],
    length: match[1].length,
    info: Boolean(match[2] && match[2].trim()),
  };
}

/**
 * Bounds of the wrapper around the message: the first fence line opens it and
 * the LAST matching fence line closes it. Pairing with the first inner fence
 * truncates a message whose body contains its own fenced code block:
 *
 *     ```              <- wrapper
 *     feat: x
 *
 *     Example:
 *     ```              <- body block, not the wrapper's close
 *     code
 *     ```
 *     ```              <- wrapper close
 *
 * An unterminated opener returns `undefined`; the caller treats the rest of
 * the text as the message.
 */
function fenceBounds(lines: string[]): { open: number; close: number } | undefined {
  const open = lines.findIndex((line) => fenceMarker(line) !== undefined);
  if (open < 0) {
    return undefined;
  }
  const opener = fenceMarker(lines[open])!;
  for (let index = lines.length - 1; index > open; index--) {
    const marker = fenceMarker(lines[index]);
    if (
      marker &&
      !marker.info &&
      marker.char === opener.char &&
      marker.length >= opener.length
    ) {
      return { open, close: index };
    }
  }
  return undefined;
}

/**
 * True only for a one-line introduction such as "Here is the commit message:".
 * A subject line is content, and a body may legitimately contain a code fence,
 * so a blank line or a conventional-commit prefix disqualifies the prefix.
 */
function isPreamble(lines: string[]): boolean {
  const nonBlank = lines.filter((line) => line.trim());
  if (nonBlank.length !== 1) {
    return false;
  }
  const line = nonBlank[0].trim();
  // Only an explicit introduction counts, anchored at the start of the line.
  // A colon-ended subject such as "Update docs:", "Update message:",
  // "Fix the output:", or "Handle the following:" must stay in the message.
  const introduction =
    /^(?:here(?:'s| is)\b|below is\b|the following (?:is|are)\b|(?:the )?commit message\b|output\s*:)/i.test(
      line
    );
  return (
    line.length <= 120 &&
    line.endsWith(":") &&
    introduction &&
    !/^[A-Za-z]+(?:\([^)]*\))?!?: /.test(line)
  );
}

function trimBlankLines(value: string): string {
  return value.replace(/^[ \t]*\n+/, "").replace(/\n+[ \t]*$/, "").replace(/[ \t]+$/, "");
}

function loadSkill(skillPath: string): string | undefined {
  if (!skillPath) {
    return undefined;
  }
  try {
    return fs.readFileSync(skillPath, "utf8");
  } catch {
    return undefined;
  }
}

function truncate(text: string, max: number): string {
  if (text.length <= max) {
    return text;
  }
  return text.slice(0, max) + "\n\n[diff truncated]";
}

function buildMessages(
  diff: string,
  opts: { skillPath: string; diffMaxChars: number; extraInfo?: string }
): ChatMessage[] {
  const skill = loadSkill(opts.skillPath);

  let system = BASE_PROMPT;
  if (skill) {
    system +=
      "\n\nThe user provided additional commit-message guidelines. Follow them strictly:" +
      "\n\n" +
      skill +
      // The skill is appended after the contract, so restate it last: style
      // guidance must not reintroduce fences or labels.
      "\n\nThese guidelines change only the wording, conventions, and any footer they ask for. Your reply must still be plain text in the Output contract shape: the first line is the subject, with no Markdown fences, no Subject:/Body: labels, and no commentary. If a footer is asked for, keep it as the last lines of the body, inside the message; do not add one otherwise.";
  }

  let user = `Write a commit message for the following diff:\n\n${truncate(
    diff,
    opts.diffMaxChars
  )}`;
  if (opts.extraInfo && opts.extraInfo.trim()) {
    user +=
      "\n\nAdditional information / instructions from the user (incorporate as required):\n" +
      opts.extraInfo.trim();
  }

  return [
    { role: "system", content: system },
    { role: "user", content: user },
  ];
}

/**
 * Generates a commit message via the LLM (batch mode) from an arbitrary diff.
 * `extraInfo` lets the user supply additional context (e.g. a link a skill
 * requires) that is appended to the prompt.
 */
export async function generateFromDiff(
  diff: string,
  cfg: LlmConfig,
  opts: { skillPath: string; diffMaxChars: number; extraInfo?: string },
  onDelta: (chunk: string) => void,
  requestOptions: LlmRequestOptions = {}
): Promise<string> {
  return streamChat(cfg, buildMessages(diff, opts), onDelta, requestOptions);
}

/** Convenience: generate a message for an existing commit. */
export async function generateMessage(
  cwd: string,
  hash: string,
  cfg: LlmConfig,
  opts: { skillPath: string; diffMaxChars: number; extraInfo?: string },
  onDelta: (chunk: string) => void,
  requestOptions: LlmRequestOptions = {}
): Promise<string> {
  const diff = await getCommitDiff(cwd, hash);
  return generateFromDiff(diff, cfg, opts, onDelta, requestOptions);
}

export { buildMessages };
