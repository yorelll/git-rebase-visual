import assert from "node:assert/strict";
import test from "node:test";
import { refreshFeedback } from "../src/ui/refreshFeedbackPolicy";

test("only manual command and webview refresh show inline feedback", () => {
  assert.equal(refreshFeedback("command"), "已刷新");
  assert.equal(refreshFeedback("webview"), "已刷新");
  assert.equal(refreshFeedback("poll"), undefined, "1.5s status polling stays quiet");
  assert.equal(refreshFeedback("ready"), undefined, "initial ready refresh stays quiet");
});

test("a queued manual refresh never claims the panel was refreshed", () => {
  assert.equal(refreshFeedback("command", "queued"), "刷新已排队，当前操作完成后会自动更新");
  assert.equal(refreshFeedback("webview", "queued"), "刷新已排队，当前操作完成后会自动更新");
  assert.equal(refreshFeedback("command", "completed"), "已刷新");
  assert.equal(refreshFeedback("webview", "completed"), "已刷新");
  assert.equal(refreshFeedback("poll", "queued"), undefined, "automatic traffic stays quiet even when queued");
  assert.equal(refreshFeedback("ready", "queued"), undefined, "initial ready refresh stays quiet even when queued");
});
