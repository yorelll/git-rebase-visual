/**
 * Unit coverage for the visual-audit probe's two non-obvious rules:
 *
 *   1. a gradient (or other background-image) is only an approximation of the
 *      painted background, and must stay flagged as such;
 *   2. `opacity` on a group applies to that group's own fill as well as its
 *      text, so the effective background is the composited group, not the
 *      parent's flat colour.
 *
 * These run the same probe string the headless-browser audit evaluates, in
 * jsdom, with layout boxes patched to non-zero. The previous implementation
 * counted `textStyleExpression()` only for a few selectors and ignored
 * background-image entirely; the assertions below compare against the values
 * the browser paints, not against a re-implementation.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
interface AuditModule {
  AUDIT_CATEGORIES: string[];
  AUDIT_PROBE: string;
  classifyAuditEntry(entry: Record<string, unknown>): string;
  auditThreshold(entry: Record<string, unknown>): number;
  auditVerdict(entry: Record<string, unknown>): string;
  summarizeAudit(results: any[], expectedThemes?: string[]): any;
  formatAuditSummary(summary: any): string;
}

// `scripts/` is plain ESM without a declaration file; require keeps the shim
// local to this test instead of declaring a relative ambient module.
const {
  AUDIT_CATEGORIES,
  AUDIT_PROBE,
  classifyAuditEntry,
  auditThreshold,
  auditVerdict,
  summarizeAudit,
  formatAuditSummary,
} = require("../scripts/ui-screenshot.mjs") as AuditModule;

interface ProbeEntry {
  [key: string]: unknown;
  label: string;
  text: string;
  category: string;
  background: string;
  backgroundApproximate: boolean;
  contrast: number;
  effectiveOpacity: number;
  effectiveContrast: number;
}

interface ProbeResult {
  elements: ProbeEntry[];
  hidden: number;
}

/** jsdom has no layout, so give every element the box the audit expects. */
function probe(html: string): ProbeResult {
  const dom = new JSDOM(`<!doctype html><html><body>${html}</body></html>`, {
    pretendToBeVisual: true,
    runScripts: "outside-only",
  });
  const { window } = dom;
  try {
    // tsx/esbuild decorate named functions when it loads the module; the raw
    // string the browser receives has no such helper.
    (window as any).__name = (fn: unknown) => fn;
    window.Element.prototype.getBoundingClientRect = function () {
      return { width: 80, height: 20, left: 0, right: 80, top: 0, bottom: 20, x: 0, y: 0, toJSON: () => ({}) } as DOMRect;
    };
    for (const [name, value] of [
      ["clientWidth", 80],
      ["scrollWidth", 80],
      ["clientHeight", 20],
      ["scrollHeight", 20],
    ] as const) {
      Object.defineProperty(window.Element.prototype, name, { configurable: true, get: () => value });
    }
    return (window as any).eval(AUDIT_PROBE) as ProbeResult;
  } finally {
    dom.window.close();
  }
}

function byLabel(result: ProbeResult, label: string): ProbeEntry {
  const entry = result.elements.find((candidate) => candidate.label === label);
  assert.ok(entry, `probe reported ${label}`);
  return entry;
}

test("a gradient background reports its least readable declared stop only as advice", () => {
  // Known-answer case from the first review: the first stop rgb(200,100,50)
  // gives black text 5.32:1 and would pass, but the real frame is
  // rgb(170,85,42) = 4.04:1 and the dark stop is worse still. The audit must
  // pick the dark end and, because a gradient is approximate, send the node to
  // pixel review instead of counting it as either pass or fail.
  const result = probe(
    `<div id="grad" style="background-color:transparent;background-image:linear-gradient(rgb(200, 100, 50), rgb(0, 0, 0));color:rgb(0, 0, 0)">Gradient text</div>`
  );
  const entry = byLabel(result, "#grad");
  assert.equal(entry.background, "rgb(0, 0, 0)", "the least readable declared stop is black, not the first stop");
  assert.equal(entry.backgroundApproximate, true, "approximation is never reported as a flat colour");
  assert.ok(entry.effectiveContrast < 4.5, `declared stop is unreadable (${entry.effectiveContrast})`);
  assert.equal(auditVerdict(entry), "needs-pixel-review", "an approximation is neither a pass nor a fail");
  assert.equal(entry.effectiveOpacity, 1);
});

test("an approximate background is never printed as a definite zero-failure result", () => {
  // Second-review counterexample: both stops are harmless for #757575 text,
  // but Chromium paints rgb(124,124,124) in the middle (1.10:1). Selecting the
  // worst declared stop still leaves 4.56:1, so the summary must say the node
  // was not judged, never "0 below". The stop value is advisory only.
  const result = probe(
    `<div id="mid" style="font:20px/40px monospace;color:rgb(117,117,117);background:linear-gradient(rgb(255,255,255),rgb(0,0,0))">M</div>`
  );
  const entry = byLabel(result, "#mid");
  assert.equal(entry.background, "rgb(0, 0, 0)");
  assert.equal(entry.effectiveContrast, 4.56);
  assert.equal(auditVerdict(entry), "needs-pixel-review");
  const summary = summarizeAudit(
    [{ theme: "dark_modern", scenario: "default", hidden: 0, elements: [entry] }],
    ["dark_modern"]
  );
  const text = formatAuditSummary(summary);
  assert.match(text, /1 node not judged \(approximate background\)/);
  assert.match(text, /worst stop contrast 4\.56 \(advisory, not a verdict\)/);
  assert.doesNotMatch(text, /0 below/);
  assert.doesNotMatch(text, /below AA/);
  assert.equal(summary.needsPixelReview.worstStopContrast, 4.56);
  assert.ok(!("belowRaw" in summary.needsPixelReview));
  assert.ok(!("belowEffective" in summary.needsPixelReview));
});

test("an unparseable background-image keeps the flat fill but is still approximate", () => {
  const result = probe(
    `<div id="image" style="background-color:rgb(12, 34, 56);background-image:url('noise.png');color:rgb(0, 0, 0)">Image text</div>`
  );
  const entry = byLabel(result, "#image");
  assert.equal(entry.background, "rgb(12, 34, 56)", "no guessed colour from a bitmap");
  assert.equal(entry.backgroundApproximate, true);
  assert.equal(auditVerdict(entry), "needs-pixel-review");
});

test("group opacity dims the group's own background, not only the text", () => {
  const result = probe(
    `<div id="group" style="opacity:0.8;background-color:rgb(0, 0, 0)"><span id="label" style="color:rgb(255, 255, 255)">White on black</span></div>`
  );
  const entry = byLabel(result, "#label");
  // Real paint: black group at 0.8 over white -> rgb(51,51,51); white text is
  // unchanged, giving ~12.63:1. Applying opacity only to the foreground instead
  // leaves a white background and reports 1:1.
  assert.equal(entry.background, "rgb(51, 51, 51)");
  assert.equal(entry.effectiveOpacity, 0.8);
  assert.equal(entry.contrast, 21, "raw contrast still describes the ungrouped pair");
  assert.equal(entry.effectiveContrast, 12.63);
  assert.notEqual(entry.contrast, entry.effectiveContrast);
});

test("nested opacity groups compose multiplicatively", () => {
  const result = probe(
    `<div id="outer" style="opacity:0.5;background-color:rgb(0, 0, 0)"><div id="inner" style="opacity:0.5;background-color:rgb(200, 0, 0)"><span id="deep" style="color:rgb(255, 255, 255)">Deep</span></div></div>`
  );
  const entry = byLabel(result, "#deep");
  assert.equal(entry.effectiveOpacity, 0.25);
  // Inside the outer group, the inner group is red at 0.5 over the outer's black
  // fill, i.e. rgb(100,0,0) opaque; the outer group is then 0.5 over white:
  // (100 + 255) / 2 = 177.5 -> rgb(178,128,128). Dimming only the foreground
  // would leave the white surface untouched.
  assert.equal(entry.background, "rgb(178, 128, 128)");
});

test("opacity:0 text is counted in the hidden bucket and excluded from failures", () => {
  const result = probe(
    `<div style="opacity:0"><span id="gone">Toolbar action</span></div><span id="shown">Visible</span>`
  );
  assert.equal(result.hidden, 1);
  assert.equal(result.elements.length, 1);
  assert.equal(result.elements[0].label, "#shown");
  assert.equal(result.elements[0].category, "static-text");
});

test("semantic categories come from the DOM facts and never silently hide controls", () => {
  const result = probe(
    `<button id="action">Save</button>
     <button id="off" disabled>Disabled action</button>
     <span id="plain">Static label</span>
     <span id="icon" role="img" aria-label="Check">✓</span>
     <span id="decoration" aria-hidden="true">×</span>
     <div id="pending" class="pending-boundary" role="presentation" aria-hidden="true">↓ 以下 3 个 commit 待重放，Continue 后会保留</div>
     <div id="empty" class="empty" role="presentation" aria-hidden="true">无匹配 · 清空搜索以显示全部 commit。</div>
     <span id="grip" class="grip" aria-hidden="true" draggable="true" style="cursor:grab">⋮⋮</span>
     <span id="dir" class="dir-arrow" aria-hidden="true">v</span>
     <span id="state" class="file-state file-state-delete" title="已删除" aria-label="已删除" style="color:rgb(199, 78, 57);background:rgb(24, 24, 24)">D</span>`
  );
  assert.equal(byLabel(result, "#action").category, "interactive-text");
  assert.equal(byLabel(result, "#off").category, "disabled");
  assert.equal(byLabel(result, "#plain").category, "static-text");
  assert.equal(byLabel(result, "#icon").category, "non-text");
  // aria-hidden is not a decoration licence: visible glyph text is judged as
  // text and counted in the visible-aria-hidden warning, never silently dropped.
  assert.equal(byLabel(result, "#decoration").category, "static-text");
  assert.equal(byLabel(result, "#pending").category, "static-text");
  assert.equal(byLabel(result, "#empty").category, "static-text");
  // Only an aria-hidden node with no visible text is decorative.
  assert.equal(
    classifyAuditEntry({ text: "", ariaHidden: true, presentation: false, disabled: false, interactive: false, width: 16, height: 16 }),
    "decorative"
  );
  const categorySummary = summarizeAudit(
    [{ theme: "dark_modern", scenario: "categories", hidden: result.hidden, elements: result.elements }],
    ["dark_modern"]
  );
  assert.equal(categorySummary.visibleAriaHidden, 3, "#decoration, #pending and #empty are the visible aria-hidden text warning");
  // The drag handle is aria-hidden by the host but is the only pointer target
  // for reordering; it must not disappear into the decorative bucket.
  assert.equal(byLabel(result, "#grip").category, "functional-glyph");
  assert.equal(byLabel(result, "#dir").category, "functional-glyph");
  // A one-letter file status is text, not a glyph. Its aria-label/title is not
  // visible to the low-vision user reading the letter.
  const state = byLabel(result, "#state");
  assert.equal(state.category, "static-text");
  assert.equal(auditThreshold(state), 4.5);
  assert.equal(auditVerdict(state), "fail");
  assert.equal(auditThreshold(byLabel(result, "#grip")), 3, "functional controls are non-text at 3:1");

  // There is no dead `unclassified` fallback: a plain visible text node is
  // static text, and the category list names every bucket the summary can emit.
  assert.equal(
    classifyAuditEntry({ text: "Decorative title", width: 80, height: 20, ariaHidden: false, presentation: false, disabled: false, interactive: false, role: "", ariaLabel: "", title: "" }),
    "static-text"
  );
  assert.ok(!AUDIT_CATEGORIES.includes("unclassified"));
  assert.deepEqual(
    [...AUDIT_CATEGORIES],
    ["interactive-text", "static-text", "non-text", "functional-glyph", "disabled", "decorative"]
  );
});

test("summariseAudit keeps text, non-text, disabled and approximate entries in separate buckets", () => {
  const entry = (category: string, contrast: number, effectiveContrast: number, extra: Record<string, unknown> = {}) => ({
    category,
    contrast,
    effectiveContrast,
    fontSize: 13,
    backgroundApproximate: false,
    ...extra,
  });
  const summary = summarizeAudit([
    {
      theme: "dark_modern",
      scenario: "default",
      hidden: 2,
      elements: [
        entry("interactive-text", 4, 4),
        entry("disabled", 1.5, 1.4),
        entry("decorative", 1, 1),
        entry("non-text", 2.5, 2.5),
        entry("functional-glyph", 2.9, 2.9),
        entry("static-text", 3.9, 3.9),
        entry("static-text", 2.9, 3, { backgroundApproximate: true }),
        entry("static-text", 5, 5, { ariaHidden: true, text: "↓ 以下 2 个 commit 待重放" }),
      ],
    },
    {
      theme: "hc_black",
      scenario: "default",
      hidden: 1,
      elements: [entry("static-text", 5, 5)],
    },
  ], ["dark_modern", "hc_black"]);
  assert.equal(summary.total, 9);
  assert.equal(summary.hidden, 3);
  assert.equal(summary.complete, true);
  assert.deepEqual(summary.missingThemes, []);
  // The two thresholds are never collapsed into one "AA failures" number:
  // text (4.5:1) is interactive + static; non-text/functional is 3:1.
  assert.equal(summary.text.total, 4);
  assert.equal(summary.text.failRaw, 2);
  assert.equal(summary.text.failEffective, 2);
  assert.equal(summary.nonText.total, 2);
  assert.equal(summary.nonText.failRaw, 2);
  assert.equal(summary.nonText.failEffective, 2);
  assert.equal(summary.disabled.total, 1);
  assert.equal(summary.disabled.failEffective, 1);
  // Approximate nodes are not judged; the declared-stop value is advisory.
  assert.equal(summary.needsPixelReview.total, 1);
  assert.equal(summary.needsPixelReview.worstStopContrast, 3);
  assert.ok(!("belowRaw" in summary.needsPixelReview));
  assert.ok(!("belowEffective" in summary.needsPixelReview));
  assert.equal(summary.visibleAriaHidden, 1);
  assert.equal(summary.decorativeTotal, 1);
  assert.equal(summary.categories["static-text"].total, 4);
  assert.equal(summary.categories["static-text"].notJudged, 1);
  assert.equal(summary.categories["functional-glyph"].total, 1);
  assert.equal(summary.categories.decorative.total, 1);
  assert.equal(summary.themes.dark_modern.total, 8);
  assert.equal(summary.themes.dark_modern.hidden, 2);
  assert.equal(summary.themes.dark_modern.categories.disabled.total, 1);
  assert.equal(summary.themes.hc_black.categories["static-text"].total, 1);
  // Per-theme definite counts use the same semantic buckets as the aggregate.
  assert.equal(summary.themes.dark_modern.text.failEffective, 2);
  assert.equal(summary.themes.dark_modern.nonText.failEffective, 2);
  assert.equal(summary.themes.dark_modern.needsPixelReview.total, 1);
  assert.equal(summary.themes.dark_modern.needsPixelReview.worstStopContrast, 3);
  assert.equal(summary.themes.dark_modern.visibleAriaHidden, 1);
  assert.equal(summary.themes.dark_modern.disabled.failEffective, 1);
});

test("summariseAudit marks a missing theme instead of presenting a complete four-theme table", () => {
  const summary = summarizeAudit(
    [{
      theme: "dark_modern",
      scenario: "default",
      hidden: 0,
      elements: [{ category: "static-text", contrast: 5, effectiveContrast: 5, fontSize: 13, backgroundApproximate: false }],
    }],
    ["dark_modern", "light_modern", "hc_black", "hc_light"]
  );
  assert.equal(summary.complete, false);
  assert.deepEqual(summary.missingThemes, ["light_modern", "hc_black", "hc_light"]);
  assert.deepEqual(summary.presentThemes, ["dark_modern"]);
});
