/**
 * Visual-readability gates that a DOM-behaviour test cannot express.
 *
 * jsdom does not lay out a page or resolve `var(--vscode-*)`, so these tests read
 * the shipped stylesheet through jsdom's CSS parser and resolve the handful of
 * default-theme tokens the declarations name. The token values are pinned copies
 * of the VS Code 1.97.2 defaults (`Dark Modern`, `Light Modern`, plus the colour
 * registry defaults the themes inherit); pinning them makes the gate fail if a
 * declaration starts pointing at a pair that is not designed to be readable,
 * instead of silently reading whatever theme happens to be installed.
 */
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import { JSDOM } from "jsdom";

const root = path.resolve(__dirname, "..");
const stylesheet = fs.readFileSync(path.join(root, "media", "style.css"), "utf8");
const cssDom = new JSDOM(`<!doctype html><style>${stylesheet}</style>`);

interface ThemeTokens {
  foreground: string;
  descriptionForeground: string;
  inactiveSelectionBackground: string;
  activeSelectionBackground: string;
  activeSelectionForeground: string;
  secondaryBackground: string;
  secondaryHoverBackground: string;
  secondaryForeground: string;
  focusBorder: string;
  editorInfoForeground: string;
  editorBackground: string;
  errorBackground: string;
  infoBackground: string;
  warningBackground: string;
  listErrorForeground: string;
  menuBackground: string;
  menuSelectionBackground: string;
  menuSelectionForeground: string;
  sideBarBackground: string;
}

const themes: Record<"dark" | "light", ThemeTokens> = {
  dark: {
    foreground: "#CCCCCC",
    descriptionForeground: "#9D9D9D",
    inactiveSelectionBackground: "#37373D",
    activeSelectionBackground: "#04395E",
    activeSelectionForeground: "#FFFFFF",
    secondaryBackground: "#313131",
    secondaryHoverBackground: "#3C3C3C",
    secondaryForeground: "#CCCCCC",
    focusBorder: "#0078D4",
    editorInfoForeground: "#3794FF",
    editorBackground: "#1F1F1F",
    // The colour-registry defaults behind `inputValidation.*Background`; the
    // default themes do not override them.
    errorBackground: "#5A1D1D",
    infoBackground: "#063B49",
    warningBackground: "#352A05",
    // Registry defaults; Dark Modern does not override the list-error pair.
    listErrorForeground: "#F88070",
    menuBackground: "#1F1F1F",
    menuSelectionBackground: "#0078d4",
    menuSelectionForeground: "#FFFFFF",
    sideBarBackground: "#181818",
  },
  light: {
    foreground: "#3B3B3B",
    descriptionForeground: "#3B3B3B",
    // `list.inactiveSelectionBackground` has no Light Modern override; the
    // registry default #E4E6F1 is what the webview receives.
    inactiveSelectionBackground: "#E4E6F1",
    activeSelectionBackground: "#E8E8E8",
    activeSelectionForeground: "#000000",
    secondaryBackground: "#E5E5E5",
    secondaryHoverBackground: "#CCCCCC",
    secondaryForeground: "#3B3B3B",
    focusBorder: "#005FB8",
    editorInfoForeground: "#1A85FF",
    editorBackground: "#FFFFFF",
    errorBackground: "#F2DEDE",
    infoBackground: "#D6ECF2",
    warningBackground: "#F6F5D2",
    listErrorForeground: "#B01011",
    menuBackground: "#FFFFFF",
    menuSelectionBackground: "#005FB8",
    menuSelectionForeground: "#FFFFFF",
    sideBarBackground: "#F8F8F8",
  },
};

const rules = (() => {
  const found: CSSStyleRule[] = [];
  const sheet = cssDom.window.document.styleSheets[0] as CSSStyleSheet;
  for (const rule of [...sheet.cssRules]) {
    if (typeof (rule as CSSStyleRule).selectorText === "string") found.push(rule as CSSStyleRule);
  }
  return found;
})();

/** The last declaration wins, matching the cascade for equally-specific rules. */
function declaration(selector: string, property: string): string | undefined {
  let value: string | undefined;
  for (const rule of rules) {
    const selectors = rule.selectorText.split(",").map((part) => part.trim());
    if (!selectors.includes(selector)) continue;
    const candidate = rule.style.getPropertyValue(property).trim();
    if (candidate) value = candidate;
  }
  return value;
}

function tokenColor(value: string, theme: ThemeTokens): string {
  const match = /^var\((--vscode-[\w-]+)(?:,\s*(.+))?\)$/.exec(value.trim());
  if (!match) return value.trim();
  const token = match[1].replace(/^--vscode-/, "");
  const aliases: Record<string, keyof ThemeTokens> = {
    foreground: "foreground",
    descriptionForeground: "descriptionForeground",
    "list-inactiveSelectionBackground": "inactiveSelectionBackground",
    "list-activeSelectionBackground": "activeSelectionBackground",
    "list-activeSelectionForeground": "activeSelectionForeground",
    "button-secondaryBackground": "secondaryBackground",
    "button-secondaryHoverBackground": "secondaryHoverBackground",
    "button-secondaryForeground": "secondaryForeground",
    focusBorder: "focusBorder",
    "editorInfo-foreground": "editorInfoForeground",
    "editor-background": "editorBackground",
    "inputValidation-errorBackground": "errorBackground",
    "inputValidation-infoBackground": "infoBackground",
    "inputValidation-warningBackground": "warningBackground",
    "list-errorForeground": "listErrorForeground",
    "menu-background": "menuBackground",
    "menu-selectionBackground": "menuSelectionBackground",
    "menu-selectionForeground": "menuSelectionForeground",
    "sideBar-background": "sideBarBackground",
    "list-inactiveSelectionForeground": "foreground",
  };
  const key = aliases[token];
  if (key) return theme[key];
  return match[2] ? tokenColor(match[2], theme) : value.trim();
}

function rgb(hex: string) {
  const value = hex.replace("#", "");
  const expanded = value.length === 3 ? [...value].map((part) => part + part).join("") : value;
  return {
    r: parseInt(expanded.slice(0, 2), 16),
    g: parseInt(expanded.slice(2, 4), 16),
    b: parseInt(expanded.slice(4, 6), 16),
  };
}

function luminance(hex: string): number {
  const channel = (value: number) => {
    const scaled = value / 255;
    return scaled <= 0.03928 ? scaled / 12.92 : Math.pow((scaled + 0.055) / 1.055, 2.4);
  };
  const colour = rgb(hex);
  return 0.2126 * channel(colour.r) + 0.7152 * channel(colour.g) + 0.0722 * channel(colour.b);
}

function ratio(foreground: string, background: string): number {
  const first = luminance(foreground);
  const second = luminance(background);
  return (Math.max(first, second) + 0.05) / (Math.min(first, second) + 0.05);
}

/** A group opacity composites the text over the surface behind the row. */
function effective(foreground: string, background: string, opacity: number): string {
  const fg = rgb(foreground);
  const bg = rgb(background);
  const blend = (a: number, b: number) => Math.round(a * opacity + b * (1 - opacity));
  return `#${[blend(fg.r, bg.r), blend(fg.g, bg.g), blend(fg.b, bg.b)]
    .map((part) => part.toString(16).padStart(2, "0"))
    .join("")}`;
}

// ---------------------------------------------------------------- K3: meta
test("selected, stopped and pending-selected meta all reach AA", () => {
  const selected = declaration(".commit.selected .commit-meta", "color");
  const stopped = declaration(".commit.stopped .commit-meta", "color");
  assert.ok(selected, "a selected row overrides the shared meta colour");
  assert.ok(stopped, "a stopped row overrides the shared meta colour");

  for (const [name, theme] of Object.entries(themes)) {
    const selectedForeground = tokenColor(selected, theme);
    const stoppedForeground = tokenColor(stopped, theme);
    const selectedBackground = theme.inactiveSelectionBackground;
    const stoppedBackground = theme.activeSelectionBackground;

    const selectedRaw = ratio(selectedForeground, selectedBackground);
    assert.ok(selectedRaw >= 4.5, `${name}: selected meta raw ${selectedRaw.toFixed(2)} >= 4.5`);

    // `.commit.pending { opacity: .8 }` dims the whole row; the user sees the
    // composited colour, so this is the value that has to pass.
    const pendingEffective = ratio(
      effective(selectedForeground, selectedBackground, 0.8),
      selectedBackground
    );
    assert.ok(pendingEffective >= 4.5, `${name}: pending-selected meta effective ${pendingEffective.toFixed(2)} >= 4.5`);

    const stoppedRaw = ratio(stoppedForeground, stoppedBackground);
    assert.ok(stoppedRaw >= 4.5, `${name}: stopped meta raw ${stoppedRaw.toFixed(2)} >= 4.5`);

    // The group opacity is also the always-visible pending cue. The fix must not
    // make pending rows indistinguishable from ordinary selected rows.
    assert.ok(
      selectedRaw - pendingEffective >= 1,
      `${name}: pending stays visibly dimmer (${selectedRaw.toFixed(2)} vs ${pendingEffective.toFixed(2)})`
    );
  }
});

test("HC Light pending meta stays AA because only its ink leaves the dimmed pair", () => {
  // `descriptionForeground` is translucent in HC Light. The row's group opacity
  // composites it a second time, so the pending meta fell to 3.58:1 resting and
  // 4.29:1 hovered. The one-theme override must use the opaque body ink.
  const override = declaration(
    "body.vscode-high-contrast-light .commit.pending:not(.selected):not(.stopped) .commit-meta",
    "color"
  );
  assert.equal(override, "var(--vscode-foreground)", "HC Light replaces the pending meta ink");
  assert.equal(
    declaration(".commit .commit-meta", "color"),
    "var(--vscode-descriptionForeground)",
    "the shared meta declaration is unchanged for the other three themes"
  );
  assert.equal(
    declaration(".commit.selected .commit-meta", "color"),
    "var(--vscode-list-inactiveSelectionForeground, var(--vscode-foreground))",
    "selected rows keep their paired selection token"
  );
  assert.equal(
    declaration(".commit.stopped .commit-meta", "color"),
    "var(--vscode-list-activeSelectionForeground, var(--vscode-foreground))",
    "stopped rows keep their paired selection token"
  );

  // Pinned registry values: `foreground` is #292929, `descriptionForeground` is
  // rgba(41,41,41,.7), the sidebar is white and the HC Light hover fill is
  // rgba(15,74,133,.1) over white.
  const opaque = { r: 41, g: 41, b: 41, a: 1 };
  const description = { r: 41, g: 41, b: 41, a: 0.7 };
  const resting = { r: 255, g: 255, b: 255 };
  const hover = { r: 231, g: 237, b: 243 };
  const over = (colour: { r: number; g: number; b: number; a: number }, background: typeof resting, group: number) => {
    const alpha = colour.a * group;
    const mix = (foreground: number, behind: number) => Math.round(foreground * alpha + behind * (1 - alpha));
    return `#${[mix(colour.r, background.r), mix(colour.g, background.g), mix(colour.b, background.b)]
      .map((part) => part.toString(16).padStart(2, "0"))
      .join("")}`;
  };

  for (const [state, background, group] of [
    ["resting", resting, 0.8],
    ["hovered", hover, 0.92],
  ] as const) {
    const surface = `#${[background.r, background.g, background.b]
      .map((part) => part.toString(16).padStart(2, "0"))
      .join("")}`;
    const pending = ratio(over(opaque, background, group), surface);
    assert.ok(pending >= 4.5, `HC Light ${state}: pending meta ${pending.toFixed(2)} >= 4.5`);

    // The pending cue has to survive: the subject is still drawn at the same
    // 0.8/0.92 group opacity, so it remains visibly dimmer than a normal row.
    const normalSubject = ratio("#292929", surface);
    assert.ok(
      normalSubject - pending >= 1,
      `HC Light ${state}: pending stays visibly dimmer (${normalSubject.toFixed(2)} vs ${pending.toFixed(2)})`
    );
  }

  const before = ratio(over(description, resting, 0.8), "#ffffff");
  assert.ok(before < 4.5, `the previous translucent pair really failed (${before.toFixed(2)} < 4.5)`);
});

// ---------------------------------------------------------------- N3: rings
test("secondary and stopped focus rings reach 3:1 against their fills", () => {
  const secondary = declaration(".btn:not(.primary):focus-visible", "outline-color");
  const stopped = declaration(".commit.stopped:focus-visible", "outline-color");
  assert.ok(secondary, "secondary buttons override the shared focus ring colour");
  assert.ok(stopped, "a focused stopped row overrides its state outline colour");

  for (const [name, theme] of Object.entries(themes)) {
    const secondaryRing = tokenColor(secondary, theme);
    const secondaryFill = theme.secondaryBackground;
    const secondaryRatio = ratio(secondaryRing, secondaryFill);
    assert.ok(secondaryRatio >= 3, `${name}: secondary focus ring ${secondaryRatio.toFixed(2)} >= 3`);

    const stoppedRing = tokenColor(stopped, theme);
    const stoppedFill = theme.activeSelectionBackground;
    const stoppedRatio = ratio(stoppedRing, stoppedFill);
    assert.ok(stoppedRatio >= 3, `${name}: stopped focus ring ${stoppedRatio.toFixed(2)} >= 3`);
  }
});

// ------------------------------------------------------- batch D: banner ring
/**
 * The painted ring colour. jsdom keeps `outline` as a shorthand, so a colour
 * that still lives on the grouped `outline: 1px solid …` rule has to be read
 * from the shorthand itself; otherwise the gate would only notice a colour that
 * was moved into a longhand and miss the regression it exists to catch.
 */
function outlineColor(selector: string, theme: ThemeTokens): string | undefined {
  const explicit = declaration(selector, "outline-color");
  if (explicit) return tokenColor(explicit, theme);
  const shorthand = declaration(selector, "outline");
  // Allow one level of nested `var()` in a fallback: several declarations name
  // a paired token and fall back to `var(--vscode-foreground)`.
  const colour = shorthand && /(?:^|\s)(var\((?:[^()]|\([^()]*\))*\)|#[0-9a-fA-F]{3,8})\s*$/.exec(shorthand);
  return colour ? tokenColor(colour[1], theme) : undefined;
}

test("the banner focus ring reaches 3:1 on every validation fill", () => {
  // The colour override must not carry the ring's geometry with it: the shared
  // rule is still the only place that sets the inset 1px outline.
  assert.equal(declaration(".banner:focus-visible", "outline-offset"), "-1px", "the ring keeps its inset offset");

  const surfaces: Record<string, string> = {
    error: ".banner.error",
    conflict: ".banner.rebase.conflict",
    info: ".banner.rebase",
    recovery: ".banner.recovery",
  };
  for (const [name, theme] of Object.entries(themes)) {
    const ring = outlineColor(".banner:focus-visible", theme);
    assert.ok(ring, `${name}: the banner has a painted ring colour`);
    for (const [variant, selector] of Object.entries(surfaces)) {
      const background = declaration(selector, "background");
      assert.ok(background, `${variant} banner declares its validation fill`);
      const contrast = ratio(ring, tokenColor(background, theme));
      assert.ok(contrast >= 3, `${name}: ${variant} banner focus ring ${contrast.toFixed(2)} >= 3`);
    }
  }
});

// ---------------------------------------------------------------- K1: menu
test("the context menu is capped to the viewport and labels truncate honestly", () => {
  const maxWidth = declaration(".menu", "max-width");
  const minWidth = declaration(".menu", "min-width");
  assert.equal(maxWidth, "calc(100vw - 8px)", "the menu never grows wider than the webview");
  // A fixed 200px minimum would win over the cap below a 208px viewport.
  assert.equal(minWidth, "min(200px, calc(100vw - 8px))", "the minimum also respects a very narrow viewport");

  const labelMinWidth = declaration(".menu .item .menu-label", "min-width");
  const labelOverflow = declaration(".menu .item .menu-label", "overflow");
  const labelEllipsis = declaration(".menu .item .menu-label", "text-overflow");
  assert.equal(labelMinWidth, "0", "the label is allowed to shrink");
  assert.equal(labelOverflow, "hidden", "the label clips instead of pushing the menu wider");
  assert.equal(labelEllipsis, "ellipsis", "truncation is visible");
});

// ---------------------------------------------------------------- N4: labels
/**
 * The compose panel is one template literal inside `ComposePanel`. Evaluating
 * that template is exactly what the extension does; the nonce and CSP source are
 * the only substitutions, so the shipped markup is what these tests inspect.
 */
function composeDocument(): string {
  const source = fs.readFileSync(path.join(root, "src/ui/composePanel.ts"), "utf8");
  const start = source.indexOf("<!doctype html>");
  const end = source.indexOf("</html>", start);
  assert.ok(start >= 0 && end > start, "compose template is present");
  const raw = source.slice(start, end + "</html>".length);
  return new Function("nonce", "webview", `return \`${raw}\`;`)("test-nonce", { cspSource: "test-csp" });
}

test("compose fields have programmatic labels and their labels focus them", () => {
  const dom = new JSDOM(composeDocument(), { runScripts: "outside-only", url: "https://compose.test/" });
  try {
    const doc = dom.window.document;
    for (const id of ["subject", "body", "extra"]) {
      const control = doc.getElementById(id) as HTMLInputElement | HTMLTextAreaElement | null;
      assert.ok(control, `#${id} exists`);
      const label = doc.querySelector(`label[for="${id}"]`);
      assert.ok(label, `#${id} has a label bound with for=`);
      assert.match(label.textContent ?? "", /\S/, `#${id}'s label text is readable`);
      assert.equal(control.labels?.length, 1, `#${id} is associated with exactly one label`);
      // jsdom does not implement label activation (a real click forwards focus to
      // the labelled control); `label.control` is the DOM's own association and
      // the harness probe covers the actual click-to-focus behaviour.
      assert.equal((label as HTMLLabelElement).control, control, `#${id}'s label points at its control`);
    }
  } finally {
    dom.window.close();
  }
});

// ------------------------------------------------------- batch E1: clear/state
test("the clear control is a compact icon and the state lane uses the UI font", () => {
  // A bare × in the shared `.btn` box would still measure 27×23 because of the
  // 3px/10px padding; the override has to keep the glyph a small square.
  assert.equal(declaration(".btn.clear-filter", "min-width"), "21px", "the icon has a 21px minimum");
  assert.equal(declaration(".btn.clear-filter", "padding"), "1px 6px", "the icon is not a wide pill");
  assert.equal(declaration(".btn.clear-filter", "font-size"), "14px", "the glyph is readable at icon size");
  assert.equal(declaration(".btn.clear-filter", "line-height"), "1.2", "the icon box stays compact vertically");

  // The editor font inks `M` at ~6px; VS Code's SCM badge uses the UI font at
  // ~11.7px/600 (~10.8px). The 13px lane stays, so the column cannot shift.
  assert.equal(declaration(".change-file .file-state", "font"), "600 11.5px var(--vscode-font-family)", "the badge uses the UI font");
  assert.equal(declaration(".change-file .file-state", "width"), "13px", "the lane width is unchanged");
  assert.equal(declaration(".change-file .file-state", "opacity"), undefined, "the badge is not dimmed");
});

test("the clear halo reaches 24x24 and a file-action halo is not forced into overlap", () => {
  // Visual boxes measured on the rendered webview at 340px: clear is 21x18.8,
  // a file action is 26.33-29.31 x 23.25. The pseudo-element grows only the
  // hit region; no declaration changes width/height/padding/line-height.
  // The × halo is asymmetric so its hit box stops at the input contentRight.
  // At this fractional position the rendered hit box starts 1px left of the
  // nominal inset box: left 0 measured its edge at contentRight (279.828),
  // while a negative left measured 1px inside the text area. Nominal width is
  // 21px visual + 0 left + 3px right = 24px; the rendered hit box measured
  // 25px because of that left-edge pixel, so it never falls under 24.
  assert.equal(declaration(".btn.clear-filter::after", "inset"), "-2.7px -3px -2.7px 0", "the × halo clears 24x24");
  assert.equal(declaration(".btn.clear-filter", "padding"), "1px 6px", "the × visual box is unchanged");
  assert.equal(declaration(".file-action", "padding"), "1px 4px", "the shared file-action declaration is unchanged");
  assert.equal(declaration(".file-action", "min-width"), "21px", "the file-action lane is unchanged");
  assert.equal(declaration(".change-file .file-action::after", "inset"), undefined, "no file-action halo is painted");

  const clearWidth = 21 + 3;
  const clearHeight = 18.8 + 2 * 2.7;
  assert.ok(clearWidth >= 24 && clearHeight >= 24, `clear halo ${clearWidth}x${clearHeight} >= 24x24`);

  // A file action is 23.25px tall and rows repeat every 23px. A centred 24px
  // halo would overlap the adjacent row by 0.5px (0.375px halo overhang +
  // 0.125px pill overhang), the adjacent visible action by 0.625px (plus that
  // action's own 0.125px overhang), and the adjacent halo by 1.0px (24 - 23).
  // The vertical spacing exception is unavailable because centres are 23px
  // apart, and the 23px row is a layout invariant, so the halo is deliberately
  // absent. The target therefore remains pre-existing AA debt; this test does
  // not claim 2.5.8 compliance. Same-row centres are 29.82px apart, which does
  // not fix the vertical axis.
  const pillHeight = 23.25;
  const rowPitch = 23;
  const halo = 24;
  const pillOverhang = (pillHeight - rowPitch) / 2;
  const haloOverhang = (halo - pillHeight) / 2;
  assert.ok(Math.abs(pillOverhang + haloOverhang - 0.5) < 1e-9, "adjacent-row overlap is 0.5px");
  assert.ok(Math.abs(2 * pillOverhang + haloOverhang - 0.625) < 1e-9, "adjacent visible-action overlap is 0.625px");
  assert.ok(Math.abs(halo - rowPitch - 1) < 1e-9, "adjacent-halo overlap is 1.0px");
  const actionCentres = 26.33 / 2 + 2 + 29.31 / 2;
  assert.ok(actionCentres >= 24, `same-row file-action centres are ${actionCentres.toFixed(2)}px apart`);
});

// ------------------------------------------------- changes list/tree toggle
test("the changes view toggle is transparent at rest but always clickable", () => {
  assert.equal(declaration(".changes-more-wrap", "position"), "relative", "the wrapper anchors the title-row toggle");
  assert.equal(declaration(".changes-view-toggle", "position"), "absolute", "the toggle is out of the summary flow");
  assert.equal(declaration(".changes-view-toggle", "right"), "0", "it sits at the right end of the title row");
  assert.equal(declaration(".changes-more > summary", "padding-right"), "24px", "the title reserves the toggle's corner");

  assert.equal(declaration(".changes-view-toggle", "opacity"), "0", "the toggle is hidden at rest");
  assert.equal(declaration(".changes-view-toggle", "visibility"), undefined, "it is not removed from hit testing");
  assert.equal(declaration(".changes-view-toggle", "pointer-events"), undefined, "a cold press still reaches the hidden button");

  assert.equal(declaration(".changes-more-wrap:hover > .changes-view-toggle", "opacity"), "1", "hovering the region reveals it");
  assert.equal(declaration(".changes-more-wrap:focus-within > .changes-view-toggle", "opacity"), "1", "keyboard focus inside reveals it");
  assert.equal(declaration(".changes-view-toggle:focus", "opacity"), "1", "the focused toggle itself stays visible");

  assert.match(
    declaration(".changes-view-toggle", "color") ?? "",
    /--vscode-icon-foreground/,
    "the icon uses the icon token, paired with its own background"
  );
  assert.match(
    declaration(".changes-view-toggle:focus-visible", "outline") ?? "",
    /--vscode-focusBorder/,
    "the focus ring is the themed focus token"
  );
});

test("tree rows indent by one variable and truncate inside a 260px sidebar", () => {
  // One custom property per row, not nested container padding: the latter grows
  // with depth and eventually pushes the row past the sidebar width.
  assert.equal(declaration(".change-file", "padding"), "3px 5px 3px calc(5px + var(--change-depth, 0) * 14px)");
  // 5px padding + the 2px border the file rows draw keeps the arrow aligned
  // with the file badge without a disconnected directory-only vertical bar.
  assert.equal(declaration(".change-dir", "padding"), "3px 5px 3px calc(7px + var(--change-depth, 0) * 14px)");
  assert.equal(declaration(".change-dir", "border-left"), undefined, "directory rows do not draw a row-box-edge vertical bar");
  assert.equal(declaration(".change-dir", "font-size"), "13px", "directory rows use the file-name size, not the old 11.5px");
  assert.equal(declaration(".change-dir-children", "padding"), undefined, "directory containers add no nested indentation");

  // The overflow invariants that keep a deep tree inside 260px: a zero
  // min-width lets the flex children shrink, and both name spans truncate.
  assert.equal(declaration(".change-tree", "min-width"), "0");
  assert.equal(declaration(".change-file", "min-width"), "0");
  assert.equal(declaration(".change-dir", "min-width"), "0");
  assert.equal(declaration(".change-dir", "box-sizing"), "border-box", "100% width includes the indent padding");
  assert.equal(declaration(".change-dir", "width"), "100%");
  assert.equal(declaration(".change-dir .dir-name", "min-width"), "0");
  assert.equal(declaration(".change-dir .dir-name", "overflow"), "hidden");
  assert.equal(declaration(".change-dir .dir-name", "text-overflow"), "ellipsis");
  assert.equal(declaration(".change-file .file-name", "text-overflow"), "ellipsis");

  // The arrow occupies the same 13px slot as `.file-state`; with the shared 6px
  // gap, directory and file names start on the same column at every depth.
  assert.equal(declaration(".change-dir", "gap"), "6px");
  assert.equal(declaration(".change-dir .dir-arrow", "flex"), "0 0 13px");
  assert.equal(declaration(".change-dir .dir-arrow", "width"), "13px");
  assert.equal(declaration(".change-dir .dir-arrow", "height"), "13px");
  assert.equal(declaration(".change-dir .dir-arrow", "display"), "flex");
  assert.equal(declaration(".change-dir .dir-arrow", "align-items"), "center");
  assert.equal(declaration(".change-dir .dir-arrow", "justify-content"), "center");
  assert.equal(declaration(".change-dir .dir-arrow::before", "border-top"), "5px solid currentColor", "the triangle is centred inside the slot");

  // The arrow rotates instantly: no transition, so there is no motion for
  // prefers-reduced-motion to suppress, and no per-rebuild entrance animation.
  assert.equal(declaration('.change-dir[aria-expanded="false"] .dir-arrow', "transform"), "rotate(-90deg)");
  assert.equal(declaration(".change-dir .dir-arrow", "transition"), undefined);
  assert.equal(declaration(".change-dir-children[hidden]", "display"), "none", "a collapsed group is not painted");
});

// --------------------------------------------------------- batch E4: in-field
test("the clear icon is positioned inside the search field", () => {
  // The wrapper takes over the input's flex slot, so the controls row keeps its
  // two-column layout; the icon is absolute and never a second column.
  assert.equal(declaration(".search-field.has-clear", "position"), "relative", "the filtered wrapper anchors the icon");
  assert.equal(declaration(".search-field", "flex"), "1 1 150px", "the wrapper keeps the input's old flex basis");
  assert.equal(declaration(".search-field", "min-width"), "0", "a narrow sidebar can still shrink the field");
  assert.equal(declaration(".commit-search", "width"), "100%", "the input fills the wrapper");
  assert.equal(declaration(".commit-search", "padding"), "4px 24px 4px 6px", "the right padding reserves the icon's corner");
  assert.equal(declaration(".btn.clear-filter", "position"), "absolute", "the icon is inside the field, not a flex sibling");
  assert.equal(declaration(".btn.clear-filter", "right"), "3px", "the icon hugs the input's right edge");
  assert.equal(declaration(".btn.clear-filter", "top"), "50%", "the icon is vertically centred");
  assert.equal(declaration(".btn.clear-filter", "transform"), "translateY(-50%)", "the centring transform carries the icon's own height");
});

// ---------------------------------------------------------------- N7: error
test("compose error copy meets AA while red stays on the border", () => {
  const document = new JSDOM(composeDocument(), { runScripts: "outside-only", url: "https://compose.test/" });
  try {
    const style = /<style>([\s\S]*?)<\/style>/.exec(composeDocument())![1];
    const panel = new JSDOM(`<!doctype html><style>${style}</style>`);
    const sheet = panel.window.document.styleSheets[0] as CSSStyleSheet;
    const rule = [...sheet.cssRules].find(
      (candidate) => (candidate as CSSStyleRule).selectorText === ".error"
    ) as CSSStyleRule | undefined;
    assert.ok(rule, "the compose error style exists");

    const colour = rule.style.getPropertyValue("color").trim();
    assert.doesNotMatch(colour, /--vscode-errorForeground\)/, "error body text does not use the UI red");
    const border = rule.style.getPropertyValue("border-left-color").trim();
    assert.match(border, /--vscode-(inputValidation-errorBorder|errorForeground)/, "the red is kept on the border");

    for (const [name, theme] of Object.entries(themes)) {
      const foreground = tokenColor(colour, theme);
      const background = theme.editorBackground;
      const contrast = ratio(foreground, background);
      assert.ok(contrast >= 4.5, `${name}: compose error copy ${contrast.toFixed(2)} >= 4.5`);
    }
  } finally {
    document.window.close();
  }
});

// --------------------------------------------------- danger copy (F5: #2)
test("danger copy meets AA on the button fills, hover fill and menus", () => {
  const danger = declaration(".danger-btn", "color");
  const dangerHoverBackground = declaration(".danger-btn:hover:not(:disabled)", "background");
  const menuDanger = declaration(".menu .item.danger", "color");
  const menuDangerHover = declaration(".menu .item.danger:hover", "color");
  assert.ok(danger, "the danger button declares its colour");
  assert.match(danger, /--vscode-list-errorForeground/, "body-size danger text uses the list-error token, not the editor red");
  assert.match(menuDanger ?? "", /--vscode-list-errorForeground/, "menu danger text uses the list-error token");
  // The lighter secondary hover fill cannot carry list-errorForeground to 4.5
  // (dark #F88070 on #3C3C3C 4.37; light #B01011 on #CCCCCC 4.47), so danger
  // buttons keep the resting fill and signal hover with a ring instead.
  assert.equal(dangerHoverBackground, "var(--vscode-button-secondaryBackground)", "the danger hover keeps the readable resting fill");
  assert.match(menuDangerHover ?? "", /--vscode-menu-selectionForeground/, "the selected danger row still uses the menu selection foreground");

  for (const [name, theme] of Object.entries(themes)) {
    const foreground = tokenColor(danger, theme);
    const resting = ratio(foreground, theme.secondaryBackground);
    assert.ok(resting >= 4.5, `${name}: resting danger copy ${resting.toFixed(2)} >= 4.5`);
    // The hover rule deliberately keeps the resting fill, so the same pair is
    // the effective hover contrast; the hover cue is the inset red ring.
    const hoverBackground = tokenColor(dangerHoverBackground!, theme);
    assert.equal(hoverBackground, theme.secondaryBackground, `${name}: the hover fill is the resting fill`);
    const menuContrast = ratio(tokenColor(menuDanger!, theme), theme.menuBackground);
    assert.ok(menuContrast >= 4.5, `${name}: menu danger copy ${menuContrast.toFixed(2)} >= 4.5`);
    const selectionContrast = ratio(theme.menuSelectionForeground, theme.menuSelectionBackground);
    assert.ok(selectionContrast >= 4.5, `${name}: selected danger row ${selectionContrast.toFixed(2)} >= 4.5`);
  }
});

// -------------------------------------------------- disabled menu row (F5: #5)
test("a disabled menu row keeps an opaque selected surface and readable text", () => {
  assert.equal(declaration(".menu .item.disabled", "opacity"), undefined, "the container is not dimmed as a whole");
  const idle = declaration(".menu .item.disabled", "color");
  assert.match(idle ?? "", /--vscode-disabledForeground/, "only the text/icon colour carries the disabled cue");
  const focusedColor = declaration(".menu .item.disabled:focus-visible", "color");
  const focusedBackground = declaration(".menu .item.disabled:focus-visible", "background");
  assert.match(focusedColor ?? "", /--vscode-menu-selectionForeground/, "focused disabled text keeps the selection foreground");
  assert.match(focusedBackground ?? "", /--vscode-menu-selectionBackground/, "the focused disabled row keeps the opaque selection fill");
  for (const [name, theme] of Object.entries(themes)) {
    const contrast = ratio(theme.menuSelectionForeground, theme.menuSelectionBackground);
    assert.ok(contrast >= 4.5, `${name}: focused disabled row ${contrast.toFixed(2)} >= 4.5`);
  }
});

// ------------------------------------------------------ inline toast (F5: #6)
test("inline toast body text uses the paired foreground", () => {
  const colour = declaration(".inline-toast", "color");
  assert.equal(colour, "var(--vscode-foreground)", "the icon token is not a body-text colour");
  for (const [name, theme] of Object.entries(themes)) {
    const contrast = ratio(theme.foreground, theme.infoBackground);
    assert.ok(contrast >= 4.5, `${name}: inline toast ${contrast.toFixed(2)} >= 4.5`);
  }
});

// -------------------------------------------- aria-disabled button (P2)
/**
 * The resolved token values, generated from the real VS Code theme JSONs and
 * the workbench colour registry. `node scripts/ui-screenshot.mjs --tokens
 * --write-fixture` rewrites this file; the values are not pinned in the test.
 */
interface TokenFixture {
  source: { productName: string; version: string; generator: string };
  themes: Record<string, { tokens: Record<string, string | null>; unresolved: { token: string; id: string; reason: string }[] }>;
}

const tokenFixture: TokenFixture = JSON.parse(
  fs.readFileSync(path.join(root, "test", "fixtures", "theme-tokens.json"), "utf8")
);

function fixtureTokens(theme: string): Record<string, string | null> {
  const entry = tokenFixture.themes[theme];
  assert.ok(entry, `the token fixture carries ${theme}`);
  return entry.tokens;
}

/** A token value, or `null` when the host resolves it to nothing for this theme. */
function tokenValue(theme: string, name: string): string | null {
  const tokens = fixtureTokens(theme);
  assert.ok(Object.prototype.hasOwnProperty.call(tokens, name), `${theme}: fixture has ${name}`);
  return tokens[name];
}

function requiredToken(theme: string, name: string): string {
  const value = tokenValue(theme, name);
  assert.ok(typeof value === "string" && value.length > 0, `${theme}: ${name} resolves to a colour (got ${value})`);
  return value;
}

function resolvedTokenMap(theme: string): Record<string, string> {
  const resolved: Record<string, string> = {};
  for (const [name, value] of Object.entries(fixtureTokens(theme))) {
    if (typeof value === "string") resolved[name] = value;
  }
  return resolved;
}

/** CSS var() -> concrete token value; the fixture is keyed by full `--vscode-*` name. */
function plainToken(value: string, theme: Record<string, string>): string {
  const match = /^var\((--vscode-[\w-]+)(?:,\s*(.+))?\)$/.exec(value.trim());
  if (!match) return value.trim();
  if (Object.prototype.hasOwnProperty.call(theme, match[1])) return theme[match[1]];
  return match[2] ? plainToken(match[2], theme) : value.trim();
}

interface CssColor {
  r: number;
  g: number;
  b: number;
  a: number;
}

function parseCssColor(value: string): CssColor | undefined {
  const hex = /^#([0-9a-fA-F]{3,8})$/.exec(value.trim());
  if (hex) {
    const raw = hex[1].length === 3 || hex[1].length === 4 ? [...hex[1]].map((part) => part + part).join("") : hex[1];
    return {
      r: parseInt(raw.slice(0, 2), 16),
      g: parseInt(raw.slice(2, 4), 16),
      b: parseInt(raw.slice(4, 6), 16),
      a: raw.length === 8 ? parseInt(raw.slice(6, 8), 16) / 255 : 1,
    };
  }
  const rgbMatch = /^rgba?\(([^)]+)\)$/.exec(value.trim());
  if (!rgbMatch) return undefined;
  const parts = rgbMatch[1].split(",").map((part) => parseFloat(part.trim()));
  return { r: parts[0], g: parts[1], b: parts[2], a: parts.length > 3 ? parts[3] : 1 };
}

/** Source-over compositing, returned as `#rrggbb`. */
function compositeOver(top: string, bottom: string): string {
  const first = parseCssColor(top);
  const second = parseCssColor(bottom);
  assert.ok(first && second, `both colours parse (${top} over ${bottom})`);
  const alpha = first.a + second.a * (1 - first.a);
  assert.ok(alpha > 0, "the composited result is not fully transparent");
  const channel = (a: number, b: number) => Math.round((a * first.a + b * second.a * (1 - first.a)) / alpha);
  return `#${[channel(first.r, second.r), channel(first.g, second.g), channel(first.b, second.b)]
    .map((part) => part.toString(16).padStart(2, "0"))
    .join("")}`;
}

test("disabled aria buttons paint AA ink on the real fills in four themes", () => {
  const base = '.btn[aria-disabled="true"]';
  assert.equal(declaration(base, "opacity"), undefined, "the button is not dimmed as a whole");
  assert.equal(declaration(base, "cursor"), "not-allowed", "the pointer cursor matches the inert state");

  const primary = declaration('.btn.primary[aria-disabled="true"]', "color");
  const secondary = declaration('.btn:not(.primary)[aria-disabled="true"]', "color");
  assert.match(primary ?? "", /--vscode-button-foreground/, "primary uses the ink paired with its fill");
  assert.match(secondary ?? "", /--vscode-button-secondaryForeground/, "secondary uses the paired foreground");

  const themesUnderTest = Object.keys(tokenFixture.themes);
  assert.equal(themesUnderTest.length, 4, "the fixture carries all four themes");
  for (const name of themesUnderTest) {
    const theme = resolvedTokenMap(name);
    // The fill is the surface the button actually paints. HC Black registers a
    // null button fill, so both variants fall through to the sidebar surface.
    const fallbackFill = requiredToken(name, "--vscode-sideBar-background");
    const primaryFill = tokenValue(name, "--vscode-button-background") ?? fallbackFill;
    const secondaryFill = tokenValue(name, "--vscode-button-secondaryBackground") ?? fallbackFill;
    const primaryInk = plainToken(primary!, theme);
    const secondaryInk = plainToken(secondary!, theme);
    const primaryContrast = ratio(primaryInk, primaryFill);
    const secondaryContrast = ratio(secondaryInk, secondaryFill);
    assert.ok(primaryContrast >= 4.5, `${name}: primary disabled ink ${primaryContrast.toFixed(2)} >= 4.5`);
    assert.ok(secondaryContrast >= 4.5, `${name}: secondary disabled ink ${secondaryContrast.toFixed(2)} >= 4.5`);
  }
});

// ------------------------------------------------ selected vs focus (F5: #4)
test("a selected focused row gets a 2px ring distinct from the selection outline", () => {
  const ring = declaration(".commit.selected:focus-visible", "outline");
  assert.ok(ring, "the selected focused row declares its own ring");
  assert.match(ring, /^2px solid var\(/, "the ring is visibly thicker than the 1px selection outline");
  assert.equal(declaration(".commit.selected:focus-visible", "outline-offset"), "-2px", "the thicker ring stays inside the row");
  assert.ok(outlineColor(".commit.selected:focus-visible", themes.dark), "the ring colour resolves");
  for (const [name, theme] of Object.entries(themes)) {
    const focusedContrast = ratio(outlineColor(".commit.selected:focus-visible", theme)!, theme.inactiveSelectionBackground);
    assert.ok(focusedContrast >= 3, `${name}: selected+focus ring ${focusedContrast.toFixed(2)} >= 3`);
    const baseContrast = ratio(theme.focusBorder, theme.sideBarBackground);
    assert.ok(baseContrast >= 3, `${name}: unselected focus ring ${baseContrast.toFixed(2)} >= 3`);
  }
});

// -------------------------------------- HC keyboard pickup vs focus (G5)
// Both theme names and their body classes are structural; every colour comes
// from the generated token fixture.
const hcOutlineThemes = {
  hc_black: {
    bodyClasses: ["body.vscode-high-contrast"],
  },
  hc_light: {
    bodyClasses: ["body.vscode-high-contrast", "body.vscode-high-contrast-light"],
  },
};

/**
 * The HC override that caused the regression was scoped to
 * `body.vscode-high-contrast[-light] .commit:focus-visible`, so reading only
 * the base `.commit:focus-visible` declaration would pass the broken build.
 * Pick up the body-scoped rule that wins by specificity in that theme.
 */
function themedOutline(selector: string, bodyClasses: string[]): string | undefined {
  let base: string | undefined;
  let themed: string | undefined;
  for (const rule of rules) {
    for (const part of rule.selectorText.split(",").map((candidate) => candidate.trim())) {
      if (part === selector) base = rule.style.getPropertyValue("outline").trim() || base;
      else if (bodyClasses.some((body) => part === `${body} ${selector}`)) {
        themed = rule.style.getPropertyValue("outline").trim() || themed;
      }
    }
  }
  return themed ?? base;
}

function outlineWidth(selector: string, bodyClasses: string[] = []): number {
  const value = themedOutline(selector, bodyClasses);
  assert.ok(value, `${selector} declares an outline`);
  const match = /^(\d+(?:\.\d+)?)px solid var\(--vscode-focusBorder/.exec(value!);
  assert.ok(match, `${selector} paints the 1px focus token without a body-scoped override`);
  return Number(match[1]);
}

test("HC keyboard pickup keeps a 2px ring distinct from ordinary 1px focus", () => {
  for (const [name, theme] of Object.entries(hcOutlineThemes)) {
    assert.equal(outlineWidth(".commit:focus-visible", theme.bodyClasses), 1, `${name}: ordinary focus is 1px`);
    assert.equal(outlineWidth(".commit.keyboard-pickup", theme.bodyClasses), 2, `${name}: keyboard pickup is 2px`);
    // The pickup row's own fill is `list.activeSelectionBackground`, which both
    // HC themes register as null; the pointer/hover state that produced the
    // measured frame painted the translucent list hover overlay over the
    // sidebar surface. Compose that from the fixture instead of pinning it.
    const focusBorder = requiredToken(name, "--vscode-focusBorder");
    const hover = requiredToken(name, "--vscode-list-hoverBackground");
    const sideBar = requiredToken(name, "--vscode-sideBar-background");
    const pickupBackground = compositeOver(hover, sideBar);
    assert.ok(
      ratio(focusBorder, pickupBackground) >= 3,
      `${name}: the pickup ring stays visible on its fill (${ratio(focusBorder, pickupBackground).toFixed(2)})`
    );
  }
});

// ------------------------------------------------ banner layout (F5: #7)
test("banner content scrolls while its action bar stays fixed and opaque", () => {
  assert.equal(declaration(".banner", "max-height"), "45vh", "the banner keeps its viewport bound");
  assert.equal(declaration(".banner", "box-sizing"), "border-box", "45vh includes the banner's padding and border");
  assert.equal(declaration(".banner", "overflow-y"), "hidden", "the banner itself no longer scrolls the actions away");
  assert.equal(declaration(".banner-body", "overflow-y"), "auto", "the diagnostic body owns the scroll");
  assert.equal(declaration(".banner-body", "min-height"), "0", "the flex child is allowed to shrink below its content");
  assert.equal(declaration(".banner-footer", "background"), "inherit", "the fixed action bar paints the banner's own opaque fill");
  assert.equal(declaration(".banner-footer", "flex"), "0 0 auto", "the action bar never shrinks out of the banner");
});

// --------------------------------------------------- short menu (F5: #11)
test("the context menu caps its height and scrolls internally", () => {
  assert.equal(declaration(".menu", "max-height"), "calc(100vh - 8px)", "the menu never grows past the viewport");
  assert.equal(declaration(".menu", "overflow-y"), "auto", "a taller menu scrolls instead of clipping");
  assert.equal(declaration(".menu", "box-sizing"), "border-box", "the cap includes padding and border");
});

// --------------------------------------- audit-token resolver (P2-2)
let harnessPromise: Promise<any> | undefined;

function auditHarness(): Promise<any> {
  if (!harnessPromise) {
    // Keep the dynamic import out of TypeScript's CommonJS transform: the
    // harness is ESM and `import()` inside a Function body is left untouched.
    const load = new Function("url", "return import(url)") as (url: string) => Promise<any>;
    harnessPromise = load(pathToFileURL(path.join(root, "scripts", "ui-screenshot.mjs")).href);
  }
  return harnessPromise;
}

test("the audit resolver registers every stylesheet token across alias and expression forms", async () => {
  const tokenIds = [...new Set([...stylesheet.matchAll(/var\((--vscode-[\w-]+)/g)].map((match) => match[1]))]
    .map((token) => token.replace(/^--vscode-/, "").replace(/-/g, "."));
  const palette = '{dark:"#101010",light:"#202020",hcDark:"#303030",hcLight:"#404040"}';
  const fixture = tokenIds.map((id, index) => {
    if (id.startsWith("terminal.ansi")) {
      return `"${id}":{index:${index},defaults:${palette}}`;
    }
    if (id === "foreground") {
      return `var baseForeground=V("foreground",${palette},h(1))`;
    }
    if (id === "button.foreground") {
      return 'V("button.foreground",he.white,h(2))';
    }
    if (id === "input.foreground" || id === "editorHoverWidget.foreground") {
      return `V("${id}",baseForeground,h(3))`;
    }
    if (id === "widget.shadow") {
      return 'V("widget.shadow",{dark:gt(he.black,.36),light:gt(he.black,.16),hcDark:null,hcLight:null},h(4))';
    }
    return `V("${id}",${palette},h(5))`;
  }).join(";");

  const harness = await auditHarness();
  const defaults = harness.readColorDefaults({ source: fixture }) as Record<string, Record<string, string | null>>;
  const vars: Record<string, string> = {};
  for (const [id, value] of Object.entries(defaults)) {
    for (const colour of Object.values(value)) {
      if (colour) vars[`--vscode-${id.replace(/\./g, "-")}`] = colour;
    }
  }

  assert.deepEqual(
    harness.unresolvedTokens(vars, stylesheet),
    [],
    "no stylesheet token falls through the parser; this is a zero-unresolved upper bound"
  );
  assert.equal(defaults["button.foreground"].hcLight, "#ffffff", "a spec constant resolves for every kind");
  assert.equal(defaults["input.foreground"].hcLight, "#404040", "a `var ` alias resolves by kind");
  assert.equal(defaults["terminal.ansiBrightCyan"].hcLight, "#404040", "terminal ANSI defaults are scanned");
});

test("the token resolver reads he.lightgrey and distinguishes a parse miss from an absent theme value", async () => {
  const harness = await auditHarness();
  const source = [
    'V("editorRuler.foreground",{dark:"#5A5A5A",light:he.lightgrey,hcDark:he.white,hcLight:"#292929"},h(1))',
    'V("ghost.token",{light:he.unknownColour,hcDark:null},h(2))',
  ].join(";");
  const defaults = await harness.readColorDefaults({ source });
  assert.equal(defaults["editorRuler.foreground"].light, "#D3D3D3", "he.lightgrey resolves to the registry constant");
  const details = harness.unresolvedDetails(
    {},
    defaults,
    "light_modern",
    "a{color:var(--vscode-ghost-token)}"
  );
  assert.deepEqual(details, [
    {
      token: "--vscode-ghost-token",
      id: "ghost.token",
      reason: "present-but-unresolved",
    },
  ]);
});
