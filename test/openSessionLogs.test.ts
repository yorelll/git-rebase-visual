/**
 * `openLogs` on a remote window: the folder reveal commands are forwarded to
 * the client, where the extension host's log path does not exist. The session
 * file must instead be opened through `showTextDocument`, which runs on the
 * host that owns the path.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { installVscodeStub, resetStub } from "./helpers/vscodeStub";

installVscodeStub();

const { openSessionLogs } = require("../src/extension") as typeof import("../src/extension");

interface Calls {
  editor: string[];
  revealed: string[];
  external: string[];
  info: string[];
  failures: string[];
}

function makeUi(remoteName: string | undefined, failEditor = false) {
  const calls: Calls = { editor: [], revealed: [], external: [], info: [], failures: [] };
  return {
    calls,
    ui: {
      remoteName,
      openInEditor: async (file: string) => {
        calls.editor.push(file);
        if (failEditor) throw new Error("cannot open");
      },
      revealFolder: async (folder: string) => {
        calls.revealed.push(folder);
      },
      openFolder: async (folder: string) => {
        calls.external.push(folder);
      },
      showInfo: (message: string) => {
        calls.info.push(message);
      },
      logFailure: (message: string) => {
        calls.failures.push(message);
      },
    },
  };
}

test("a remote window opens the session file in an editor instead of revealing a client path", async () => {
  resetStub();
  const { calls, ui } = makeUi("ssh-remote+host");
  const file = "/home/user/.config/Git Rebase Visual/logs/session.log";
  await openSessionLogs({ path: file, ensureDirectory: () => "/home/user/.config/Git Rebase Visual/logs" }, ui);

  assert.deepEqual(calls.editor, [file], "the host-side file is opened in an editor tab");
  assert.deepEqual(calls.revealed, [], "revealFileInOS is client-side and must not run remotely");
  assert.deepEqual(calls.external, [], "openExternal is client-side and must not run remotely");
  assert.equal(calls.info.length, 1, "the path is still reported as a fallback");
  assert.match(calls.info[0], /远程/);
  assert.match(calls.info[0], /session\.log/);
});

test("a local window keeps the OS reveal path and does not open an editor", async () => {
  resetStub();
  const { calls, ui } = makeUi(undefined);
  const folder = "/home/user/.config/Git Rebase Visual/logs";
  await openSessionLogs({ path: `${folder}/session.log`, ensureDirectory: () => folder }, ui);

  assert.deepEqual(calls.revealed, [folder]);
  assert.deepEqual(calls.editor, []);
  assert.deepEqual(calls.failures, []);
  assert.match(calls.info[0], /日志/);
});

test("a remote editor failure is logged and the path remains visible", async () => {
  resetStub();
  const { calls, ui } = makeUi("wsl", true);
  const file = "/home/user/logs/session.log";
  await openSessionLogs({ path: file, ensureDirectory: () => "/home/user/logs" }, ui);

  assert.deepEqual(calls.editor, [file], "opening was attempted");
  assert.equal(calls.failures.length, 1, "the failure is not swallowed");
  assert.match(calls.failures[0], /远程窗口无法打开日志文件/);
  assert.match(calls.info[0], /session\.log/, "the user still receives the path");
});
