#!/usr/bin/env node
/**
 * Renders the real sidebar webview to PNG files, outside VS Code.
 *
 * Why this exists: the jsdom suite can prove that a class or a text node
 * changed, and CDP can prove a computed colour, but neither can answer "does
 * this look right". A screenshot can. The webview is plain HTML + CSS + one
 * IIFE, so a headless browser reproduces it faithfully — the only thing missing
 * is the VS Code chrome around it (activity bar, title bar, real sidebar
 * width), which is not what any of these changes touch.
 *
 * Everything here is taken from the real sources, so the render cannot drift:
 *   - the body markup is sliced out of `src/ui/rebaseViewProvider.ts`;
 *   - `media/style.css` and `media/main.js` are served as-is;
 *   - `--vscode-*` variables are derived from the shipped theme JSONs, walking
 *     their `include` chain, so every token the CSS falls back on is present.
 *
 * `acquireVsCodeApi` is stubbed: it records what the webview posts and lets the
 * driver push host messages back in. That is enough to reach every visual
 * state, because `main.js` only ever renders from the state it is handed.
 *
 * Usage:
 *   node scripts/ui-screenshot.mjs [--out DIR] [--theme a,b] [--only name,name]
 *                                  [--width N] [--height N] [--audit] [--probe]
 *                                  [--debug-style]
 *
 * `--probe` writes `probe.json` from the `window.__probe` object the
 * focus-refresh / kbd-focus-loss / live-mutation / error-keyboard scenarios
 * fill in. Those scenarios assert behaviour (focus survival, reorder count,
 * mutation count, keyboard scrolling), which a PNG cannot show.
 *
 * Defaults to `D:\tmp\grv-ui-shots` so a render never dirties the working tree.
 */

import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const flag = (name, fallback) => {
  const at = args.indexOf(`--${name}`);
  return at >= 0 && args[at + 1] ? args[at + 1] : fallback;
};
const outDir = path.resolve(flag("out", "D:/tmp/grv-ui-shots"));
const themes = flag("theme", "dark_modern,light_modern,hc_black,hc_light").split(",");
const only = flag("only", "").split(",").filter(Boolean);
// The sidebar view and the compose panel are different webviews with different
// markup, viewport and scenarios; `--surface compose` renders the second one.
const surface = flag("surface", "sidebar");
// Each theme gets its own debug port; the base is randomised per process so two
// renders can run side by side (before/after comparisons, a reviewer's harness).
const portBase = Number(flag("port", String(9000 + Math.floor(Math.random() * 900))));
// VS Code's default sidebar is 300px; 340 leaves room for a wider panel.
const viewportWidth = Number(flag("width", "340"));
// The height matters to the banner bound (`45vh`) and to whether a scrolled
// action stays inside both the banner's scrollport and the window.
const viewportHeight = Number(flag("height", "720"));

/**
 * The theme JSONs and the workbench bundle are the only authoritative sources
 * for the `--vscode-*` variables, so they come from an installed VS Code rather
 * than from a checked-in copy that would drift. `VSCODE_APP_PATH` overrides the
 * search when VS Code lives somewhere unusual.
 */
function findVSCodeRoot() {
  const candidates = [
    process.env.VSCODE_APP_PATH,
    path.join(process.env.LOCALAPPDATA || "", "Programs/Microsoft VS Code/resources/app"),
    "C:/Program Files/Microsoft VS Code/resources/app",
    "/usr/share/code/resources/app",
    "/Applications/Visual Studio Code.app/Contents/Resources/app",
  ].filter(Boolean);
  const found = candidates.find((candidate) => fs.existsSync(path.join(candidate, "extensions/theme-defaults/themes")));
  // Importing this module for the parser tests must not require a VS Code
  // installation. Only the rendering entry point needs the themes and bundle.
  return found;
}

const vscodeRoot = findVSCodeRoot();
const themeDir = vscodeRoot ? path.join(vscodeRoot, "extensions/theme-defaults/themes") : "";
const workbenchBundle = vscodeRoot ? path.join(vscodeRoot, "out/vs/workbench/workbench.desktop.main.js") : "";

// ---------------------------------------------------------------- markup

/**
 * Slice the static body out of the provider template instead of copying it.
 * The template's only interpolation is the script/style URIs in <head> and the
 * trailing <script> tag, so everything between <body> and </body> is literal.
 * A missing id is a hard failure: a silently different skeleton would produce
 * screenshots of a UI that does not exist.
 */
function readWebviewBody() {
  const source = fs.readFileSync(path.join(root, "src/ui/rebaseViewProvider.ts"), "utf8");
  const start = source.indexOf("<body>");
  const end = source.indexOf("</body>");
  if (start < 0 || end < 0) throw new Error("webview template body not found in rebaseViewProvider.ts");
  const body = source
    .slice(start + "<body>".length, end)
    .replace(/<script[^>]*><\/script>/g, "")
    .trim();
  for (const id of ["banner", "context", "context-text", "inline-toast", "changes", "direction", "list", "menu", "tooltip", "live"]) {
    if (!body.includes(`id="${id}"`)) throw new Error(`webview template lost #${id}; the screenshot harness would render a different UI`);
  }
  return body;
}

/**
 * The compose / AI-message panel lives in a single template literal inside
 * `composePanel.ts`, which is why it can be rendered the same way: its markup,
 * its inline styles and its own controller script are all literal. Only the
 * nonce attribute is interpolated, and that is stripped before serving.
 */
function readComposeDocument() {
  const source = fs.readFileSync(path.join(root, "src/ui/composePanel.ts"), "utf8");
  const start = source.indexOf("<!doctype html>");
  const end = source.indexOf("</html>", start);
  if (start < 0 || end < 0) throw new Error("compose panel template not found");
  const raw = source.slice(start, end + "</html>".length);
  // Slice with `source.slice` would hand the browser the *unescaped* template:
  // `split('\\n')` stays two backslashes instead of becoming the single
  // backslash that the shipped HTML carries, so a panel that is correct in
  // production renders as if it were broken. Evaluate the template once, with
  // the same two interpolations the extension supplies.
  let template;
  try {
    template = new Function("nonce", "webview", `return \`${raw}\`;`)("harness-nonce", { cspSource: "http://127.0.0.1" });
  } catch (error) {
    console.warn(`  ! compose template could not be evaluated (${error.message}); falling back to the raw slice, which may render escape sequences wrongly`);
    template = raw;
  }
  const style = /<style>([\s\S]*?)<\/style>/.exec(template);
  const body = /<body>([\s\S]*?)<\/body>/.exec(template);
  if (!style || !body) throw new Error("compose panel template lost its style or body");
  // Keep the panel's own controller script: it is what turns host messages into
  // the states under review. Only the nonce attribute is dropped.
  const inner = body[1].replace(/<script[^>]*>([\s\S]*?)<\/script>/, (_, script) => `<script>${script}</script>`);
  for (const id of ["subject", "body", "extra", "generate", "apply", "close"]) {
    if (!inner.includes(`id="${id}"`)) throw new Error(`compose panel lost #${id}`);
  }
  return { style: style[1], body: inner };
}

// ---------------------------------------------------------------- themes

/** Merge a theme's `include` chain: later (includer) colours win. */
function loadTheme(name, seen = new Set()) {
  if (seen.has(name)) return {};
  seen.add(name);
  const file = path.join(themeDir, `${name}.json`);
  const theme = JSON.parse(fs.readFileSync(file, "utf8"));
  const inherited = theme.include ? loadTheme(path.basename(theme.include).replace(/\.json$/, ""), seen) : {};
  return { ...inherited, ...(theme.colors || {}) };
}

/**
 * Theme JSONs only carry what a theme overrides. Everything else — charts.*,
 * gitDecoration.*, list.hoverBackground, most of the High Contrast palette —
 * comes from colour-registry defaults that the workbench registers at startup.
 * Ignoring them renders `var(--x, fallback)` and quietly screenshots the wrong
 * colours, so the bundle is parsed for those defaults once and cached.
 *
 * Minified registrations look like `V("charts.green",{dark:"#89D185",...},h(1))`,
 * or reuse another registration through a variable (`charts.blue` is `mf`,
 * which is the `editorInfo.foreground` registration).
 */
function readColorDefaults(options = {}) {
  const cacheFile = path.join(outDir, ".vscode-color-defaults.json");
  const sourceOverride = options.source;
  if (!sourceOverride && !fs.existsSync(workbenchBundle)) return {};
  const stamp = sourceOverride ? 0 : fs.statSync(workbenchBundle).mtimeMs;
  if (!sourceOverride && fs.existsSync(cacheFile)) {
    const cached = JSON.parse(fs.readFileSync(cacheFile, "utf8"));
    // `version` guards against reusing a cache written before extension colours,
    // bundle constants and the terminal ANSI map were added to the resolver.
    if (cached.version === 9 && cached.stamp === stamp) {
      return attachRegistry(cached.defaults, cached.registry || []);
    }
  }
  function attachRegistry(defaults, entries) {
    const registry = new Map(
      entries.map((entry) => [
        entry.id,
        {
          declared: entry.declared == null ? null : new Set(entry.declared),
          resolved: new Set(entry.resolved || []),
        },
      ])
    );
    Object.defineProperty(defaults, "__registry", { value: registry, enumerable: false, configurable: true });
    return defaults;
  }
  const source = sourceOverride ?? fs.readFileSync(workbenchBundle, "utf8");
  // A spec is an object literal or a colour expression, not just a bare
  // identifier: `he.white`, `he.fromHex("#0F4A85").transparent(.1)`,
  // `gt(yi,.7)` and `Uw(Cv,.2)` all occur as the second `V(...)` argument.
  const spec = String.raw`(?:\{[^{}]{0,800}\}|[A-Za-z_$][\w$]*(?:\([^()]*\))?(?:\.[A-Za-z_$][\w$]*(?:\([^()]*\))?)*)`;
  const idPattern = String.raw`[a-zA-Z][\w-]*(?:\.[\w-]+)+|focusBorder|foreground|contrastBorder|descriptionForeground|disabledForeground|errorForeground`;
  // The trailing `h(id, fallback)` is not always present (`debugTokenExpression`
  // is followed by its description string), so it must not be part of the match.
  // Capture the optional assignment target separately from the minified factory
  // name: `yi=V("foreground", ...)` registers under `yi`, while a bare `V(...)`
  // call has no alias. Confusing the two is what left `gt(yi,.7)` unresolved.
  const registration = new RegExp(String.raw`(?:(?:var\s+)?([A-Za-z_$][\w$]*)\s*=\s*)?[A-Za-z_$][\w$]*\(\s*"(${idPattern})"\s*,\s*(${spec})`, "g");
  // Colours are also written as expressions (`he.white`,
  // `he.white.transparent(.1)`, `he.fromHex("#0F4A85").transparent(.1)`,
  // `gt(yi,.7)`) rather than string literals. Resolve only the expression forms
  // the registry actually uses; an unrecognised one stays undefined and is
  // reported by `unresolvedTokens` instead of becoming a plausible-looking
  // approximation.
  const constants = {
    "he.white": "#ffffff",
    "he.black": "#000000",
    "he.lightgrey": "#D3D3D3",
    "he.transparent": "transparent",
  };
  // Minified registration variables referenced by later registrations
  // (`foreground` is `yi`, and `descriptionForeground` uses `gt(yi,.7)`).
  const registryVars = {};
  const alpha = (value) => Math.max(0, Math.min(1, Number(value)));
  const rgba = (hex, opacity = 1) => {
    const raw = hex.replace(/^#/, "");
    const expanded = raw.length === 3 || raw.length === 4 ? [...raw].map((part) => part + part).join("") : raw;
    const own = expanded.length === 8 ? parseInt(expanded.slice(6, 8), 16) / 255 : 1;
    return `rgba(${parseInt(expanded.slice(0, 2), 16)}, ${parseInt(expanded.slice(2, 4), 16)}, ${parseInt(expanded.slice(4, 6), 16)}, ${Number((own * opacity).toFixed(3))})`;
  };
  const withAlpha = (colour, opacity) => {
    if (colour === "transparent") return colour;
    if (colour.startsWith("#")) return rgba(colour, opacity);
    const match = /^rgba?\(([^)]+)\)$/.exec(colour);
    if (!match) return undefined;
    const parts = match[1].split(",").map((part) => parseFloat(part.trim()));
    const own = parts.length > 3 ? parts[3] : 1;
    return `rgba(${parts[0]}, ${parts[1]}, ${parts[2]}, ${Number((own * opacity).toFixed(3))})`;
  };
  const parseColorValue = (expression, kind) => {
    const raw = expression.trim();
    if (!raw) return undefined;
    if (raw === "null") return null;
    const literal = /^"([^"]*)"$/.exec(raw);
    if (literal) return literal[1];
    if (Object.hasOwn(constants, raw)) return constants[raw];
    if (registryVars[raw] && Object.hasOwn(registryVars[raw], kind)) return registryVars[raw][kind];
    let match;
    if ((match = /^gt\(\s*([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)?)\s*,\s*([\d.]+)\s*\)$/.exec(raw))) {
      const base = constants[match[1]] ?? registryVars[match[1]]?.[kind];
      return base ? withAlpha(base, alpha(match[2])) : undefined;
    }
    if ((match = /^[A-Za-z_$][\w$]*\.fromHex\(\s*["']#?([0-9a-fA-F]{3,8})["']\s*\)(?:\.transparent\(\s*([\d.]+)\s*\))?$/.exec(raw))) {
      return rgba(match[1], match[2] === undefined ? 1 : alpha(match[2]));
    }
    if ((match = /^([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)?)\.transparent\(\s*([\d.]+)\s*\)$/.exec(raw))) {
      const base = constants[match[1]] ?? registryVars[match[1]]?.[kind];
      return base ? withAlpha(base, alpha(match[2])) : undefined;
    }
    return undefined;
  };
  const splitTopLevel = (text) => {
    const parts = [];
    let start = 0, depth = 0, quote = null;
    for (let index = 0; index < text.length; index++) {
      const char = text[index];
      if (quote) {
        if (char === "\\") index++;
        else if (char === quote) quote = null;
        continue;
      }
      if (char === '"' || char === "'") { quote = char; continue; }
      if (char === "(" || char === "[" || char === "{") depth++;
      else if (char === ")" || char === "]" || char === "}") depth--;
      else if (char === "," && depth === 0) { parts.push(text.slice(start, index)); start = index + 1; }
    }
    parts.push(text.slice(start));
    return parts;
  };
  /** The first balanced `{...}` at the start of `text`, ignoring quoted braces. */
  const objectSlice = (text) => {
    if (!text.startsWith("{")) return "";
    let depth = 0;
    let quote = null;
    for (let index = 0; index < text.length; index++) {
      const char = text[index];
      if (quote) {
        if (char === "\\") index++;
        else if (char === quote) quote = null;
        continue;
      }
      if (char === '"' || char === "'") { quote = char; continue; }
      if (char === "{") depth++;
      else if (char === "}") {
        depth--;
        if (depth === 0) return text.slice(0, index + 1);
      }
    }
    return text;
  };
  /** The theme keys an object spec claims, so an unresolved key is not "absent". */
  const declaredKinds = (text) => {
    const trimmed = text.trim();
    if (!trimmed.startsWith("{")) return null;
    const body = objectSlice(trimmed).slice(1, -1);
    return new Set(
      splitTopLevel(body)
        .map((entry) => entry.slice(0, entry.indexOf(":")).trim())
        .filter((kind) => /^(dark|light|hcDark|hcLight)$/.test(kind))
    );
  };
  const parseObject = (text) => {
    const trimmed = objectSlice(text.trim());
    if (!trimmed.startsWith("{")) return {};
    const found = {};
    for (const entry of splitTopLevel(trimmed.slice(1, trimmed.lastIndexOf("}")))) {
      const at = entry.indexOf(":");
      if (at < 0) continue;
      const kind = entry.slice(0, at).trim();
      if (!/^(dark|light|hcDark|hcLight)$/.test(kind)) continue;
      const value = parseColorValue(entry.slice(at + 1), kind);
      // Preserve an explicit `null`: it is a registered "this theme has no
      // colour" answer, not a parser miss, and the audit report distinguishes
      // the two.
      if (value !== undefined) found[kind] = value;
    }
    return found;
  };
  const kinds = ["dark", "light", "hcDark", "hcLight"];
  const resolveExpression = (expression) => {
    const found = {};
    for (const kind of kinds) {
      const value = parseColorValue(expression, kind);
      if (value !== undefined) found[kind] = value;
    }
    return found;
  };
  // Slice the first argument of `fn("id", value, ...)` without treating a
  // parenthesis inside `he.fromHex(...)` as the end of the call.
  const firstArgument = (text) => {
    let depth = 0;
    let quote = null;
    for (let index = 0; index < text.length; index++) {
      const char = text[index];
      if (quote) {
        if (char === "\\") index++;
        else if (char === quote) quote = null;
        continue;
      }
      if (char === '"' || char === "'") { quote = char; continue; }
      if (char === "(" || char === "[" || char === "{") depth++;
      else if (char === ")" || char === "]" || char === "}") {
        if (depth === 0) return text.slice(0, index).trim();
        depth--;
      } else if (char === "," && depth === 0) {
        return text.slice(0, index).trim();
      }
    }
    return text.trim();
  };
  const resolve = (raw) => {
    let spec = raw.trim();
    spec = spec.replace(/^(?:var|let|const)\s+/, "");
    if (spec.startsWith("{")) return parseObject(spec);
    // Follow one hop through an alias. Minified aliases are written both as
    // `yi=V(...)` and `var yi=V(...)`; the latter was invisible to the old
    // pattern because `var ` sits between the delimiter and the name.
    const escaped = spec.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const hit = new RegExp(String.raw`(?:^|[,;(])\s*(?:(?:var|let|const)\s+)?${escaped}\s*=`).exec(source);
    const expression = (hit ? source.slice(hit.index + hit[0].length) : spec).trim();
    if (expression.startsWith("{")) return parseObject(expression);
    const call = /^[A-Za-z_$][\w$]*\(\s*"[^"]+"\s*,\s*/.exec(expression);
    if (call) {
      const rest = expression.slice(call[0].length);
      if (rest.startsWith("{")) return parseObject(rest);
      return resolveExpression(firstArgument(rest));
    }
    return resolveExpression(expression);
  };
  const defaults = {};
  const registry = new Map();
  let match;
  while ((match = registration.exec(source))) {
    const id = match[2];
    if (defaults[id]) continue;
    const parsed = resolve(match[3]);
    registry.set(id, {
      declared: declaredKinds(match[3]),
      resolved: new Set(Object.keys(parsed)),
    });
    if (Object.keys(parsed).length) {
      defaults[id] = parsed;
      if (match[1]) registryVars[match[1]] = parsed;
    }
  }
  // The terminal palette is one object map registered at startup, not a set of
  // `V("terminal.ansi…", …)` calls. Without this scan those tokens are absent
  // even though the workbench paints them.
  const terminal = /"(terminal\.ansi[A-Za-z]+)"\s*:\s*\{\s*index:\s*\d+\s*,\s*defaults:\s*(\{[^{}]*\})/g;
  while ((match = terminal.exec(source))) {
    const parsed = parseObject(match[2]);
    if (Object.keys(parsed).length) {
      defaults[match[1]] = parsed;
      registry.set(match[1], {
        declared: new Set(["dark", "light", "hcDark", "hcLight"]),
        resolved: new Set(Object.keys(parsed)),
      });
    }
  }
  // Not every colour is registered by the workbench: extensions contribute
  // their own through `contributes.colors` (gitDecoration.* lives there, which
  // is why the file-state letters rendered in fallback colours). Those use
  // `highContrast` / `highContrastLight` key names.
  const extensionsDir = !sourceOverride && vscodeRoot ? path.join(vscodeRoot, "extensions") : "";
  for (const entry of extensionsDir && fs.existsSync(extensionsDir) ? fs.readdirSync(extensionsDir) : []) {
    const manifest = path.join(extensionsDir, entry, "package.json");
    if (!fs.existsSync(manifest)) continue;
    let pkg;
    try { pkg = JSON.parse(fs.readFileSync(manifest, "utf8")); } catch { continue; }
    for (const color of pkg.contributes?.colors || []) {
      if (!color.id || defaults[color.id]) continue;
      const value = color.defaults || {};
      const normalized = {};
      if (value.dark) normalized.dark = value.dark;
      if (value.light) normalized.light = value.light;
      if (value.highContrast) normalized.hcDark = value.highContrast;
      if (value.highContrastLight) normalized.hcLight = value.highContrastLight;
      if (Object.keys(normalized).length) {
        defaults[color.id] = normalized;
        registry.set(color.id, {
          declared: new Set(Object.keys(normalized)),
          resolved: new Set(Object.keys(normalized)),
        });
      }
    }
  }
  const serializedRegistry = [...registry].map(([id, entry]) => ({
    id,
    declared: entry.declared == null ? null : [...entry.declared],
    resolved: [...entry.resolved],
  }));
  if (!sourceOverride) {
    fs.writeFileSync(cacheFile, JSON.stringify({ version: 9, stamp, defaults, registry: serializedRegistry }));
  }
  return attachRegistry(defaults, serializedRegistry);
}

const themeKind = (name) =>
  name.startsWith("hc_") ? (name === "hc_black" ? "hcDark" : "hcLight") : name.startsWith("light") ? "light" : "dark";

/**
 * VS Code maps `editor.background` to `--vscode-editor-background`: dots become
 * dashes, case is preserved. Precedence is registry default < theme override,
 * exactly as the workbench resolves it.
 */
function themeVariables(name, defaults) {
  const kind = themeKind(name);
  const vars = {};
  for (const [id, value] of Object.entries(defaults)) {
    if (value[kind]) vars[`--vscode-${id.replace(/\./g, "-")}`] = value[kind];
  }
  for (const [id, value] of Object.entries(loadTheme(name))) vars[`--vscode-${id.replace(/\./g, "-")}`] = value;
  // `widget.shadow` is computed in the bundle (`gt(black, .36)`), not a literal.
  if (kind === "dark") vars["--vscode-widget-shadow"] = "rgba(0, 0, 0, 0.36)";
  if (kind === "light") vars["--vscode-widget-shadow"] = "rgba(0, 0, 0, 0.16)";
  Object.assign(vars, {
    "--vscode-font-family": "'Segoe UI', 'Helvetica Neue', sans-serif",
    "--vscode-editor-font-family": "Consolas, 'Courier New', monospace",
    "--vscode-font-size": "13px",
    "--vscode-font-weight": "normal",
    "--vscode-editor-font-size": "12px",
  });
  return vars;
}

/** A token the stylesheet uses but neither the theme nor the registry defined. */
function unresolvedTokens(vars, extraCss) {
  const css = extraCss ?? fs.readFileSync(path.join(root, "media/style.css"), "utf8");
  const used = new Set([...css.matchAll(/var\((--vscode-[\w-]+)/g)].map((m) => m[1]));
  return [...used].filter((token) => !(token in vars)).sort();
}

/**
 * Classify each unresolved token instead of printing one undifferentiated list:
 * a theme that deliberately registers `null` (HC has no button fill) is not the
 * same as a parser miss, and the two need different follow-up.
 */
function unresolvedDetails(vars, defaults, name, extraCss) {
  const kind = themeKind(name);
  const registry = defaults.__registry;
  return unresolvedTokens(vars, extraCss).map((token) => {
    const id = token.replace(/^--vscode-/, "").replace(/-/g, ".");
    const entry = defaults[id];
    const registered = registry?.get(id);
    if (!entry) {
      return { token, id, reason: registered ? "present-but-unresolved" : "not-registered" };
    }
    if (entry[kind] === null) return { token, id, reason: "null-for-theme" };
    if (!entry[kind]) {
      // The registration exists and its object spec names this theme kind, but
      // the expression did not resolve. That is a parser miss, not a theme
      // that deliberately has no value.
      if (registered && (registered.declared === null || registered.declared.has(kind))) {
        return { token, id, reason: "present-but-unresolved" };
      }
      return { token, id, reason: "absent-for-theme" };
    }
    return { token, id, reason: "present-but-unresolved" };
  });
}

/**
 * The four themes the visual gates exercise. Pinned here rather than taken from
 * `--theme` so regenerating the fixture cannot silently drop a theme.
 */
const FIXTURE_THEMES = ["dark_modern", "light_modern", "hc_black", "hc_light"];
const TOKEN_FIXTURE = path.join(root, "test/fixtures/theme-tokens.json");

/**
 * The checked-in source of truth for the token values the jsdom contrast gates
 * compare against. Every token either webview's CSS reads appears for every
 * theme: a value the host cannot resolve is written as `null` (never omitted),
 * and the `unresolved` list keeps the machine-readable reason.
 *
 * Only generic token values are emitted. Paths, host names and usernames from
 * the local VS Code installation deliberately stay out of this file: the
 * repository is public and the fixture is versioned.
 */
function buildTokenFixture(defaults) {
  const css = fs.readFileSync(path.join(root, "media/style.css"), "utf8");
  const compose = fs.readFileSync(path.join(root, "src/ui/composePanel.ts"), "utf8");
  const sources = `${css}\n${compose}`;
  const tokens = [...new Set([...sources.matchAll(/var\((--vscode-[\w-]+)/g)].map((match) => match[1]))].sort();
  const themesOut = {};
  for (const name of FIXTURE_THEMES) {
    const vars = themeVariables(name, defaults);
    const values = {};
    for (const token of tokens) {
      values[token] = Object.hasOwn(vars, token) ? vars[token] : null;
    }
    themesOut[name] = {
      tokens: values,
      unresolved: unresolvedDetails(vars, defaults, name, sources),
    };
  }
  const appPackage = JSON.parse(fs.readFileSync(path.join(vscodeRoot, "package.json"), "utf8"));
  return {
    source: {
      productName: appPackage.productName || "Visual Studio Code",
      version: appPackage.version || "unknown",
      generator: "node scripts/ui-screenshot.mjs --tokens --write-fixture",
    },
    themes: themesOut,
  };
}

// ---------------------------------------------------------------- fixtures

const authors = [
  { author: "lawrence", authorEmail: "lawrence@example.com", authorInitial: "L", authorColorKey: 0, isCurrentAuthor: true },
  { author: "Sally", authorEmail: "sally@example.com", authorInitial: "S", authorColorKey: 1, isCurrentAuthor: false },
  { author: "Yan", authorEmail: "yan@example.com", authorInitial: "Y", authorColorKey: 2, isCurrentAuthor: false },
];
const hashes = [
  "3f9a1c2e7b0d4a55", "8c1d44f0aa27b311", "b72e0f9c31d8a640",
  "d41a7b2c9e60f833", "e90c55a1db2740fe", "f2b83d6c04a9e711",
  "a1c9e5480b37fd22", "c6f01b73e9a2548d",
];
const subjects = [
  "feat(cif): add Stern-Brocot source rate calculation",
  "fix(isp): clamp exposure when gain is zero",
  "refactor(sensor): extract register table loading",
  "test(cif): cover the fractional-rate boundary",
  "docs: explain the rebase pointer contract",
  "fix(ui): keep the drag hint row visible",
  "chore(deps): bump esbuild to 0.20.0",
  "feat(worktree): stage deletions from the Changes group",
];

function commit(index, overrides = {}) {
  const a = authors[index % authors.length];
  return {
    hash: hashes[index].padEnd(40, "0"),
    shortHash: hashes[index],
    subject: subjects[index],
    date: `${index + 1} hour ago`,
    locked: false,
    ...a,
    ...overrides,
  };
}

const commits = [
  commit(7, { locked: true }),
  commit(6, { locked: true }),
  commit(5, { locked: true }),
  commit(4),
  commit(3),
  commit(2, { author: "Sally", authorEmail: "sally@example.com", authorInitial: "S", authorColorKey: 1 }),
  commit(1),
  commit(0),
];

const baseState = {
  type: "state",
  commits,
  canonicalOrder: commits.map((c) => c.hash),
  canonicalRevision: 7,
  branchName: "feature/cif-rate",
  upstreamRef: "origin/feature/cif-rate",
  aheadCount: 8,
  behindCount: 2,
  rangeLabel: "origin/main..HEAD",
  rebaseInProgress: false,
  // Explicitly off so every `.commit` is a direct child of #list and the
  // scenarios can address rows by index. Collapsing three locked commits would
  // move the later rows inside a <details> and make the index meaningless.
  collapseLockedRuns: false,
  llmConfigured: true,
  hasStaged: true,
  stagedCount: 2,
  hasUnstaged: true,
  unstagedCount: 3,
  changes: [
    { path: "src/cif/rate.ts", indexKind: "modify", worktreeKind: "modify", staged: true, unstaged: true },
    { path: "src/sensor/table.ts", indexKind: "add", worktreeKind: "add", staged: true, unstaged: false },
    { path: "docs/rate.md", indexKind: null, worktreeKind: "modify", staged: false, unstaged: true },
    { path: "test/tmp-output.log", indexKind: null, worktreeKind: "untracked", staged: false, unstaged: true },
    { path: "src/legacy/old_rate.c", indexKind: null, worktreeKind: "delete", staged: false, unstaged: true },
  ],
};

// ---------------------------------------------------------------- scenarios

/**
 * C4: a real Git failure is a multi-sentence diagnostic, not a one-liner. Eight
 * repeated sentences are ~900 UTF-16 characters of CJK, which is what pushed the
 * commit list below the fold before `.banner` grew a height bound.
 */
const LONG_ERROR = Array.from({ length: 8 }, (_, i) =>
  `第${i + 1}段：无法把提交应用到当前分支，因为冲突文件中的冲突标记仍未解决，并且工作区里的另一个文件已被外部进程改写；请逐行检查冲突，保留需要的改动，执行暂存之后重试继续，或者选择中止放弃本次变基并保留现场，确认无误后再继续下一步。`
).join("\n");

/**
 * C4's action-bearing case: the conflict banner renders `conflictFiles` as one
 * joined sentence, so thirty realistically long paths reproduce the same
 * overflow while Continue / Skip / Abort remain part of the banner.
 */
const LONG_CONFLICT_FILES = Array.from({ length: 30 }, (_, i) =>
  `src/modules/generated/section-${i}/internal/rate-conversion-table-${i}.ts`
);

/**
 * C5 state shared by the resting and hovered scenarios. `pendingHashes` marks
 * the commits a paused replay has not applied yet; the list draws the boundary
 * row and the `*（待重放）` meta suffix from it. The stop is parked on a replayed
 * commit so every pending row keeps the plain list background at rest.
 */
const pendingState = {
  ...baseState,
  // The changes section is unrelated to C5 and would push the pending rows
  // below the fold; keep the surface compact so the screenshot shows the
  // normal and pending rows side by side.
  changes: [],
  hasStaged: false,
  hasUnstaged: false,
  stagedCount: 0,
  unstagedCount: 0,
  rebaseInProgress: true,
  conflictCount: 0,
  pausedReason: "edit",
  stoppedAt: commits[2].hash,
  totalSteps: 8,
  completedSteps: 3,
  pendingHashes: [commits[3].hash, commits[4].hash, commits[5].hash],
};

/**
 * Each scenario drives the webview through the same entry points the host uses
 * (`postMessage`) or the same events the user generates, then the caller
 * screenshots whatever is on screen. Nothing here reaches into internal state.
 */
const scenarios = {
  "list-idle": async (page) => {
    await page.render(baseState);
  },

  /**
   * C4: the error path from `renderBanner()` paints `state.error` as one text
   * node. A paused rebase is deliberately not part of this state: the defect is
   * that the plain error banner has no height bound, so the commit list gets
   * whatever vertical space is left.
   */
  "error-long": async (page) => {
    if (LONG_ERROR.length < 850 || LONG_ERROR.length > 950) {
      throw new Error(`error-long fixture drifted: ${LONG_ERROR.length} chars`);
    }
    await page.render({ ...baseState, error: LONG_ERROR });
  },

  /**
   * C5: `pendingHashes` marks the commits a paused replay has not applied yet;
   * the list draws the boundary row and the `*（待重放）` meta suffix from it.
   * The stop is parked on a replayed commit so every pending row keeps the
   * plain list background, which is the surface the opacity is measured on.
   */
  pending: async (page) => {
    await page.render(pendingState);
    await page.wait(150);
  },

  /**
   * C5's adjacent state: the hovered pending row. `.commit:hover` paints
   * `list-hoverBackground`, which is lighter than the resting row; at the
   * resting pending opacity the meta line fails 4.5:1 there. A real CDP
   * pointer move is required because a synthetic `mouseenter` does not make
   * `:hover` match.
   */
  "pending-hover": async (page) => {
    await page.render(pendingState);
    const rect = await page.rowRect(4);
    if (!rect) throw new Error("pending row 4 missing");
    await page.mouseMove(rect.x, rect.y);
    await page.wait(150);
    windowProbe(page, `(() => {
      const row = document.querySelector(".commit:hover");
      if (!row) return null;
      const style = getComputedStyle(row);
      return { rowClass: row.className, background: style.backgroundColor, outline: style.outline, outlineColor: style.outlineColor, outlineWidth: style.outlineWidth };
    })()`);
  },

  /** The plain hovered row; HC's fill is a translucent theme overlay. */
  hover: async (page) => {
    await page.render(baseState);
    await page.wait(120);
    const rect = await page.rowRect(4);
    if (!rect) throw new Error("row 4 missing");
    await page.mouseMove(rect.x, rect.y);
    await page.wait(150);
    windowProbe(page, `(() => {
      const row = document.querySelector(".commit:hover");
      if (!row) return null;
      const style = getComputedStyle(row);
      return { rowClass: row.className, background: style.backgroundColor, outline: style.outline, outlineColor: style.outlineColor, outlineWidth: style.outlineWidth, subject: ${textStyleExpression(".commit:hover .subject")}, meta: ${textStyleExpression(".commit:hover .commit-meta")} };
    })()`);
  },

  /**
   * K3: a selected row at rest. The selection surface is dimmer than the list,
   * so the meta line failed 4.5:1 there even though the subject passed.
   */
  selected: async (page) => {
    await page.render(baseState);
    await page.wait(120);
    await page.clickRow(3, { ctrl: true });
    await page.wait(180);
    windowProbe(page, `(() => {
      const row = document.querySelector(".commit.selected");
      if (!row) return null;
      const style = getComputedStyle(row);
      return { rowClass: row.className, background: style.backgroundColor, outline: style.outline, outlineColor: style.outlineColor, outlineWidth: style.outlineWidth, meta: ${textStyleExpression(".commit.selected .commit-meta")} };
    })()`);
  },

  /**
   * F5 #4: selection and keyboard focus used the same 1px `focusBorder` ring,
   * differing only by a 1px offset. The combined state must paint a visibly
   * different ring; the probe records the geometry and colour for both states.
   */
  "selected-focused": async (page) => {
    await page.render(baseState);
    await page.wait(120);
    await page.clickRow(3, { ctrl: true });
    await page.wait(150);
    // A keyboard event switches the focus-visible heuristic on before the
    // programmatic focus, so the measured row really paints its keyboard ring.
    await page.pressTab();
    const matched = await page.evaluate(`(() => {
      const row = document.querySelector(".commit.selected");
      if (!row) return null;
      row.focus();
      return row.matches(":focus-visible");
    })()`);
    if (!matched) throw new Error("the selected row never matched :focus-visible");
    await page.wait(100);
    windowProbe(page, `(() => {
      const row = document.querySelector(".commit.selected");
      const style = getComputedStyle(row);
      return { rowClass: row.className, focusVisible: row.matches(":focus-visible"), background: style.backgroundColor, outline: style.outline, outlineColor: style.outlineColor, outlineWidth: style.outlineWidth, outlineOffset: style.outlineOffset };
    })()`);
  },

  /**
   * High Contrast must keep the ordinary 1px focus ring distinguishable from
   * the 2px keyboard-pickup ring. The probe records both computed outlines in
   * each HC theme; the product CSS must not override either with a state fill.
   */
  "hc-outline": async (page) => {
    await page.render(baseState);
    await page.wait(120);
    // Tab first so the programmatic focus below matches `:focus-visible`.
    await page.pressTab();
    const focus = await page.evaluate(`(() => {
      const row = [...document.querySelectorAll(".commit")].find((candidate) => !candidate.classList.contains("locked"));
      if (!row) return null;
      row.focus();
      if (!row.matches(":focus-visible")) return null;
      const style = getComputedStyle(row);
      return { hash: row.dataset.hash, className: row.className, outline: style.outline, outlineWidth: style.outlineWidth, outlineColor: style.outlineColor, outlineOffset: style.outlineOffset, background: style.backgroundColor };
    })()`);
    if (!focus) throw new Error("the commit row never matched :focus-visible");
    await page.wait(100);
    const started = await page.evaluate(`(() => {
      const row = document.querySelector(".commit:focus-visible");
      if (!row) return false;
      row.dispatchEvent(new KeyboardEvent("keydown", { key: " ", bubbles: true, cancelable: true }));
      return true;
    })()`);
    if (!started) throw new Error("the focused row could not start a keyboard pickup");
    await page.wait(150);
    const pickup = await page.evaluate(`(() => {
      const row = document.querySelector(".commit.keyboard-pickup");
      if (!row) return null;
      const style = getComputedStyle(row);
      return { hash: row.dataset.hash, className: row.className, outline: style.outline, outlineWidth: style.outlineWidth, outlineColor: style.outlineColor, outlineOffset: style.outlineOffset, background: style.backgroundColor, focused: document.activeElement === row };
    })()`);
    windowProbe(page, JSON.stringify({ focus, pickup }));
    // Cancel the pickup so the next scenario starts from a clean list.
    await page.evaluate(`document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); true`);
  },

  /**
   * K3: the pending row is also selected. `.commit.pending { opacity: .8 }` is a
   * group opacity, so the raw colour and the effective contrast disagree; the
   * probe records both and the test gate uses the effective one.
   */
  "pending-selected": async (page) => {
    await page.render(pendingState);
    await page.wait(120);
    const rect = await page.rowRect(4);
    if (!rect) throw new Error("pending row 4 missing");
    await page.clickRow(4, { ctrl: true });
    await page.wait(180);
    windowProbe(page, `(() => {
      const row = document.querySelector(".commit.selected");
      if (!row) return null;
      const style = getComputedStyle(row);
      return { rowClass: row.className, selected: row.classList.contains("selected"), pending: row.classList.contains("pending"), background: style.backgroundColor, outline: style.outline, outlineColor: style.outlineColor, outlineWidth: style.outlineWidth, meta: ${textStyleExpression(".commit.selected .commit-meta")} };
    })()`);
  },

  /**
   * C4's second half: the banner that carries Continue / Skip / Abort can be
   * made just as tall by a long conflict-file list. `.banner` is the same box,
   * so the bound and the internal scroll have to keep those actions reachable,
   * not only keep the list visible.
   */
  "rebase-long": async (page) => {
    await page.render({
      ...baseState,
      rebaseInProgress: true,
      conflictCount: LONG_CONFLICT_FILES.length,
      conflictFiles: LONG_CONFLICT_FILES,
      totalSteps: 8,
      completedSteps: 3,
      pausedReason: "conflict",
      stoppedAt: commits[4].hash,
    });
    await page.wait(150);
  },

  tooltip: async (page) => {
    await page.render(baseState);
    await page.hoverRow(3);
    await page.wait(500);
    await page.post({ type: "detail", hash: commits[3].hash, author: "lawrence", relDate: "4 hours ago", absDate: "today", stat: "3 files changed, 42 insertions(+), 7 deletions(-)", message: subjects[3] + "\n\nExplains why the boundary is where it is, and what happens\nwhen the source rate lands exactly on a tick." });
    await page.wait(200);
  },

  /**
   * K1: the menu is wider than a narrow sidebar. The probe records the geometry
   * (menu versus viewport), the label/shortcut split, and whether the full action
   * survives truncation as an accessible name.
   */
  menu: async (page) => {
    await page.render(baseState);
    await page.contextMenuRow(3);
    await page.wait(200);
    windowProbe(page, `(() => {
      const menu = document.getElementById("menu");
      const rect = menu.getBoundingClientRect();
      return {
        viewport: window.innerWidth,
        menuWidth: Math.round(rect.width),
        menuLeft: Math.round(rect.left),
        menuRight: Math.round(rect.right),
        overflows: rect.right > window.innerWidth + 0.5 || rect.left < -0.5,
        items: [...menu.querySelectorAll("button.item")].map((item) => {
          const label = item.querySelector(".menu-label") || item.children[1];
          const kbd = item.querySelector("kbd");
          const labelStyle = label ? getComputedStyle(label) : null;
          const kbdRect = kbd ? kbd.getBoundingClientRect() : null;
          const itemRect = item.getBoundingClientRect();
          return {
            text: item.textContent.trim(),
            action: item.getAttribute("aria-label"),
            title: item.title,
            label: label ? label.textContent.trim() : null,
            labelTruncated: !!label && label.scrollWidth > label.clientWidth + 1,
            labelEllipsis: labelStyle ? labelStyle.textOverflow : null,
            labelOverflow: labelStyle ? labelStyle.overflow : null,
            kbdRightAligned: !!kbdRect && !!itemRect.width && kbdRect.right >= itemRect.right - 12,
            kbdWidth: kbdRect ? Math.round(kbdRect.width) : null,
          };
        }),
      };
    })()`);
  },

  /**
   * K1: a short sidebar. The menu has to cap itself to the viewport and scroll
   * internally; `End` must leave the last item on screen, not merely focused
   * somewhere below the fold.
   */
  "menu-short": async (page) => {
    await page.render(baseState);
    await page.wait(120);
    // Keyboard-open (Shift+F10) exercises the rebuilt-row position path too.
    await page.evaluate(`(() => {
      const row = document.querySelectorAll(".commit")[3];
      row.focus();
      row.dispatchEvent(new KeyboardEvent("keydown", { key: "F10", shiftKey: true, bubbles: true, cancelable: true }));
    })()`);
    await page.wait(150);
    await page.evaluate(`document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key: "End", bubbles: true, cancelable: true })); true`);
    await page.wait(150);
    windowProbe(page, `(() => {
      const menu = document.getElementById("menu");
      const item = document.activeElement;
      const menuRect = menu.getBoundingClientRect();
      const itemRect = item.getBoundingClientRect();
      const style = getComputedStyle(menu);
      return {
        innerHeight: window.innerHeight,
        menu: { top: Math.round(menuRect.top), bottom: Math.round(menuRect.bottom), height: Math.round(menuRect.height) },
        maxHeight: style.maxHeight,
        overflowY: style.overflowY,
        scrollTop: menu.scrollTop,
        scrollHeight: menu.scrollHeight,
        clientHeight: menu.clientHeight,
        lastItem: item && item.textContent ? item.textContent.trim() : null,
        item: { top: Math.round(itemRect.top), bottom: Math.round(itemRect.bottom) },
        itemInView: itemRect.top >= 0 && itemRect.bottom <= window.innerHeight + 0.5,
      };
    })()`);
  },

  /**
   * K5: a keyboard menu and a pointer menu. Both call `renderList()` before
   * opening, so both have to anchor to (and restore focus to) the surviving row,
   * not the detached node the event started on.
   */
  "menu-keyboard-focus": async (page) => {
    await page.render(baseState);
    await page.wait(120);
    await page.evaluate(`(() => {
      window.__probe = { keyboard: {}, pointer: {} };
      const row = document.querySelectorAll(".commit")[3];
      const r = row.getBoundingClientRect();
      window.__probe.rowHash = row.dataset.hash;
      window.__probe.rowRect = { left: Math.round(r.left), top: Math.round(r.top), bottom: Math.round(r.bottom) };
      row.focus();
      row.dispatchEvent(new KeyboardEvent("keydown", { key: "F10", shiftKey: true, bubbles: true, cancelable: true }));
    })()`);
    await page.wait(150);
    await page.evaluate(`(() => {
      const menu = document.getElementById("menu");
      const r = menu.getBoundingClientRect();
      window.__probe.keyboard.menu = { left: Math.round(r.left), top: Math.round(r.top), bottom: Math.round(r.bottom) };
    })()`);
    await pressKey(page, "Escape", "Escape", 27);
    await page.wait(150);
    await page.evaluate(`(() => {
      const a = document.activeElement;
      window.__probe.keyboard.afterEscape = {
        tag: a && a.tagName,
        hash: a && a.dataset ? (a.dataset.hash || null) : null,
        cls: a && a.className ? a.className.toString() : null,
      };
    })()`);
    // Pointer path: the contextmenu event fires on the row that `selectContextTarget`
    // then rebuilds, so the pointer menu has the same detached-origin hazard.
    await page.contextMenuRow(3);
    await page.wait(150);
    await page.evaluate(`(() => {
      const menu = document.getElementById("menu");
      const r = menu.getBoundingClientRect();
      window.__probe.pointer.menu = { left: Math.round(r.left), top: Math.round(r.top), bottom: Math.round(r.bottom) };
    })()`);
    await pressKey(page, "Escape", "Escape", 27);
    await page.wait(150);
    await page.evaluate(`(() => {
      const a = document.activeElement;
      window.__probe.pointer.afterEscape = {
        tag: a && a.tagName,
        hash: a && a.dataset ? (a.dataset.hash || null) : null,
        cls: a && a.className ? a.className.toString() : null,
      };
    })()`);
  },

  "menu-batch": async (page) => {
    await page.render(baseState);
    // The real pointer keeps its last position across `Page.reload`, so a
    // scenario that ran earlier can leave it hovering a row and change what
    // this audit sees. Park it on the branch-context strip, which has no hover
    // handler, so the batch menu is always rendered from the same state.
    await page.mouseMove(1, 1);
    await page.clickRow(3, { ctrl: true });
    await page.clickRow(4, { ctrl: true });
    await page.contextMenuRow(4);
    await page.wait(200);
  },

  /**
   * The three scenarios below need the browser's own pointer handling: a
   * synthetic `mouseenter`/`contextmenu` does not make `:hover` or
   * `:focus-visible` match, so they would audit the idle colours and report a
   * passing contrast for a state the user never sees. CDP `Input.*` injects
   * trusted input, exactly like a real pointer.
   */
  "menu-hover": async (page) => {
    await page.render(baseState);
    await page.rightClickRow(3);
    await page.wait(200);
    // The shortcut-bearing item is the one whose `kbd` sits beside a grey icon;
    // it is the row that V1/C1 are about.
    await page.mouseMoveToMenuItem("shortcut");
    await page.wait(120);
  },

  "menu-hover-danger": async (page) => {
    await page.render(baseState);
    await page.rightClickRow(3);
    await page.wait(200);
    await page.mouseMoveToMenuItem("danger");
    await page.wait(120);
  },

  /** F5 #5: a disabled item can hold focus and must keep an opaque surface. */
  "menu-disabled-focus": async (page) => {
    await page.render(baseState);
    // Open from the keyboard: the focus-visible heuristic is keyboard-driven,
    // and the item under test is reached by arrows in real use.
    await page.evaluate(`(() => {
      const row = document.querySelectorAll(".commit")[3];
      row.focus();
      row.dispatchEvent(new KeyboardEvent("keydown", { key: "F10", shiftKey: true, bubbles: true, cancelable: true }));
    })()`);
    await page.wait(180);
    const idle = await page.evaluate(`(() => {
      const item = document.querySelector('.menu .item[aria-disabled="true"]');
      if (!item) return null;
      const style = getComputedStyle(item);
      return { color: style.color, background: style.backgroundColor, opacity: style.opacity };
    })()`);
    const focused = await page.evaluate(`(() => {
      const item = document.querySelector('.menu .item[aria-disabled="true"]');
      if (!item) return null;
      item.focus();
      return item.matches(":focus-visible");
    })()`);
    if (!focused) throw new Error("a disabled menu item never took focus");
    await page.wait(120);
    windowProbe(page, `(() => {
      const item = document.querySelector('.menu .item[aria-disabled="true"]');
      const style = getComputedStyle(item);
      return {
        label: item.getAttribute("aria-label"),
        ariaDisabled: item.getAttribute("aria-disabled"),
        description: item.getAttribute("aria-description"),
        focusVisible: item.matches(":focus-visible"),
        color: style.color,
        background: style.backgroundColor,
        opacity: style.opacity,
        idle: ${JSON.stringify(idle)},
      };
    })()`);
  },

  /** F5 #2: the danger button's hover state must stay readable. */
  "danger-hover": async (page) => {
    await page.render({
      ...baseState,
      rebaseInProgress: true,
      conflictCount: LONG_CONFLICT_FILES.length,
      conflictFiles: LONG_CONFLICT_FILES,
      totalSteps: 8,
      completedSteps: 3,
      pausedReason: "conflict",
      stoppedAt: commits[4].hash,
    });
    await page.wait(150);
    const rect = await page.evaluate(`(() => {
      const button = [...document.querySelectorAll("#banner .btn")].find((el) => el.textContent.trim() === "Skip（丢弃 patch）");
      if (!button) return null;
      const r = button.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    })()`);
    if (!rect) throw new Error("danger button missing");
    await page.mouseMove(rect.x, rect.y);
    await page.wait(150);
    windowProbe(page, `(() => {
      const button = [...document.querySelectorAll("#banner .btn")].find((el) => el.textContent.trim() === "Skip（丢弃 patch）");
      const style = getComputedStyle(button);
      return { hovered: button.matches(":hover"), color: style.color, background: style.backgroundColor, boxShadow: style.boxShadow };
    })()`);
  },

  /** F5 #6: the inline toast is 12px body copy, not an icon glyph. */
  "inline-toast": async (page) => {
    await page.render(baseState);
    await page.wait(120);
    await page.post({ type: "inlineToast", message: "已复制 commit hash", duration: 5000 });
    await page.wait(120);
    windowProbe(page, `(() => {
      const toast = document.getElementById("inline-toast");
      const style = getComputedStyle(toast);
      return { text: toast.textContent, color: style.color, background: style.backgroundColor, visible: !toast.classList.contains("hidden") };
    })()`);
  },

  /** F5 #9: the collapsed run summary must fit a narrow sidebar in Chinese. */
  "locked-summary": async (page) => {
    await page.render({ ...baseState, collapseLockedRuns: true });
    await page.wait(150);
    windowProbe(page, `(() => {
      const summary = document.querySelector("details.locked-run > summary");
      if (!summary) return null;
      const style = getComputedStyle(summary);
      return {
        text: summary.textContent,
        aria: summary.getAttribute("aria-label"),
        clientWidth: summary.clientWidth,
        scrollWidth: summary.scrollWidth,
        overflows: summary.scrollWidth > summary.clientWidth + 1,
        whiteSpace: style.whiteSpace,
      };
    })()`);
  },

  "menu-real": async (page) => {
    await page.render(baseState);
    // A real right click opens the menu and moves focus to its first item.
    // Nothing else is moved: whatever paint is on screen must come from the
    // pointer, not from the programmatic focus.
    await page.rightClickRow(3);
    await page.wait(200);
  },

  drag: async (page) => {
    await page.render(baseState);
    await page.dragGrip(6, 3);
    await page.wait(120);
  },

  "rebase-conflict": async (page) => {
    await page.render({
      ...baseState,
      rebaseInProgress: true,
      conflictCount: 2,
      conflictFiles: ["src/cif/rate.ts", "src/sensor/table.ts"],
      totalSteps: 8,
      completedSteps: 3,
      pausedReason: "conflict",
      stoppedAt: commits[4].hash,
    });
  },

  "rebase-edit": async (page) => {
    await page.render({
      ...baseState,
      rebaseInProgress: true,
      conflictCount: 0,
      pausedReason: "edit",
      stoppedAt: commits[3].hash,
      totalSteps: 8,
      completedSteps: 3,
    });
    await page.wait(120);
    // K3: the stopped row paints `list-activeSelectionBackground`, where the
    // shared description colour also missed AA.
    windowProbe(page, `(() => {
      const row = document.querySelector(".commit.stopped");
      return row ? { rowClass: row.className, meta: ${textStyleExpression(".commit.stopped .commit-meta")} } : null;
    })()`);
  },

  empty: async (page) => {
    await page.render({ ...baseState, commits: [], canonicalOrder: [], hasStaged: false, hasUnstaged: false, changes: [] });
  },

  filter: async (page) => {
    await page.render(baseState);
    await page.typeSearch("cif");
    await page.wait(150);
    // The page renders its own × inside the field, after the input. A real Tab
    // from the focused search box proves it is still in the tab order now that
    // the native `::-webkit-search-cancel-button` is hidden. Shift+Tab returns
    // to the input so the screenshot still shows the typing state; the probe
    // reads the recorded result.
    await page.tabTo(".list-controls .btn");
    await page.evaluate(`document.body.dataset.harnessClearTabbable = "true"`);
    await page.tabTo(".commit-search", { after: "[...document.querySelectorAll('.list-controls .btn')][0]", shift: true });
    // Tabbing into a text field selects its contents; collapse the selection to
    // the end so the screenshot shows the same typing state as the other runs.
    await page.evaluate(`(() => { const input = document.querySelector(".commit-search"); input.setSelectionRange(input.value.length, input.value.length); return true; })()`);
    await page.wait(120);
  },

  /**
   * The change list lives inside a collapsed `<details>`; until it is open the
   * M/A/D/R markers are not rendered at all, so a contrast audit of the change
   * list has to open it the way a pointer click does. The rename row is added
   * here rather than to `baseState` so the other scenarios keep their node set.
   */
  "more-options": async (page) => {
    await page.render({
      ...baseState,
      changes: [
        ...baseState.changes,
        { path: "src/cif/rate-table.ts", indexKind: "rename", worktreeKind: "rename", staged: true, unstaged: false },
      ],
    });
    await page.wait(150);
    const open = await page.evaluate(`(() => {
      const more = document.querySelector("#changes details.changes-more");
      if (!more) return null;
      more.open = true;
      more.dispatchEvent(new Event("toggle"));
      return more.open;
    })()`);
    if (open !== true) throw new Error("changes-more did not open");
    await page.wait(150);
  },

  /**
   * C3: primary and secondary buttons under real keyboard focus. `element.focus()`
   * alone can leave `:focus-visible` false (the browser remembers that the last
   * interaction was a pointer), so the focus is moved with CDP `Tab` presses and
   * the scenario fails if the target never becomes the active element.
   */
  "focus-btn": async (page) => {
    await page.render({
      ...baseState,
      rebaseInProgress: true,
      conflictCount: 0,
      pausedReason: "edit",
      stoppedAt: commits[3].hash,
      totalSteps: 8,
      completedSteps: 3,
    });
    await page.wait(200);
    await page.tabTo(".banner .edit-actions .btn.primary");
    await page.wait(120);
  },

  /**
   * N3: the stopped row owns an `editorInfo` outline for its state. That rule
   * comes after the shared `:focus-visible` one, so the keyboard ring inherited
   * the state colour instead of the focus colour. A real Tab marks it
   * `:focus-visible`; the interaction probe then reads the painted outline.
   */
  "focus-stopped": async (page) => {
    await page.render({
      ...baseState,
      rebaseInProgress: true,
      conflictCount: 0,
      pausedReason: "edit",
      stoppedAt: commits[3].hash,
      totalSteps: 8,
      completedSteps: 3,
    });
    await page.wait(180);
    // The stopped row is not the roving tab stop, so Tab would skip it. A real
    // Tab establishes keyboard modality (making the following programmatic focus
    // match `:focus-visible`), then the row is focused directly.
    await page.pressTab();
    await page.evaluate(`document.querySelector(".commit.stopped").focus(); true`);
    await page.wait(120);
    const focused = await page.evaluate(`document.activeElement?.matches(".commit.stopped:focus-visible") === true`);
    if (!focused) throw new Error("the stopped row never matched :focus-visible");
  },

  /** The secondary control lives in the tooltip, which is the tightest container. */
  "focus-btn-secondary": async (page) => {
    await page.render(baseState);
    await page.hoverRow(3);
    await page.wait(500);
    await page.post({ type: "detail", hash: commits[3].hash, author: "lawrence", relDate: "4 hours ago", absDate: "today", stat: "3 files changed, 42 insertions(+), 7 deletions(-)", message: subjects[3] + "\n\nExplains why the boundary is where it is, and what happens\nwhen the source rate lands exactly on a tick." });
    await page.wait(200);
    // Start one focusable before the tooltip so a single real Tab lands on it.
    await page.tabTo(".tooltip .tip-actions .btn", { after: "[...document.querySelectorAll('.commit')].at(-1)" });
    await page.wait(120);
  },

  /**
   * P3: the M/A/D/U lane. Reports the box the stylesheet allocates, the ink box
   * of the glyph itself (Range), the computed font, and the spacing to the file
   * name. Also renders the same letters in the UI font and in several editor
   * fonts so "narrow" can be attributed to the box or to the typeface.
   */
  "p3-state-lane": async (page) => {
    await page.render(baseState);
    await page.wait(140);
    const opened = await page.evaluate(`(() => {
      const more = document.querySelector("#changes details.changes-more");
      if (!more) return false;
      more.open = true;
      more.dispatchEvent(new Event("toggle"));
      return more.open;
    })()`);
    if (!opened) throw new Error("changes-more did not open");
    await page.wait(140);
    const metrics = await page.evaluate(`(() => {
      const rows = [...document.querySelectorAll(".change-file")];
      const inkWidth = (el) => {
        const range = document.createRange();
        range.selectNodeContents(el);
        const rects = [...range.getClientRects()];
        return rects.length ? { left: rects[0].left, right: rects[rects.length - 1].right, width: rects[rects.length - 1].right - rects[0].left, height: rects[0].height } : null;
      };
      const measure = (text, font) => {
        const canvas = document.createElement("canvas");
        const ctx = canvas.getContext("2d");
        ctx.font = font;
        return { width: ctx.measureText(text).width, font };
      };
      return rows.map((row) => {
        const state = row.querySelector(".file-state");
        const name = row.querySelector(".file-name");
        const open = row.querySelector(".file-open");
        const s = getComputedStyle(state);
        const rowStyle = getComputedStyle(row);
        const sr = state.getBoundingClientRect();
        const nr = name.getBoundingClientRect();
        const rr = row.getBoundingClientRect();
        return {
          path: row.dataset.path,
          group: row.dataset.group,
          mark: state.textContent,
          className: state.className,
          title: state.title,
          ariaLabel: state.getAttribute("aria-label"),
          box: { width: sr.width, height: sr.height, left: sr.left, right: sr.right, top: sr.top },
          ink: inkWidth(state),
          computed: {
            width: s.width, flexBasis: s.flexBasis, flex: s.flex, font: s.font, fontFamily: s.fontFamily, fontSize: s.fontSize, fontWeight: s.fontWeight,
            letterSpacing: s.letterSpacing, lineHeight: s.lineHeight, textAlign: s.textAlign, padding: s.padding, overflow: s.overflow, color: s.color,
          },
          clientWidth: state.clientWidth, scrollWidth: state.scrollWidth, clientHeight: state.clientHeight, scrollHeight: state.scrollHeight,
          gapToName: nr.left - sr.right,
          rowGap: rowStyle.gap,
          rowPadding: rowStyle.padding,
          rowHeight: rr.height,
          openHeight: open.getBoundingClientRect().height,
          uiFontMeasure: measure(state.textContent, '700 11px "Segoe UI", sans-serif'),
          editorFontMeasure: measure(state.textContent, s.font),
          uiFontAt13: measure(state.textContent, '600 11.7px "Segoe UI", sans-serif'),
          fonts: ["Consolas", "Cascadia Code", "Fira Code", "JetBrains Mono", "Courier New", "monospace"].map((family) => measure(state.textContent, '700 11px "' + family + '", monospace')),
        };
      });
    })()`);
    // The same letters in a UI-font lane and in the former editor-font lane,
    // so the screenshots can be compared side by side. The probe records which
    // box is narrower: the 13px lane or the glyph inside it.
    const reference = await page.evaluate(`(() => {
      const host = document.createElement("div");
      host.id = "reference-lane";
      host.style.cssText = "position:fixed; left:8px; bottom:8px; z-index:9999; background:var(--vscode-editor-background); border:1px solid var(--vscode-panel-border); padding:6px 8px; font:13px var(--vscode-font-family); color:var(--vscode-foreground);";
      host.innerHTML = '<div style="font-size:10px;color:var(--vscode-descriptionForeground)">native SCM badge: 90% UI font, 600 weight, 5px left margin, no fixed width</div>' +
        '<div><span style="display:inline-block;min-width:16px;margin-left:5px;font-size:11.7px;font-weight:600;text-align:center;color:var(--vscode-gitDecoration-modifiedResourceForeground)">M</span><span style="font-weight:600">file.ts</span></div>' +
        '<div style="margin-top:4px;font-size:10px;color:var(--vscode-descriptionForeground)">former: 13px lane, 11px 700 editor font</div>' +
        '<div><span style="display:inline-block;width:13px;text-align:center;font:700 11px var(--vscode-editor-font-family, monospace);color:var(--vscode-gitDecoration-modifiedResourceForeground)">M</span><span style="margin-left:6px">file.ts</span></div>';
      document.body.appendChild(host);
      return { text: host.textContent, rect: host.getBoundingClientRect().toJSON() };
    })()`);
    await page.evaluate(`window.__probe = ${JSON.stringify({ metrics, reference })}; true`);
  },

  /**
   * P1: the filter's clear affordance. Reports its visible label, accessible
   * name, tooltip, box, computed styling and the real Tab stop from the focused
   * search input. The `filter` scenario already proves the stop is reachable;
   * this scenario records what it is.
   */
  "p1-clear": async (page) => {
    await page.render(baseState);
    await page.wait(150);
    await page.typeSearch("cif");
    await page.wait(150);
    const before = await page.evaluate(`(() => {
      const controls = document.querySelector(".list-controls");
      const search = controls.querySelector(".commit-search");
      const clear = controls.querySelector(".btn");
      const r = clear ? clear.getBoundingClientRect() : null;
      const s = clear ? getComputedStyle(clear) : null;
      return {
        searchValue: search.value,
        searchType: search.type,
        clear: clear ? {
          text: clear.textContent, title: clear.title, ariaLabel: clear.getAttribute("aria-label"), action: clear.dataset.action,
          className: clear.className, tabIndex: clear.tabIndex, rect: { left: r.left, top: r.top, width: r.width, height: r.height },
          padding: s.padding, font: s.font, background: s.backgroundColor, color: s.color,
        } : null,
        controlsChildren: [...controls.children].map((el) => el.tagName + "." + (el.className || "").toString().trim().replace(/\\s+/g, ".")),
        nativeCancelHidden: [...document.styleSheets].flatMap((sheet) => {
          let rules = [];
          try { rules = [...sheet.cssRules]; } catch { return []; }
          return rules.filter((rule) => rule.selectorText && rule.selectorText.includes("::-webkit-search-cancel-button")).map((rule) => rule.selectorText);
        }),
      };
    })()`);
    await page.tabTo(".list-controls .btn");
    const tabStop = await page.evaluate(`(() => {
      const el = document.activeElement;
      return el ? { tag: el.tagName, text: el.textContent, ariaLabel: el.getAttribute("aria-label"), action: el.dataset.action ?? null } : null;
    })()`);
    await page.tabTo(".commit-search", { after: "[...document.querySelectorAll('.list-controls .btn')][0]", shift: true });
    await page.evaluate(`window.__probe = ${JSON.stringify({ before, tabStop })}; true`);
  },

  /**
   * E4: the clear control has to sit inside the search field's right edge, like
   * VS Code's own search box, instead of being a sibling flex item between the
   * input and the count. The probe records the two rects and every containment
   * edge, the padding the stylesheet reserves for the glyph, the real Tab walk
   * (input → × → input) and what a pointer click leaves behind (filter cleared,
   * count back to N / N, × gone, focus returned to the input). The query is
   * deliberately longer than the field so the visible tail lands on the content
   * edge; if padding-right were too small, that tail would paint under the ×.
   * Run the harness at --width 300 and 340 to prove the icon stays flush at
   * both sidebar widths (the probe reports window.innerWidth).
   */
  "e4-in-field-clear": async (page) => {
    const longQuery = "feat(cif) ".repeat(14).trim();
    const caretToEnd = `(() => {
      const input = document.querySelector(".commit-search");
      if (!input) return false;
      input.focus();
      input.setSelectionRange(input.value.length, input.value.length);
      return true;
    })()`;
    await page.render(baseState);
    await page.wait(150);
    await page.typeSearch(longQuery);
    await page.wait(150);
    await page.evaluate(caretToEnd);
    await page.wait(80);

    const before = await page.evaluate(`(() => {
      const controls = document.querySelector(".list-controls");
      const input = controls.querySelector(".commit-search");
      const field = input.closest(".search-field");
      const clear = controls.querySelector('button[data-action="clear-filter"]');
      const ir = input.getBoundingClientRect();
      const cr = clear ? clear.getBoundingClientRect() : null;
      const fr = field ? field.getBoundingClientRect() : null;
      const s = getComputedStyle(input);
      const canvas = document.createElement("canvas");
      const ctx = canvas.getContext("2d");
      ctx.font = s.font;
      const textWidth = ctx.measureText(input.value).width;
      const borderRight = parseFloat(s.borderRightWidth) || 0;
      const paddingRight = parseFloat(s.paddingRight) || 0;
      const contentRight = ir.right - borderRight - paddingRight;
      return {
        width: window.innerWidth,
        structure: {
          controlsChildren: [...controls.children].map((el) => el.tagName + "." + (el.className || "").toString().trim().replace(/\\s+/g, ".")),
          fieldExists: !!field,
          fieldChildren: field ? [...field.children].map((el) => el.tagName + "." + (el.className || "").toString().trim().replace(/\\s+/g, ".")) : null,
          inputParent: input.parentElement.tagName + "." + (input.parentElement.className || "").toString().trim().replace(/\\s+/g, "."),
        },
        input: {
          rect: { left: ir.left, right: ir.right, top: ir.top, bottom: ir.bottom, width: ir.width, height: ir.height },
          type: input.type,
          valueLength: input.value.length,
          paddingRight,
          borderRight,
          boxSizing: s.boxSizing,
          computedWidth: s.width,
          clientWidth: input.clientWidth,
          scrollWidth: input.scrollWidth,
          textWidth,
          contentRight,
        },
        field: fr ? { left: fr.left, right: fr.right, top: fr.top, bottom: fr.bottom, width: fr.width, height: fr.height } : null,
        clear: clear ? {
          rect: { left: cr.left, right: cr.right, top: cr.top, bottom: cr.bottom, width: cr.width, height: cr.height },
          text: clear.textContent,
          ariaLabel: clear.getAttribute("aria-label"),
          title: clear.title,
          action: clear.dataset.action,
          rightInset: ir.right - cr.right,
          verticalCenterDelta: ((cr.top + cr.bottom) / 2) - ((ir.top + ir.bottom) / 2),
        } : null,
        containment: clear ? {
          left: cr.left >= ir.left,
          right: cr.right <= ir.right,
          top: cr.top >= ir.top,
          bottom: cr.bottom <= ir.bottom,
          fullyInside: cr.left >= ir.left && cr.right <= ir.right && cr.top >= ir.top && cr.bottom <= ir.bottom,
          rightGapToInput: ir.right - cr.right,
          textClearance: cr.left - contentRight,
        } : null,
        count: controls.querySelector(".selection-count")?.textContent ?? null,
        nativeCancel: [...document.styleSheets].flatMap((sheet) => {
          let rules = [];
          try { rules = [...sheet.cssRules]; } catch { return []; }
          return rules
            .filter((rule) => rule.selectorText && rule.selectorText.includes("::-webkit-search-cancel-button"))
            .map((rule) => ({ selector: rule.selectorText, display: rule.style.getPropertyValue("display"), appearance: rule.style.getPropertyValue("-webkit-appearance") }));
        }),
      };
    })()`);

    const snapshot = `(() => {
      const el = document.activeElement;
      return el ? { tag: el.tagName, className: (el.className || "").toString(), value: el.value ?? null, action: el.dataset?.action ?? null } : null;
    })()`;
    await page.tabTo(".list-controls .btn");
    const tabForward = await page.evaluate(snapshot);
    await page.tabTo(".commit-search", { after: "[...document.querySelectorAll('.list-controls .btn')][0]", shift: true });
    const tabBack = await page.evaluate(snapshot);

    const target = await page.evaluate(`(() => {
      const clear = document.querySelector('.list-controls button[data-action="clear-filter"]');
      if (!clear) return null;
      const r = clear.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    })()`);
    if (!target) throw new Error("the filtered list has no clear control to click");
    await page.mouseClick(target.x, target.y);
    await page.wait(160);
    const after = await page.evaluate(`(() => {
      const controls = document.querySelector(".list-controls");
      const input = controls.querySelector(".commit-search");
      return {
        value: input.value,
        count: controls.querySelector(".selection-count")?.textContent ?? null,
        clearGone: controls.querySelector('button[data-action="clear-filter"]') === null,
        activeClass: (document.activeElement?.className || "").toString(),
        activeIsInput: document.activeElement === input,
        inputRect: input.getBoundingClientRect().toJSON(),
      };
    })()`);

    // Leave the scenario in the state the screenshot is meant to show: a
    // filtered list with a long query whose caret sits at the end.
    await page.typeSearch(longQuery);
    await page.wait(140);
    await page.evaluate(caretToEnd);
    await page.wait(100);
    await page.evaluate(`window.__probe = ${JSON.stringify({ longQuery, before, tabForward, tabBack, after })}; true`);
  },
};

// ---------------------------------------------------- P2 lost-click probes

/**
 * P2: the + / ↶ action can be pressed before its row is hovered, and a status
 * refresh can land between pointerdown and pointerup. Both used to swallow the
 * click: the first because `.file-actions` had `pointer-events: none` until
 * `:hover`, the second because `renderChanges()` replaced the pressed button
 * node (`innerHTML = ""`) before the browser could synthesize a click. These
 * scenarios drive real CDP pointer input and record the hit target, the DOM
 * node identity and the messages the webview posts.
 */
const P2_CHANGE_PATH = "docs/rate.md";
const P2_CHANGE_GROUP = "unstaged";

function p2ActionRectExpr(pathValue, group, glyph) {
  return `(() => {
    const row = [...document.querySelectorAll(".change-file")].find((r) => r.dataset.path === ${JSON.stringify(pathValue)} && r.dataset.group === ${JSON.stringify(group)});
    if (!row) return null;
    const buttons = [...row.querySelectorAll(".file-action")];
    const button = ${glyph ? `buttons.find((b) => b.textContent.trim() === ${JSON.stringify(glyph)})` : `buttons[0]`};
    if (!button) return null;
    const r = button.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2, left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height, text: button.textContent.trim(), action: button.dataset.action, title: button.title, ariaLabel: button.getAttribute("aria-label") };
  })()`;
}

function p2GroupRectExpr(groupLabel) {
  return `(() => {
    const header = [...document.querySelectorAll("#changes .file-group-header")].find((h) => h.querySelector(".file-group-label")?.textContent.startsWith(${JSON.stringify(groupLabel)}));
    if (!header) return null;
    const buttons = [...header.querySelectorAll(".file-action")];
    const button = buttons.find((b) => b.textContent.trim() === "+") || buttons[0];
    if (!button) return null;
    const r = button.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2, left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height, text: button.textContent.trim(), action: button.dataset.action, title: button.title, ariaLabel: button.getAttribute("aria-label") };
  })()`;
}

function p2HitExpr(x, y) {
  return `(() => {
    const el = document.elementFromPoint(${x}, ${y});
    const row = el && el.closest ? el.closest(".change-file") : null;
    const actions = row ? row.querySelector(".file-actions") : null;
    const style = actions ? getComputedStyle(actions) : null;
    const buttons = row ? [...row.querySelectorAll(".file-action")] : [];
    return {
      hitTag: el ? el.tagName : null,
      hitClass: el ? (el.className || "").toString() : null,
      hitText: el && el.textContent ? el.textContent.trim().slice(0, 16) : null,
      hitAction: el && el.dataset ? el.dataset.action || null : null,
      rowHover: !!row && row.matches(":hover"),
      plusHover: buttons.some((b) => b.matches(":hover")),
      actionsOpacity: style ? style.opacity : null,
      actionsPointerEvents: style ? style.pointerEvents : null,
    };
  })()`;
}

/** Render `state`, open the "more" disclosure so every change row exists, and reset the recorded posts. */
async function p2Reset(page, state = baseState) {
  await page.render(state);
  await page.wait(140);
  const opened = await page.evaluate(`(() => {
    const more = document.querySelector("#changes details.changes-more");
    if (!more) return false;
    more.open = true;
    more.dispatchEvent(new Event("toggle"));
    return more.open;
  })()`);
  if (!opened) throw new Error("changes-more did not open");
  await page.wait(140);
  await page.evaluate(`window.__hostMessages = []; true`);
}

async function p2Messages(page) {
  return page.evaluate(`window.__hostMessages.map((m) => ({ type: m.type, path: m.path ?? null, source: m.source ?? null }))`);
}

function p2Summarize(messages) {
  return {
    stageFile: messages.filter((m) => m.type === "stageFile").length,
    restoreFile: messages.filter((m) => m.type === "restoreFile").length,
    stageAllFiles: messages.filter((m) => m.type === "stageAllFiles").length,
    openWorktreeDiff: messages.filter((m) => m.type === "openWorktreeDiff").length,
    reorder: messages.filter((m) => m.type === "reorder").length,
    all: messages.map((m) => m.type),
  };
}

/** A state whose `changesRenderKey()` differs: the staged counter moved. */
function p2ChangedState() {
  return { ...baseState, stagedCount: baseState.stagedCount + 1 };
}

const p2InstallEvents = (page) => page.evaluate(`(() => {
  window.__p2events = [];
  window.__p2record = (e) => {
    const t = e.target;
    window.__p2events.push({
      type: e.type,
      tag: t ? t.tagName : null,
      cls: t ? (t.className || "").toString() : null,
      action: t && t.dataset ? t.dataset.action || null : null,
      text: t && t.textContent ? t.textContent.trim().slice(0, 10) : null,
    });
  };
  for (const type of ["pointerdown", "mousedown", "pointerup", "mouseup", "click"]) document.addEventListener(type, window.__p2record, true);
  return true;
})()`);

Object.assign(scenarios, {
  /**
   * P2: a cold click on the hidden +. The pointer is parked away first, so the
   * row is not hovered and `.file-actions` is still at `opacity: 0`. The click
   * must reach the button anyway. The same run proves two side effects: a click
   * on the rest of the row still opens the diff, and the action strip's gradient
   * padding / inter-button gap are not dead zones.
   */
  "p2-cold-click": async (page) => {
    await page.mouseMove(1, 1);
    await page.wait(120);
    await p2Reset(page);
    const rect = await page.evaluate(p2ActionRectExpr(P2_CHANGE_PATH, P2_CHANGE_GROUP, "+"));
    if (!rect) throw new Error("+ action not found");
    await page.mouseMove(1, 1);
    await page.wait(120);
    const before = await page.evaluate(p2HitExpr(rect.x, rect.y));
    await p2InstallEvents(page);
    await page.mouseClick(rect.x, rect.y);
    await page.wait(180);
    const events = await page.evaluate(`window.__p2events`);
    const coldMessages = p2Summarize(await p2Messages(page));

    // The row itself must stay clickable. Aim left of the action strip, on the
    // file name, and expect the row's open-diff message.
    await page.evaluate(`window.__hostMessages = []; true`);
    const other = await page.evaluate(`(() => {
      const row = [...document.querySelectorAll(".change-file")].find((r) => r.dataset.path === ${JSON.stringify(P2_CHANGE_PATH)} && r.dataset.group === ${JSON.stringify(P2_CHANGE_GROUP)});
      const open = row.querySelector(".file-open").getBoundingClientRect();
      return { x: open.left + Math.min(40, open.width / 2), y: open.top + open.height / 2 };
    })()`);
    const otherHit = await page.evaluate(p2HitExpr(other.x, other.y));
    await page.mouseClick(other.x, other.y);
    await page.wait(160);
    const otherMessages = p2Summarize(await p2Messages(page));

    // The gradient starts at the strip's left edge and the buttons are 2px
    // apart. Both used to hit `.file-actions` itself (a dead zone); they must
    // pass through to the row now.
    const strip = await page.evaluate(`(() => {
      const row = [...document.querySelectorAll(".change-file")].find((r) => r.dataset.path === ${JSON.stringify(P2_CHANGE_PATH)} && r.dataset.group === ${JSON.stringify(P2_CHANGE_GROUP)});
      const actions = row.querySelector(".file-actions").getBoundingClientRect();
      const plus = [...row.querySelectorAll(".file-action")].find((b) => b.textContent.trim() === "+").getBoundingClientRect();
      return {
        padding: { x: actions.left + 3, y: plus.top + plus.height / 2 },
        gap: { x: plus.right + 1, y: plus.top + plus.height / 2 },
      };
    })()`);
    const paddingHit = await page.evaluate(p2HitExpr(strip.padding.x, strip.padding.y));
    const gapHit = await page.evaluate(p2HitExpr(strip.gap.x, strip.gap.y));
    await page.evaluate(`window.__hostMessages = []; true`);
    await page.mouseClick(strip.padding.x, strip.padding.y);
    await page.wait(160);
    const paddingMessages = p2Summarize(await p2Messages(page));

    await page.evaluate(`window.__probe = ${JSON.stringify({
      rect, before, events, coldMessages,
      otherArea: { point: other, hit: otherHit, messages: otherMessages },
      strip: { paddingHit, gapHit, paddingMessages },
    })}; true`);
  },

  /**
   * P2: press, rebuild, release. A state whose changes key moved is posted
   * between pointerdown and pointerup at several human-scale delays. The list
   * must not be replaced while the pointer is down; the click lands, and the
   * held state is applied afterwards. A 1.2s press proves the timeout fallback,
   * and a drag session proves the existing deferred-refresh path still owns a
   * drag's refresh.
   */
  "p2-press-rebuild": async (page) => {
    const results = [];
    for (const delay of [0, 10, 30, 60, 100, 150, 220]) {
      await page.mouseMove(1, 1);
      await page.wait(60);
      await p2Reset(page);
      const rect = await page.evaluate(p2ActionRectExpr(P2_CHANGE_PATH, P2_CHANGE_GROUP, "+"));
      if (!rect) throw new Error("+ action not found");
      await page.mouseMove(rect.x, rect.y);
      await page.wait(100);
      const before = await page.evaluate(p2HitExpr(rect.x, rect.y));
      await page.evaluate(`(() => {
        const row = [...document.querySelectorAll(".change-file")].find((r) => r.dataset.path === ${JSON.stringify(P2_CHANGE_PATH)} && r.dataset.group === ${JSON.stringify(P2_CHANGE_GROUP)});
        window.__p2row = row;
        window.__p2button = [...row.querySelectorAll(".file-action")].find((b) => b.textContent.trim() === "+");
        return true;
      })()`);
      await page.send("Input.dispatchMouseEvent", { type: "mousePressed", x: rect.x, y: rect.y, button: "left", buttons: 1, clickCount: 1 });
      await page.post(p2ChangedState());
      if (delay) await page.wait(delay);
      const held = await page.evaluate(`({
        rowSameNode: !!window.__p2row && window.__p2row.isConnected,
        buttonSameNode: !!window.__p2button && window.__p2button.isConnected,
        trace: window.__grvUiTrace(),
      })`);
      await page.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: rect.x, y: rect.y, button: "left", buttons: 0, clickCount: 1 });
      await page.wait(180);
      const messages = p2Summarize(await p2Messages(page));
      const applied = await page.evaluate(`document.querySelector("#changes .changes-label")?.textContent ?? null`);
      results.push({ delay, before, held, messages, applied });
    }

    // Long press: the 1s fallback must apply the held state even though the
    // pointer is still down.
    await page.mouseMove(1, 1);
    await page.wait(60);
    await p2Reset(page);
    const longRect = await page.evaluate(p2ActionRectExpr(P2_CHANGE_PATH, P2_CHANGE_GROUP, "+"));
    await page.mouseMove(longRect.x, longRect.y);
    await page.wait(100);
    await page.send("Input.dispatchMouseEvent", { type: "mousePressed", x: longRect.x, y: longRect.y, button: "left", buttons: 1, clickCount: 1 });
    await page.post(p2ChangedState());
    await page.wait(1200);
    const longPressDuring = await page.evaluate(`({
      label: document.querySelector("#changes .changes-label")?.textContent ?? null,
      trace: window.__grvUiTrace(),
    })`);
    await page.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: longRect.x, y: longRect.y, button: "left", buttons: 0, clickCount: 1 });
    await page.wait(180);
    const longPress = { during: longPressDuring, messages: p2Summarize(await p2Messages(page)) };

    // A drag owns its deferred refresh exactly as before. Move the third
    // (unlocked) commit one row down, post the same changed state, then release.
    await page.mouseMove(1, 1);
    await page.wait(60);
    await p2Reset(page);
    await page.evaluate(`(() => {
      window.__p2row = [...document.querySelectorAll(".change-file")].find((r) => r.dataset.path === ${JSON.stringify(P2_CHANGE_PATH)} && r.dataset.group === ${JSON.stringify(P2_CHANGE_GROUP)});
      return true;
    })()`);
    await page.dragGrip(3, 4);
    await page.post(p2ChangedState());
    await page.wait(120);
    const dragDuring = await page.evaluate(`({
      trace: window.__grvUiTrace(),
      label: document.querySelector("#changes .changes-label")?.textContent ?? null,
      rowSameNode: !!window.__p2row && window.__p2row.isConnected,
    })`);
    await page.evaluate(`(() => {
      const grip = document.querySelectorAll(".commit")[3]?.querySelector(".grip");
      const target = document.querySelectorAll(".commit")[4];
      if (!grip || !target) return false;
      const r = target.getBoundingClientRect();
      grip.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, cancelable: true, pointerId: 1, pointerType: "mouse", isPrimary: true, clientX: r.left + r.width / 2, clientY: r.top + r.height * 0.75, buttons: 0 }));
      return true;
    })()`);
    await page.wait(180);
    const dragAfter = await page.evaluate(`({
      trace: window.__grvUiTrace(),
      label: document.querySelector("#changes .changes-label")?.textContent ?? null,
    })`);
    const drag = { during: dragDuring, after: dragAfter, messages: p2Summarize(await p2Messages(page)) };

    await page.evaluate(`window.__probe = ${JSON.stringify({ results, longPress, drag })}; true`);
  },

  /**
   * P2: the group header's + has the same cold-click problem. No hover, no
   * prior pointer movement: the first press must post `stageAllFiles`.
   */
  "p2-group-click": async (page) => {
    await page.mouseMove(1, 1);
    await page.wait(120);
    await p2Reset(page);
    const rect = await page.evaluate(p2GroupRectExpr("Changes"));
    if (!rect) throw new Error("group + action not found");
    await page.mouseMove(1, 1);
    await page.wait(120);
    const before = await page.evaluate(p2HitExpr(rect.x, rect.y));
    await p2InstallEvents(page);
    await page.mouseClick(rect.x, rect.y);
    await page.wait(180);
    const events = await page.evaluate(`window.__p2events`);
    const messages = p2Summarize(await p2Messages(page));
    await page.evaluate(`window.__probe = ${JSON.stringify({ rect, before, events, messages })}; true`);
  },
});

// ------------------------------------------------------- refresh/focus probes

/**
 * The four scenarios below measure what a screenshot cannot: whether a 1.5s
 * refresh keeps keyboard focus, how many reorder messages two Alt+↓ presses
 * produce, how many DOM mutations an identical poll causes, and whether the
 * bounded error banner can be scrolled with the keyboard. `window.__probe` is
 * read into `probe.json` when the harness is run with `--probe`.
 */
/** Assign an expression's value to `window.__probe` so `--probe` records it. */
function windowProbe(page, expression) {
  return page.evaluate(`window.__probe = ${expression}; true`);
}

/**
 * The single implementation of CSS colour compositing used by both the in-page
 * probes and the Node tests.
 *
 * Two distortions this exists to prevent:
 *
 * 1. A `background-image` (a gradient on `.file-actions`, the ruled line in the
 *    compose body) is not a flat colour. The old probe read only
 *    `backgroundColor`, so it looked straight through the gradient to the parent
 *    surface and reported a background the user never sees. We evaluate every
 *    declared colour stop and report the least readable one as an ADVISORY.
 *    That value is not the painted pixel: Chromium can interpolate a middle
 *    colour that neither endpoint represents (white-to-black gives a mid grey),
 *    so the entry is marked `approximate` and is never counted as a definite
 *    AA pass or fail. The summary reports these nodes as "not judged" and does
 *    not print a below-threshold count for them; the worst declared stop is
 *    labelled advisory only. When the image cannot be parsed we keep the flat
 *    fill but still mark it, so a review never mistakes the fallback colour for
 *    the painted one.
 * 2. Group `opacity` applies to the whole group, not only to the text. Inside
 *    an `opacity:.8` group with its own fill, both that fill and the text move
 *    80% toward the surface behind the group. The old formula dimmed only the
 *    foreground and kept the fill at full strength, over-reporting contrast.
 *
 * The function is embedded in probes with `Function#toString`, so it must be
 * self-contained and must not contain template literals.
 */
function auditColorMath() {
  const parse = (value) => {
    if (typeof value !== "string") return null;
    const match = /rgba?\(([^)]+)\)/.exec(value);
    if (!match) return null;
    const parts = match[1].split(",").map((part) => parseFloat(part.trim()));
    if (parts.length < 3 || !parts.slice(0, 3).every(Number.isFinite)) return null;
    return {
      r: parts[0],
      g: parts[1],
      b: parts[2],
      a: parts.length > 3 && Number.isFinite(parts[3]) ? Math.max(0, Math.min(1, parts[3])) : 1,
    };
  };
  // Source-over in straight (non-premultiplied) alpha.
  const over = (top, bottom) => {
    const a = top.a + bottom.a * (1 - top.a);
    if (a <= 0) return { r: 0, g: 0, b: 0, a: 0 };
    return {
      r: (top.r * top.a + bottom.r * bottom.a * (1 - top.a)) / a,
      g: (top.g * top.a + bottom.g * bottom.a * (1 - top.a)) / a,
      b: (top.b * top.a + bottom.b * bottom.a * (1 - top.a)) / a,
      a,
    };
  };
  const opaque = (colour) => (colour.a >= 1 ? colour : over(colour, { r: 255, g: 255, b: 255, a: 1 }));
  const channel = (value) => {
    const scaled = value / 255;
    return scaled <= 0.03928 ? scaled / 12.92 : Math.pow((scaled + 0.055) / 1.055, 2.4);
  };
  const luminance = (colour) => 0.2126 * channel(colour.r) + 0.7152 * channel(colour.g) + 0.0722 * channel(colour.b);
  const ratio = (first, second) => {
    const l1 = luminance(opaque(first));
    const l2 = luminance(opaque(second));
    return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
  };
  const rgb = (colour) =>
    "rgb(" + Math.round(colour.r) + ", " + Math.round(colour.g) + ", " + Math.round(colour.b) + ")";
  // A computed gradient serialises its colours as rgb()/rgba(); an SVG or
  // bitmap url() has no colour stop and therefore stays unparseable, which is
  // exactly the case the `approximate` flag has to surface. Parsing every stop
  // (not just the first) matters because a black text over a gradient from
  // rgb(200,100,50) to black is unreadable at one end even though the first
  // stop looks like a pass.
  const colorStops = (image) => {
    if (typeof image !== "string" || !image || image === "none") return [];
    const stops = [];
    const pattern = /(?:rgba?\([^)]*\)|#[0-9a-fA-F]{3,8})/g;
    let colour;
    while ((colour = pattern.exec(image))) {
      const parsed = parse(colour[0]);
      if (parsed) stops.push(parsed);
    }
    return stops;
  };
  const layerOf = (style) => {
    const colour = parse(style.backgroundColor) || { r: 0, g: 0, b: 0, a: 0 };
    const image = style.backgroundImage;
    const hasImage = typeof image === "string" && image !== "" && image !== "none";
    const stops = hasImage ? colorStops(image) : [];
    // background-color is painted below background-image, so each stop is
    // composited over the element's own fill, producing every candidate layer
    // the image can show at a given pixel.
    const layers = stops.length ? stops.map((stop) => over(stop, colour)) : [colour];
    return { layers, hasImage, stopCount: stops.length };
  };
  const styleOf = (getStyle) => getStyle || ((node) => getComputedStyle(node));
  /** Painted chain, outermost first, with each node's own background layers. */
  const chainOf = (el, getStyle) => {
    const get = styleOf(getStyle);
    const chain = [];
    for (let node = el; node && node.nodeType === 1; node = node.parentElement) {
      const style = get(node);
      const opacity = parseFloat(style.opacity);
      const { layers, hasImage, stopCount } = layerOf(style);
      chain.push({
        layers,
        hasImage,
        stopCount,
        opacity: Number.isFinite(opacity) ? Math.max(0, Math.min(1, opacity)) : 1,
      });
    }
    return chain.reverse();
  };
  /**
   * Every concrete painted chain a gradient can produce at the text pixel.
   * A node without an image contributes one layer; a gradient contributes one
   * candidate per colour stop. Nested gradients are combined, not averaged.
   */
  const candidateChains = (chain) => {
    let combos = [[]];
    for (const node of chain) {
      const next = [];
      for (const prefix of combos) {
        for (const layer of node.layers) next.push([...prefix, { ...node, layer }]);
      }
      combos = next;
    }
    return combos;
  };
  const BASE = { r: 255, g: 255, b: 255, a: 1 };
  /**
   * Render the group formed by `chain[index..]` at the text pixel. A group is
   * painted onto a transparent canvas (its own fill, then its children), and
   * the element's opacity scales that whole canvas before it is composited
   * over the parent surface.
   */
  const groupPixel = (chain, index, targetLayer) => {
    const node = chain[index];
    const deeper = index === chain.length - 1 ? targetLayer : over(groupPixel(chain, index + 1, targetLayer), node.layer);
    return { r: deeper.r, g: deeper.g, b: deeper.b, a: deeper.a * node.opacity };
  };
  const composite = (chain, targetLayer) => over(groupPixel(chain, 0, targetLayer), BASE);
  const rawSurface = (chain) => {
    let surface = BASE;
    for (const node of chain) surface = over(node.layer, surface);
    return surface;
  };
  /**
   * Effective background and text colour as the user sees them, plus the raw
   * contrast that ignores ancestor opacity (kept so an opacity regression can
   * still be told apart from a pair regression).
   */
  const analyzeText = (el, getStyle) => {
    const chain = chainOf(el, getStyle);
    const style = styleOf(getStyle)(el);
    const fg = parse(style.color) || { r: 0, g: 0, b: 0, a: 1 };
    let worst = null;
    for (const painted of candidateChains(chain)) {
      const last = painted[painted.length - 1].layer;
      const background = composite(painted, last);
      const text = composite(painted, over(fg, last));
      const rawBackground = rawSurface(painted);
      const candidate = {
        background,
        contrast: Number(ratio(over(fg, rawBackground), rawBackground).toFixed(2)),
        effectiveContrast: Number(ratio(text, background).toFixed(2)),
      };
      // Among the declared stops, pick the one that leaves the text least
      // readable. This is an advisory lower bound for review, not the pixel
      // Chromium paints between stops. Effective contrast is what users see;
      // raw only breaks an exact tie so the reported pair is deterministic.
      if (
        !worst ||
        candidate.effectiveContrast < worst.effectiveContrast ||
        (candidate.effectiveContrast === worst.effectiveContrast && candidate.contrast < worst.contrast)
      ) {
        worst = candidate;
      }
    }
    const opacity = chain.reduce((alpha, node) => alpha * node.opacity, 1);
    const approximate = chain.some((node) => node.hasImage);
    return {
      color: style.color,
      background: rgb(worst.background),
      backgroundApproximate: approximate,
      // Number of colour stops behind the worst candidate. Zero means the
      // image was unparseable and only the flat fill is known.
      backgroundStops: chain.reduce((total, node) => total + (node.hasImage ? node.stopCount : 0), 0),
      opacity: Number(opacity.toFixed(3)),
      contrast: worst.contrast,
      effectiveContrast: worst.effectiveContrast,
    };
  };
  return { parse, over, ratio, rgb, colorStops, chainOf, analyzeText };
}

/**
 * The text-node metric the audit reports, as an expression that can be embedded
 * in a larger probe object. It returns both the raw contrast and the effective
 * contrast after every ancestor `opacity`, because a pending row is dimmed by a
 * group opacity and only the effective value is what the user sees.
 */
function textStyleExpression(selector) {
  return `(() => {
    const M = (${auditColorMath.toString()})();
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return null;
    const style = getComputedStyle(el);
    const metrics = M.analyzeText(el);
    return {
      text: el.textContent.trim().slice(0, 48),
      color: style.color,
      background: metrics.background,
      backgroundApproximate: metrics.backgroundApproximate,
      backgroundStops: metrics.backgroundStops,
      opacity: metrics.opacity,
      contrast: metrics.contrast,
      effectiveContrast: metrics.effectiveContrast,
    };
  })()`;
}

async function pressKey(page, key, code, vk, modifiers = 0) {
  // Enter needs its text payload for Chromium to run a focused button's
  // default activation; arrows and PageDown are fine without one.
  const text = key === "Enter" ? { text: "\r", unmodifiedText: "\r" } : {};
  const event = { key, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk, modifiers, ...text };
  await page.send("Input.dispatchKeyEvent", { type: "keyDown", ...event });
  await page.send("Input.dispatchKeyEvent", { type: "keyUp", ...event });
}

const ACTIVE_SNAPSHOT = `(() => {
  const a = document.activeElement;
  // data-path/data-group live on the .change-file ancestor, not on the focused
  // button; read the row so a change-action snapshot reports its real scope.
  const changeRow = a && a.closest ? a.closest(".change-file") : null;
  const lockedRun = a && a.closest ? a.closest("details.locked-run") : null;
  return {
    tag: a ? a.tagName : null,
    id: a ? a.id : null,
    cls: a ? (a.className || "").toString().trim().replace(/\\s+/g, ".") : null,
    hash: a && a.dataset ? (a.dataset.hash || null) : null,
    path: changeRow ? (changeRow.dataset.path || null) : null,
    group: changeRow ? (changeRow.dataset.group || null) : null,
    action: a && a.dataset ? (a.dataset.action || null) : null,
    lockedRun: lockedRun ? (lockedRun.dataset.lockedRun || null) : null,
    isBody: a === document.body,
    hasFocus: document.hasFocus(),
  };
})()`;

const installRecord = (page) => page.evaluate(`window.__probe = { steps: [] };
  window.__probeRecord = (label) => window.__probe.steps.push({ label, ...${ACTIVE_SNAPSHOT} });
  true`);

scenarios["focus-refresh"] = async (page) => {
  const state = { ...baseState };
  await page.render(state);
  await page.wait(150);
  await installRecord(page);
  // Focus a non-first row directly. With the roving tabindex there is only one
  // commit tab stop, so a Tab from an arbitrary row leaves the list (the
  // `tab-order` probe covers that path); what this scenario measures is the
  // identity restoration across a rebuild, which must work for any row.
  await page.evaluate(`document.querySelectorAll(".commit")[5].focus(); window.__probeRecord("commitRowFocused"); true`);
  // The exact defect: an identical state used to rebuild #list and drop focus.
  await page.render(state);
  await page.wait(120);
  await page.evaluate(`window.__probeRecord("afterStateRefresh"); true`);
  // A genuine list change rebuilds the rows; focus must be re-found by hash.
  const changed = { ...state, commits: state.commits.map((commit, index) => index === 0 ? { ...commit, subject: commit.subject + " (updated)" } : commit) };
  await page.render(changed);
  await page.wait(120);
  await page.evaluate(`window.__probeRecord("afterChangedStateRefresh"); true`);

  // The search box keeps its own selection restore.
  await page.evaluate(`document.querySelector(".commit-search").focus(); window.__probeRecord("searchFocused"); true`);
  await page.render(changed);
  await page.wait(120);
  await page.evaluate(`window.__probeRecord("afterSameStateSearchRefresh"); true`);

  // A change row and its open-diff button: identity is path + group.
  await page.evaluate(`(() => { const more = document.querySelector("#changes details.changes-more"); if (more) { more.open = true; more.dispatchEvent(new Event("toggle")); } return true; })()`);
  await page.wait(100);
  await page.evaluate(`document.querySelector(".file-open").focus(); window.__probeRecord("fileOpenFocused"); true`);
  await page.render({ ...changed, stagedCount: (changed.stagedCount || 0) + 1 });
  await page.wait(120);
  await page.evaluate(`window.__probeRecord("afterChangedStateFileOpenRefresh"); true`);

  // A banner action survives a real banner-content change (progress advances).
  const editState = { ...state, rebaseInProgress: true, conflictCount: 0, pausedReason: "edit", stoppedAt: commits[3].hash, totalSteps: 8, completedSteps: 3 };
  await page.render(editState);
  await page.wait(150);
  await page.evaluate(`(() => { const b = [...document.querySelectorAll("#banner .btn")].find((el) => el.textContent.trim() === "Continue"); b.focus(); window.__probeRecord("bannerButtonFocused"); return true; })()`);
  await page.render(editState);
  await page.wait(120);
  await page.evaluate(`window.__probeRecord("afterSameStateBannerRefresh"); true`);
  await page.render({ ...editState, completedSteps: 4 });
  await page.wait(120);
  await page.evaluate(`window.__probeRecord("afterChangedStateBannerRefresh"); true`);
};

scenarios["kbd-focus-loss"] = async (page) => {
  await page.render(baseState);
  await page.wait(150);
  await page.evaluate(`window.__probe = { steps: [] };
    window.__probeSnapshot = (label) => {
      window.__probe.steps.push({ label, ...${ACTIVE_SNAPSHOT} });
      window.__probe.reorders = window.__hostMessages.filter((message) => message.type === "reorder")
        .map((message) => ({ sourceHash: message.sourceHash, anchorHash: message.anchorHash, placement: message.placement }));
    };
    document.querySelectorAll(".commit")[4].focus();
    true`);
  await page.evaluate(`window.__probeSnapshot("before"); true`);
  await pressKey(page, "ArrowDown", "ArrowDown", 40, 1);
  await page.wait(200);
  await page.evaluate(`window.__probeSnapshot("afterAltDown1"); true`);
  // On the old webview the first renderList() dropped focus to <body>, so this
  // second key press never reached a row and produced no second reorder.
  await pressKey(page, "ArrowDown", "ArrowDown", 40, 1);
  await page.wait(200);
  await page.evaluate(`window.__probeSnapshot("afterAltDown2"); true`);
  // Ctrl+Space multi-select also rerenders the list, and used to drop focus.
  await page.evaluate(`document.querySelectorAll(".commit")[3].focus(); true`);
  await pressKey(page, " ", "Space", 32, 2);
  await page.wait(200);
  await page.evaluate(`window.__probeSnapshot("afterCtrlSpace"); true`);
};

scenarios["live-mutation"] = async (page) => {
  const state = { ...baseState, rebaseInProgress: true, conflictCount: 0, pausedReason: "edit", stoppedAt: commits[3].hash, totalSteps: 8, completedSteps: 3 };
  await page.render(state);
  await page.wait(150);
  await page.evaluate(`window.__probe = {};
    window.__probeObserve = () => {
      window.__mutations = { banner: 0, list: 0, direction: 0, context: 0, changes: 0 };
      const observe = (id, key) => {
        const el = document.getElementById(id);
        if (!el) return;
        new MutationObserver((records) => { window.__mutations[key] += records.length; }).observe(el, { childList: true, subtree: true, characterData: true });
      };
      observe("banner", "banner"); observe("list", "list"); observe("direction", "direction"); observe("context-text", "context"); observe("changes", "changes");
    };
    window.__probeObserve();
    window.__probeTexts = {
      banner: document.getElementById("banner").textContent,
      list: document.getElementById("list").textContent,
      direction: document.getElementById("direction").textContent,
    };
    true`);
  await page.render(state);
  await page.wait(250);
  await page.evaluate(`window.__probe.sameState = {
    mutations: window.__mutations,
    textsUnchanged: {
      banner: document.getElementById("banner").textContent === window.__probeTexts.banner,
      list: document.getElementById("list").textContent === window.__probeTexts.list,
      direction: document.getElementById("direction").textContent === window.__probeTexts.direction,
    },
    bannerLive: document.getElementById("banner").getAttribute("aria-live"),
    bannerRole: document.getElementById("banner").getAttribute("role"),
  }; true`);
  // An equivalent state differs only in a field the panel does not paint. It
  // must not churn the regions either.
  await page.evaluate(`window.__probeObserve(); true`);
  await page.render({ ...state, undoAvailable: !state.undoAvailable });
  await page.wait(250);
  await page.evaluate(`window.__probe.equivalentState = {
    mutations: window.__mutations,
    textsUnchanged: {
      banner: document.getElementById("banner").textContent === window.__probeTexts.banner,
      list: document.getElementById("list").textContent === window.__probeTexts.list,
      direction: document.getElementById("direction").textContent === window.__probeTexts.direction,
    },
  }; true`);
};

scenarios["error-keyboard"] = async (page) => {
  await page.render({ ...baseState, error: LONG_ERROR });
  await page.wait(250);
  await page.evaluate(`window.__probe = {};
    window.__probeBanner = () => {
      const banner = document.getElementById("banner");
      const body = banner.querySelector(".banner-body");
      const style = getComputedStyle(body || banner);
      return {
        tabIndex: body ? body.tabIndex : banner.tabIndex,
        hasTabIndexAttribute: body ? body.hasAttribute("tabindex") : banner.hasAttribute("tabindex"),
        scrollHeight: body ? body.scrollHeight : banner.scrollHeight,
        clientHeight: body ? body.clientHeight : banner.clientHeight,
        scrollTop: body ? body.scrollTop : banner.scrollTop,
        maxHeight: getComputedStyle(banner).maxHeight,
        overflowY: getComputedStyle(banner).overflowY,
        bodyOverflowY: body ? getComputedStyle(body).overflowY : null,
        focusVisible: (body || banner).matches(":focus-visible"),
        outlineStyle: style.outlineStyle,
        outlineWidth: style.outlineWidth,
        outlineColor: style.outlineColor,
        active: document.activeElement ? (document.activeElement.id || document.activeElement.className || document.activeElement.tagName) : null,
        documentScrollTop: document.scrollingElement.scrollTop,
      };
    };
    window.__probe.long = window.__probeBanner();
    true`);
  await page.evaluate(`document.querySelector("#banner .banner-body").focus(); true`);
  await page.wait(80);
  await page.evaluate(`window.__probe.long.afterFocus = window.__probeBanner(); true`);
  await pressKey(page, "PageDown", "PageDown", 34);
  await page.wait(250);
  await page.evaluate(`window.__probe.long.afterPageDown = window.__probeBanner(); true`);
  // A short error fits: the banner body must not become a tab stop.
  await page.render({ ...baseState, error: "fatal: a short failure" });
  await page.wait(200);
  await page.evaluate(`window.__probe.short = window.__probeBanner(); true`);
};

/**
 * batch D: the four banner variants paint the validation surfaces, and a
 * scrollable banner is a tab stop on each of them. The shared `focusBorder` ring
 * was below 3:1 on the dark error / info fills, so this scenario focuses every
 * variant and records the painted outline against the fill it is drawn on. A
 * real Tab runs first because a programmatic focus alone can leave
 * `:focus-visible` false; the last variant (recovery) is what the screenshot
 * shows.
 */
scenarios["banner-focus"] = async (page) => {
  // The info banner's own copy is short, so a long stopped subject is what makes
  // it scroll and therefore eligible for the tab stop under measurement.
  const longSubject = "refactor(sensor): load and validate the register table " + "同时保留完整错误信息并逐行核对".repeat(24);
  const infoCommits = commits.map((commit, index) => (index === 3 ? { ...commit, subject: longSubject } : commit));
  const variants = [
    ["error", { ...baseState, error: LONG_ERROR }],
    ["conflict", {
      ...baseState,
      rebaseInProgress: true,
      conflictCount: LONG_CONFLICT_FILES.length,
      conflictFiles: LONG_CONFLICT_FILES,
      totalSteps: 8,
      completedSteps: 3,
      pausedReason: "conflict",
      stoppedAt: commits[4].hash,
    }],
    ["info", {
      ...baseState,
      commits: infoCommits,
      canonicalOrder: infoCommits.map((commit) => commit.hash),
      rebaseInProgress: true,
      conflictCount: 0,
      pausedReason: "edit",
      stoppedAt: infoCommits[3].hash,
      totalSteps: 8,
      completedSteps: 3,
    }],
    ["recovery", { ...baseState, recoveryNotice: LONG_ERROR }],
  ];
  const measure = `(() => {
    const banner = document.getElementById("banner");
    const body = banner.querySelector(".banner-body");
    const style = getComputedStyle(body || banner);
    const parse = (value) => {
      const m = value.match(/rgba?\\(([^)]+)\\)/);
      if (!m) return null;
      const parts = m[1].split(",").map((part) => parseFloat(part.trim()));
      return { r: parts[0], g: parts[1], b: parts[2], a: parts.length > 3 ? parts[3] : 1 };
    };
    const channel = (value) => { const s = value / 255; return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4); };
    const luminance = (c) => 0.2126 * channel(c.r) + 0.7152 * channel(c.g) + 0.0722 * channel(c.b);
    const ratio = (a, b) => { const l1 = luminance(a), l2 = luminance(b); return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05); };
    const outline = parse(style.outlineColor);
    const fill = parse(getComputedStyle(banner).backgroundColor);
    return {
      className: banner.className,
      tabIndex: body ? body.tabIndex : banner.tabIndex,
      scrollable: body ? body.scrollHeight > body.clientHeight : banner.scrollHeight > banner.clientHeight,
      maxHeight: getComputedStyle(banner).maxHeight,
      overflowY: getComputedStyle(banner).overflowY,
      bodyOverflowY: body ? getComputedStyle(body).overflowY : null,
      focusVisible: (body || banner).matches(":focus-visible"),
      outlineStyle: style.outlineStyle,
      outlineWidth: style.outlineWidth,
      outlineOffset: style.outlineOffset,
      outlineColor: style.outlineColor,
      background: getComputedStyle(banner).backgroundColor,
      contrast: outline && fill ? Number(ratio(outline, fill).toFixed(2)) : null,
    };
  })()`;
  await page.evaluate(`window.__probe = { variants: [] }; true`);
  for (const [variant, state] of variants) {
    await page.render(state);
    await page.wait(220);
    await page.pressTab();
    const focused = await page.evaluate(`(() => {
      const body = document.querySelector("#banner .banner-body");
      body.focus();
      return document.activeElement === body && body.matches(":focus-visible");
    })()`);
    if (!focused) throw new Error(`the ${variant} banner body never took keyboard focus`);
    await page.wait(80);
    const measured = await page.evaluate(measure);
    await page.evaluate(`window.__probe.variants.push(${JSON.stringify({ variant, ...measured })}); true`);
  }
};

/** F5 #8: Chrome's AX tree must expose the disabled reason, not just the DOM. */
scenarios["banner-aria"] = async (page) => {
  await page.render({
    ...baseState,
    rebaseInProgress: true,
    pausedReason: "edit",
    stoppedAt: commits[3].hash,
    totalSteps: 8,
    completedSteps: 3,
    hasStaged: false,
    stagedCount: 0,
    unstagedCount: 0,
    changes: [],
  });
  await page.wait(200);
  const amend = await axSnapshot(page, '[data-action="amend-commit"]');
  const newCommit = await axSnapshot(page, '[data-action="new-commit"]');
  // Tab must actually land on both buttons. Continue is the next tab stop in
  // document order, so two Shift+Tabs from it visit new-commit then amend.
  await page.evaluate(`(() => {
    const next = [...document.querySelectorAll("#banner .btn")].find((el) => el.dataset.action === "continue-rebase");
    next.focus();
  })()`);
  const tabOrder = [];
  for (let i = 0; i < 2; i++) {
    await pressKey(page, "Tab", "Tab", 9, 8);
    tabOrder.push(await page.evaluate(`document.activeElement && document.activeElement.dataset ? document.activeElement.dataset.action : null`));
  }
  await page.evaluate(`window.__probe = ${JSON.stringify({ amend, newCommit, tabOrder })}; true`);
};

/** A collapsed run of the three locked commits at the top of `baseState`. */
scenarios["locked-run-focus"] = async (page) => {
  const collapsed = { ...baseState, collapseLockedRuns: true };
  await page.render(collapsed);
  await page.wait(150);
  await installRecord(page);
  await page.evaluate(`(() => { const summary = document.querySelector("details.locked-run > summary"); if (!summary) return false; summary.focus(); window.__probe.lockedRun = summary.closest("details").dataset.lockedRun; return true; })()`);
  await page.evaluate(`window.__probeRecord("lockedRunSummaryFocused"); true`);
  // Appending a commit rebuilds #list (and therefore the <details>/<summary>)
  // without changing the locked run's own hash list.
  const extra = { ...baseState.commits[7], hash: "9".repeat(40), shortHash: "9".repeat(8), subject: "chore: force a list rebuild" };
  await page.render({ ...collapsed, commits: [...collapsed.commits, extra], canonicalOrder: [...collapsed.canonicalOrder, extra.hash] });
  await page.wait(150);
  await page.evaluate(`window.__probeRecord("afterListRebuild"); true`);
  await page.evaluate(`window.__probe.summaryStillExists = !!document.querySelector("details.locked-run > summary"); true`);
};

/** A focused locked run disappears while an unrelated run survives. */
scenarios["locked-run-missing"] = async (page) => {
  const twoRuns = {
    ...baseState,
    collapseLockedRuns: true,
    // Two runs (indices 0-2 and 4-6) separated by one unlocked commit.
    commits: baseState.commits.map((commit, index) => ({ ...commit, locked: [0, 1, 2, 4, 5, 6].includes(index) })),
  };
  await page.render(twoRuns);
  await page.wait(150);
  await installRecord(page);
  await page.evaluate(`(() => { const summaries = document.querySelectorAll("details.locked-run > summary"); if (summaries.length < 2) return false; summaries[1].focus(); return true; })()`);
  await page.evaluate(`window.__probeRecord("secondRunFocused"); true`);
  const oneRun = { ...twoRuns, commits: twoRuns.commits.map((commit, index) => ({ ...commit, locked: index < 3 })) };
  await page.render(oneRun);
  await page.wait(150);
  await page.evaluate(`window.__probeRecord("afterRunRemoved"); true`);
  await page.evaluate(`window.__probe.remainingRuns = document.querySelectorAll("details.locked-run").length; true`);
};

/** Continue becomes disabled when the paused rebase gains conflicts. */
scenarios["disabled-action-focus"] = async (page) => {
  const editState = { ...baseState, rebaseInProgress: true, conflictCount: 0, pausedReason: "edit", stoppedAt: commits[3].hash, totalSteps: 8, completedSteps: 3 };
  await page.render(editState);
  await page.wait(150);
  await installRecord(page);
  await page.evaluate(`(() => { const b = [...document.querySelectorAll("#banner .btn")].find((el) => el.textContent.trim() === "Continue"); b.focus(); return true; })()`);
  await page.evaluate(`window.__probeRecord("continueFocused"); true`);
  // The same action now exists but is disabled; focus must not silently fall
  // to <body>. A sibling banner action is the same-region fallback.
  await page.render({ ...editState, conflictCount: 2, conflictFiles: ["src/cif/rate.ts", "src/sensor/table.ts"], pausedReason: "conflict" });
  await page.wait(150);
  await page.evaluate(`window.__probe.continueDisabled = (() => { const b = [...document.querySelectorAll("#banner .btn")].find((el) => el.textContent.trim() === "Continue"); return !!b && b.disabled; })(); true`);
  await page.evaluate(`window.__probeRecord("afterContinueDisabled"); true`);
};

// ------------------------------------------------------- semantics probes

/**
 * Chrome's accessibility tree for one element and its direct children. The DOM
 * probes above can read attributes, but they cannot prove what a screen reader
 * is actually handed: `role="listbox"` on a node whose children are a search
 * box and two labels looks correct in `getAttribute` and wrong here.
 */
async function axSnapshot(page, selector) {
  await page.send("DOM.enable");
  await page.send("Accessibility.enable");
  const { root } = await page.send("DOM.getDocument", { depth: 0 });
  const { nodeId } = await page.send("DOM.querySelector", { nodeId: root.nodeId, selector });
  if (!nodeId) return { found: false, selector };
  const { node } = await page.send("DOM.describeNode", { nodeId });
  const { nodes } = await page.send("Accessibility.getFullAXTree");
  const target = nodes.find((candidate) => candidate.backendDOMNodeId === node.backendNodeId);
  if (!target) return { found: false, selector };
  const summarize = (axNode) => ({
    role: axNode.role?.value ?? null,
    name: axNode.name?.value ?? null,
    description: axNode.description?.value ?? null,
    ignored: !!axNode.ignored,
    properties: Object.fromEntries((axNode.properties || [])
      .filter((property) => ["multiselectable", "selected", "focusable", "disabled", "expanded"].includes(property.name))
      .map((property) => [property.name, property.value?.value])),
  });
  const children = nodes.filter((candidate) => candidate.parentId === target.nodeId && !candidate.ignored);
  return {
    found: true,
    selector,
    node: summarize(target),
    childRoles: children.map((child) => child.role?.value ?? null),
    children: children.slice(0, 14).map(summarize),
    optionCount: nodes.filter((candidate) => candidate.role?.value === "option" && !candidate.ignored).length,
    groupNodes: nodes.filter((candidate) => candidate.role?.value === "group" && !candidate.ignored).map(summarize).slice(0, 6),
  };
}

/**
 * N2(b): what Tab actually visits, in order, from the top of the document. The
 * change list is opened first so the N6 dead stops are part of the count.
 */
scenarios["tab-order"] = async (page) => {
  await page.render(baseState);
  await page.wait(150);
  await page.evaluate(`(() => {
    const more = document.querySelector("#changes details.changes-more");
    if (more) { more.open = true; more.dispatchEvent(new Event("toggle")); }
    return true;
  })()`);
  await page.wait(120);
  const snapshot = `(() => {
    const a = document.activeElement;
    if (!a || a === document.body) return { body: true };
    const changeRow = a.closest ? a.closest(".change-file") : null;
    return {
      tag: a.tagName,
      id: a.id || null,
      cls: (a.className || "").toString().trim().replace(/\\s+/g, "."),
      role: a.getAttribute("role") || null,
      name: (a.getAttribute("aria-label") || a.title || a.textContent || "").trim().replace(/\\s+/g, " ").slice(0, 80),
      tabIndex: a.tabIndex,
      commitHash: a.dataset ? (a.dataset.hash || null) : null,
      changeRow: changeRow ? (changeRow.dataset.path || null) : null,
      fileAction: a.dataset ? (a.dataset.action || null) : null,
    };
  })()`;
  const stops = [];
  for (let i = 0; i < 120; i++) {
    await page.pressTab();
    await page.wait(10);
    const info = await page.evaluate(snapshot);
    if (info.body) break;
    // A full cycle returns to the first stop; do not count it twice.
    if (stops.length && JSON.stringify(info) === JSON.stringify(stops[0])) break;
    stops.push(info);
  }
  const fileActions = await page.evaluate(`(() => {
    const open = document.querySelector("#changes .change-file .file-open");
    if (!open) return null;
    open.focus();
    const actions = open.closest(".change-file").querySelector(".file-actions");
    if (!actions) return null;
    const style = getComputedStyle(actions);
    return {
      activeIsOpen: document.activeElement === open,
      opacity: style.opacity,
      pointerEvents: style.pointerEvents,
      buttonCount: actions.querySelectorAll("button").length,
    };
  })()`);
  await page.evaluate(`window.__probe = ${JSON.stringify({
    stopCount: stops.length,
    stops,
    commitStops: stops.filter((stop) => stop.commitHash).length,
    changeRowStops: stops.filter((stop) => stop.changeRow && !stop.fileAction).length,
    fileControlStops: stops.filter((stop) => stop.changeRow && stop.fileAction).length,
    fileActions,
  })}; true`);
};

/**
 * N2(a)(c)(d)(e): listbox role, direct-child roles, roving tabindex
 * distribution, the announced reachable count and the locked-run group name.
 */
scenarios.ax = async (page) => {
  // collapseLockedRuns folds the first three locked commits into one group.
  await page.render({ ...baseState, collapseLockedRuns: true });
  await page.wait(150);
  await page.evaluate(`window.__probe = (() => {
    const list = document.getElementById("list");
    const box = list.querySelector('[role="listbox"]') || list;
    const describe = (el) => el.tagName + ((el.className || "").toString().trim() ? "." + (el.className || "").toString().trim().replace(/\\s+/g, ".") : "");
    const run = document.querySelector("details.locked-run");
    return {
      listRole: list.getAttribute("role"),
      listChildren: [...list.children].map(describe),
      listboxRole: box.getAttribute("role"),
      listboxTag: box === list ? "list" : "inner",
      multiselectable: box.getAttribute("aria-multiselectable"),
      label: box.getAttribute("aria-label"),
      directChildRoles: [...box.children].map((child) => child.getAttribute("role") || child.tagName),
      commitTabIndex: [...document.querySelectorAll(".commit")].map((row) => ({ hash: row.dataset.hash, tabIndex: row.tabIndex, inRun: !!row.closest("details.locked-run") })),
      zeroTabStopCount: [...document.querySelectorAll(".commit")].filter((row) => row.tabIndex === 0).length,
      optionNames: [...document.querySelectorAll(".commit")]
        .filter((row) => { const lockedRun = row.closest("details.locked-run"); return !lockedRun || lockedRun.open; })
        .map((row) => ({ name: row.getAttribute("aria-label"), posinset: row.getAttribute("aria-posinset"), setsize: row.getAttribute("aria-setsize") })),
      lockedRun: run ? { role: run.getAttribute("role"), ariaLabel: run.getAttribute("aria-label"), open: run.open } : null,
    };
  })(); true`);
  await page.evaluate(`window.__probe.ax = ${JSON.stringify(await axSnapshot(page, '[role="listbox"]'))}; true`);
  // N5: an icon-only tooltip button must expose its action, not the glyph, as
  // the accessible name. Open the tooltip on a visible option and read its AX.
  const tipHash = await page.evaluate(`(() => {
    const row = [...document.querySelectorAll(".commit")].find((candidate) => !candidate.closest("details.locked-run"));
    if (!row) return null;
    row.dispatchEvent(new MouseEvent("mouseenter", { bubbles: true }));
    return row.dataset.hash;
  })()`);
  if (tipHash) {
    await page.post({ type: "detail", hash: tipHash, author: "lawrence", relDate: "1 hour ago", absDate: "today", stat: "1 file changed", message: "subject" });
    await page.wait(100);
    await page.evaluate(`window.__probe.tooltipAx = ${JSON.stringify(await axSnapshot(page, "#tooltip .tip-actions"))}; true`);
  }

  // B2-1 / B2-2 / B2-4: the option name is what a screen reader reads, so its
  // "第 X 项，共 N 项" must follow the reachable set in filtered and pending
  // states too. A no-match listbox must not expose its `.empty` text as a
  // StaticText child, and filtering must not stop a locked run collapsing.
  await page.evaluate(`window.__optionNames = () => [...document.querySelectorAll(".commit")]
    .filter((row) => { const run = row.closest("details.locked-run"); return !run || run.open; })
    .map((row) => ({ name: row.getAttribute("aria-label"), posinset: row.getAttribute("aria-posinset"), setsize: row.getAttribute("aria-setsize") })); true`);
  await page.render(baseState);
  await page.wait(120);
  await page.typeSearch("cif");
  await page.wait(150);
  await page.evaluate(`window.__probe.filtered = {
    names: window.__optionNames(),
    label: document.querySelector('[role="listbox"]').getAttribute("aria-label"),
  }; true`);
  // Clear the persisted filter before measuring the pending state, otherwise
  // this probe would silently measure a filtered list again.
  await page.typeSearch("");
  await page.wait(150);
  await page.render(pendingState);
  await page.wait(120);
  await page.evaluate(`window.__probe.pending = {
    names: window.__optionNames(),
    label: document.querySelector('[role="listbox"]').getAttribute("aria-label"),
  }; true`);
  await page.typeSearch("");
  await page.wait(150);
  // Locked at 0 / 2 / 4, separated by unlocked commits: no run initially, and
  // the default roving row is the first locked commit.
  const lockSubjects = { 0: "lock-a", 2: "lock-b", 4: "lock-c" };
  const lockCommits = baseState.commits.map((commit, index) => lockSubjects[index]
    ? { ...commit, locked: true, subject: lockSubjects[index] }
    : { ...commit, locked: false });
  await page.render({ ...baseState, collapseLockedRuns: true, commits: lockCommits });
  await page.wait(120);
  await page.evaluate(`window.__probe.lockRun = { before: document.querySelectorAll("details.locked-run").length }; true`);
  // Filter edits are local renders on the same state object. The bug's first
  // filtered render promoted its fallback roving row into state.activeHash, so
  // the second keystroke protected that row and dropped the fold.
  await page.typeSearch("lock");
  await page.wait(150);
  await page.evaluate(`window.__probe.lockRun.afterFirstFilter = document.querySelectorAll("details.locked-run").length; true`);
  await page.typeSearch("lock ");
  await page.wait(150);
  await page.evaluate(`window.__probe.lockRun.afterSecondFilter = document.querySelectorAll("details.locked-run").length;
    window.__probe.lockRun.names = window.__optionNames();
    window.__probe.lockRun.label = document.querySelector('[role="listbox"]').getAttribute("aria-label");
    window.__probe.lockRun.activeHash = window.__grvUiTrace().activeHash || null; true`);
  await page.typeSearch("zzzz");
  await page.wait(150);
  const noMatchAx = await axSnapshot(page, '[role="listbox"]');
  await page.evaluate(`window.__probe.noMatch = {
    emptyAriaHidden: document.querySelector('[role="listbox"] .empty')?.getAttribute("aria-hidden") ?? null,
    label: document.querySelector('[role="listbox"]').getAttribute("aria-label"),
    ax: ${JSON.stringify(noMatchAx)},
  }; true`);
};

/**
 * N2(a): do ↑/↓/Home/End move the active row, does focus follow, and does the
 * selection stay untouched? Ctrl+Space first establishes a real selection.
 */
scenarios["kbd-list"] = async (page) => {
  await page.render(baseState);
  await page.wait(150);
  await page.evaluate(`window.__probe = { steps: [] };
    window.__kbdSnap = (label) => {
      const a = document.activeElement;
      const trace = window.__grvUiTrace();
      window.__probe.steps.push({
        label,
        activeHash: a && a.dataset ? (a.dataset.hash || null) : null,
        zeroTabStops: [...document.querySelectorAll(".commit")].filter((row) => row.tabIndex === 0).map((row) => row.dataset.hash),
        traceActive: trace.activeHash || null,
        selected: trace.selectedHashes,
      });
    };
    const row = [...document.querySelectorAll(".commit")].find((candidate) => candidate.tabIndex === 0);
    row.focus();
    window.__kbdSnap("start");
    true`);
  await pressKey(page, " ", "Space", 32, 2);
  await page.wait(150);
  await page.evaluate(`window.__kbdSnap("afterCtrlSpace"); true`);
  const keys = [["ArrowDown", "ArrowDown", 40], ["ArrowDown", "ArrowDown", 40], ["ArrowUp", "ArrowUp", 38], ["End", "End", 35], ["Home", "Home", 36]];
  for (let index = 0; index < keys.length; index++) {
    await pressKey(page, ...keys[index]);
    await page.wait(120);
    await page.evaluate(`window.__kbdSnap(${JSON.stringify(`${keys[index][0]}#${index + 1}`)}); true`);
  }
};

/**
 * N9: disabled items must be reach stops, must not run their action on Enter,
 * and their reason must reach both the live region and the AX description.
 */
scenarios["menu-keyboard"] = async (page) => {
  await page.render({ ...baseState, llmConfigured: false, hasStaged: false, hasUnstaged: false, stagedCount: 0, unstagedCount: 0, changes: [] });
  await page.wait(150);
  await page.contextMenuRow(3);
  await page.wait(150);
  await page.evaluate(`window.__probe = {
    items: [...document.querySelectorAll("#menu button.item")].map((el) => ({
      label: el.textContent.trim(),
      ariaDisabled: el.getAttribute("aria-disabled"),
      nativeDisabled: el.disabled,
      tabIndex: el.tabIndex,
      title: el.title,
      description: el.getAttribute("aria-description"),
    })),
    cycle: [],
  }; true`);
  for (let i = 0; i < 14; i++) {
    await page.evaluate(`(() => {
      const a = document.activeElement;
      window.__probe.cycle.push(a && a.textContent ? a.textContent.trim() : null);
      a?.dispatchEvent?.(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }));
      return true;
    })()`);
  }
  const focused = await page.evaluate(`(() => {
    const ai = [...document.querySelectorAll("#menu button.item")].find((el) => el.textContent.includes("AI 生成 message"));
    if (!ai) return false;
    ai.focus();
    window.__probe.aiFocused = document.activeElement === ai;
    window.__probe.beforeMessages = window.__hostMessages.length;
    return true;
  })()`);
  if (!focused) throw new Error("the menu has no AI item to focus");
  await pressKey(page, "Enter", "Enter", 13);
  await page.wait(150);
  await page.evaluate(`window.__probe.activated = {
    focusedLabel: document.activeElement && document.activeElement.textContent ? document.activeElement.textContent.trim() : null,
    live: document.getElementById("live").textContent,
    newMessages: window.__hostMessages.slice(window.__probe.beforeMessages).map((message) => message.type),
    menuOpen: !document.getElementById("menu").classList.contains("hidden"),
  }; true`);
  await page.evaluate(`window.__probe.ax = ${JSON.stringify(await axSnapshot(page, "#menu"))}; true`);

  // B2-3: the batch menu's first entries are disabled single-commit actions.
  // Opening it must still land focus on the first actionable item, while the
  // arrow cycle keeps the disabled ones reachable.
  await pressKey(page, "Escape", "Escape", 27);
  await page.wait(120);
  await page.clickRow(3, { ctrl: true });
  await page.clickRow(4, { ctrl: true });
  await page.contextMenuRow(4);
  await page.wait(150);
  await page.evaluate(`window.__probe.batchInitialFocus = (() => {
    const items = [...document.querySelectorAll("#menu button.item")];
    const active = document.activeElement;
    return {
      label: active && active.textContent ? active.textContent.trim() : null,
      ariaDisabled: active ? active.getAttribute("aria-disabled") : null,
      tabIndex: active ? active.tabIndex : null,
      firstItemDisabled: items[0] ? items[0].getAttribute("aria-disabled") : null,
      activeIndex: items.indexOf(active),
    };
  })(); true`);
};

/**
 * The compose / AI-message panel is driven entirely by host messages, so each
 * scenario is one `openCompose` plus the follow-up the host would send.
 */
const composeTarget = {
  type: "openCompose",
  mode: "commit",
  hash: "e90c55a1bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
  subject: "docs: explain the rebase pointer contract",
  original: "docs: explain the rebase pointer contract\n\nOlder body kept here so the reader can compare.",
  trailers: "Change-Id: I0123456789abcdef\nSigned-off-by: lawrence <lawrence@example.com>",
  ai: false,
  thenEdit: false,
  sessionId: "s-1",
  revision: 3,
};

const composeScenarios = {
  "compose-edit": async (page) => {
    await page.post(composeTarget);
    await page.wait(150);
  },

  "compose-ai": async (page) => {
    await page.post({ ...composeTarget, ai: true, model: "fast" });
    await page.wait(150);
  },

  "compose-dirty": async (page) => {
    await page.post(composeTarget);
    await page.wait(80);
    await page.evaluate(`(() => {
      const subject = document.getElementById("subject");
      subject.value = subject.value.replace("docs:", "docs(ui):");
      subject.dispatchEvent(new Event("input", { bubbles: true }));
    })()`);
    await page.wait(80);
  },

  "compose-generating": async (page) => {
    await page.post({ ...composeTarget, ai: true, model: "fast" });
    await page.wait(80);
    await page.evaluate(`document.getElementById("generate").click()`);
    await page.wait(120);
  },

  "compose-streamed": async (page) => {
    await page.post({ ...composeTarget, ai: true, model: "fast" });
    await page.wait(80);
    await page.post({ type: "genDelta", text: "feat(ui): stream the generated message\n\n" });
    await page.post({ type: "genResult", text: "feat(ui): stream the generated message\n\nGenerate the body from the staged diff.\n" });
    await page.wait(120);
  },

  "compose-error": async (page) => {
    await page.post(composeTarget);
    await page.wait(80);
    await page.post({ type: "applyFailed", message: "应用失败：目标 commit 已被其他操作改写。" });
    await page.wait(80);
    windowProbe(page, `(() => {
      const error = document.getElementById("error");
      return { text: error.textContent.trim(), style: ${textStyleExpression("#error")} };
    })()`);
  },

  /**
   * N4: the three fields need a programmatic name, and clicking a visible label
   * must move focus to its control. `input.labels` is the DOM's own association;
   * the AX tree is what a screen reader actually receives.
   */
  "compose-probe": async (page) => {
    // The AI section (and its 补充信息 field) is hidden unless the target is an
    // AI compose, so measure all three fields in the AI variant.
    await page.post({ ...composeTarget, ai: true, model: "fast" });
    await page.wait(150);
    windowProbe(page, `(() => {
      const fields = ["subject", "body", "extra"].map((id) => {
        const el = document.getElementById(id);
        return {
          id,
          tag: el.tagName,
          labels: [...(el.labels || [])].map((label) => label.textContent.trim()),
          ariaLabel: el.getAttribute("aria-label"),
          htmlFor: [...(el.labels || [])].map((label) => label.htmlFor),
        };
      });
      const labelClicks = [...document.querySelectorAll("main label")].map((label) => {
        const control = label.htmlFor ? document.getElementById(label.htmlFor) : label.querySelector("input, textarea, select");
        control?.blur();
        label.click();
        return {
          text: label.textContent.trim(),
          htmlFor: label.htmlFor,
          target: control ? (control.id || control.tagName) : null,
          focused: !!control && document.activeElement === control,
        };
      });
      return { fields, labelClicks };
    })()`);
    const ax = {};
    for (const id of ["subject", "body", "extra"]) {
      const snapshot = await axSnapshot(page, `#${id}`);
      ax[id] = snapshot.found ? { role: snapshot.node.role, name: snapshot.node.name } : null;
    }
    await page.evaluate(`window.__probe.ax = ${JSON.stringify(ax)}; true`);
  },

  "compose-stale": async (page) => {
    await page.post(composeTarget);
    await page.wait(80);
    await page.post({ type: "staleTarget", message: "目标 commit 已变化，建议重新打开。" });
    await page.wait(80);
  },
};

// ---------------------------------------------------------------- driver

/**
 * The semantic bucket a text node belongs to. The point of the split is that a
 * single failure number is not actionable: an 8px author initial, a drag glyph
 * and a disabled menu label have different rules and different owners.
 *
 * Criteria (each one is a DOM fact, not a guess about intent):
 *   - disabled: the nearest control-like ancestor has `disabled`/
 *     `aria-disabled="true"`/`.disabled`, or the painted cursor is
 *     `not-allowed`. Reported separately under the project's own policy;
 *     WCAG 1.4.3 exempts inactive controls, so it is not part of the AA count.
 *   - functional-glyph: a control the user operates, not decoration. `draggable`,
 *     a `grab`/`grabbing`/`move` cursor, or the known `.grip`/`.dir-arrow`
 *     handles qualify even when the host marks the glyph `aria-hidden`; the
 *     pointer target is the drag affordance. Judged at 3:1 and never exempted.
 *   - file-state: a status letter (`M`/`U`/`D`/`A`/`R`) is text the user reads,
 *     not a glyph. It is judged at the text threshold even though it is one
 *     character and has an `aria-label`/`title`: those names are not visible
 *     to a low-vision user looking at the letter.
 *   - aria-hidden text: a node or ancestor is `aria-hidden="true"` or carries
 *     `role="presentation"`/`role="none"` but still has visible text. It is
 *     judged as static text (never silently treated as decoration) and counted
 *     separately as a `visible-aria-hidden` accessibility warning.
 *   - decorative: an aria-hidden/presentation node with no visible text. It is
 *     excluded from the AA verdict. Any functional node that is intentionally
 *     excluded must be printed explicitly in the summary.
 *   - non-text: a true glyph, icon or dot. Judged at 3:1. A node is a glyph
 *     when it has at most two code points, is not CJK, and is either
 *     `role="img"`, purely non-alphanumeric, or a compact (<=26x22) box whose
 *     accessible name/title differs from the glyph it shows.
 *   - interactive-text: text inside a link, button, menu item, option, tab,
 *     checkbox/radio/switch, combobox or tree item.
 *   - static-text: every other visible text node.
 *
 * There is deliberately no "unclassified" bucket. The probe only collects
 * elements with their own non-empty text, and every such element falls into
 * one of the rules above, so a fallback would be dead code that manufactures a
 * meaningless completeness claim. If a future probe collects nodes without
 * text, it must add a real residual bucket here.
 */
function classifyAuditEntry(entry) {
  const text = typeof entry.text === "string" ? entry.text.trim() : "";
  // Labels also carry the class (`span.file-state.file-state-delete`), so old
  // audit JSON and a direct classifier call work even without `className`.
  const classes = `${entry.className || ""} ${entry.label || ""}`.split(/[\s.]+/).filter(Boolean);
  let points = 0;
  for (const _ of text) points++;
  const symbolOnly = points > 0 && !/[\p{L}\p{N}\s]/u.test(text);
  if (entry.disabled) return "disabled";
  // Cursor is inherited, so `grabbing` also appears on the subject/meta text
  // while a row is dragged. Only a glyph-shaped cursor target (⋮⋮, ↔, …) is a
  // functional handle; the row's prose remains text.
  const dragCursor = /(?:^| )(?:grab|grabbing|move)(?: |$)/i.test(String(entry.cursor || ""));
  const functional = classes.includes("grip")
    || classes.includes("dir-arrow")
    || entry.draggable
    || (dragCursor && symbolOnly);
  if (functional) return "functional-glyph";
  if (classes.some((name) => name === "file-state" || name.startsWith("file-state-"))) {
    return entry.interactive ? "interactive-text" : "static-text";
  }
  // `aria-hidden` is not a synonym for decorative. Visible explanatory copy
  // (the pending-boundary line, the empty-search hint) is read on screen and
  // must still meet the text threshold; the summary counts it separately as an
  // accessibility warning instead of dropping it into the excluded bucket.
  if (entry.ariaHidden || entry.presentation) return text ? "static-text" : "decorative";
  const cjk = /[㐀-鿿豈-﫿]/.test(text);
  const compact = entry.width <= 26 && entry.height <= 22;
  const named = Boolean(
    (entry.ariaLabel && entry.ariaLabel !== text) || (entry.title && entry.title !== text)
  );
  const glyph = points > 0 && points <= 2 && !cjk && (entry.role === "img" || symbolOnly || (compact && named));
  if (entry.role === "img" || glyph) return "non-text";
  if (entry.interactive) return "interactive-text";
  return "static-text";
}

const AUDIT_CATEGORIES = [
  "interactive-text",
  "static-text",
  "non-text",
  "functional-glyph",
  "disabled",
  "decorative",
];

/**
 * In-page metrics probe. A screenshot shows that contrast looks wrong; this
 * says by how much, which is what a review report has to cite. Contrast is
 * computed against the composited painted stack, because the stylesheet paints
 * backgrounds on several layers (row, section, panel) and group opacity dims
 * both the text and the group's own fill.
 */
const AUDIT_PROBE = `(() => {
  const M = (${auditColorMath.toString()})();
  const classifyAuditEntry = ${classifyAuditEntry.toString()};
  const controlSelector = [
    "button", "input", "select", "textarea", "a", "summary", "label[for]",
    '[role="button"]', '[role="menuitem"]', '[role="option"]', '[role="tab"]',
    '[role="checkbox"]', '[role="radio"]', '[role="switch"]', '[role="combobox"]',
    '[role="link"]', '[role="treeitem"]',
  ].join(", ");
  const label = (el) => {
    if (el.id) return "#" + el.id;
    const cls = (el.className || "").toString().split(/\\s+/).filter(Boolean).slice(0, 2).join(".");
    return el.tagName.toLowerCase() + (cls ? "." + cls : "");
  };
  const found = [];
  let hidden = 0;
  for (const el of document.querySelectorAll("body *")) {
    if (el.closest(".hidden, .sr-only")) continue;
    const own = [...el.childNodes].filter((n) => n.nodeType === 3).map((n) => n.textContent.trim()).join(" ").trim();
    if (!own) continue;
    const style = getComputedStyle(el);
    if (style.visibility === "hidden" || style.display === "none") continue;
    const metrics = M.analyzeText(el);
    // A collapsed file-action group sets opacity:0 on an ancestor; its text
    // nodes are still "visible" to querySelectorAll but paint nothing. Counting
    // them as failures drowned the real defects (610 of 621 HC effective
    // failures). Report them as a separate hidden bucket instead.
    if (metrics.opacity === 0) { hidden++; continue; }
    const rect = el.getBoundingClientRect();
    if (!rect.width || !rect.height) continue;
    const role = (el.getAttribute("role") || "").toLowerCase();
    const ariaLabel = el.getAttribute("aria-label") || "";
    const title = el.getAttribute("title") || "";
    // cursor is inherited, so a text node inside a disabled button reports
    // "not-allowed" without needing to reinterpret the disabled palette.
    const disabledHost = el.closest('[disabled], [aria-disabled="true"], .item.disabled');
    let disabled = style.cursor === "not-allowed";
    if (disabledHost) {
      const tag = disabledHost.tagName.toLowerCase();
      const hostRole = (disabledHost.getAttribute("role") || "").toLowerCase();
      disabled = disabled
        || ["button", "input", "select", "textarea", "option"].includes(tag)
        || ["menuitem", "option", "button", "tab", "checkbox", "radio", "switch"].includes(hostRole);
    }
    const facts = {
      label: label(el),
      text: own.slice(0, 40),
      tag: el.tagName.toLowerCase(),
      className: (el.className || "").toString(),
      role,
      ariaLabel,
      title,
      ariaHidden: !!el.closest('[aria-hidden="true"]'),
      presentation: !!el.closest('[role="presentation"], [role="none"]'),
      disabled,
      interactive: !!el.closest(controlSelector),
      // A drag handle can be aria-hidden and still be the only pointer
      // affordance for reordering; the classifier must not call it decor.
      draggable: el.draggable === true || !!el.closest('[draggable="true"]'),
      cursor: style.cursor,
      width: Math.round(rect.width),
      height: Math.round(rect.height),
      fontSize: parseFloat(style.fontSize),
    };
    // A scroll container is asked to clip by the stylesheet; only unrequested
    // overflow is a layout defect, matching the ellipsis exemption below. This
    // deliberately covers every scroll container, including the pre-existing
    // tip-msg box (max-height 26vh; overflow-y:auto), not only the banner that
    // C4 bounded; both are purposeful overflow rather than a clipped label.
    const scrolls = ["auto", "scroll"].includes(style.overflowY) || ["auto", "scroll"].includes(style.overflowX);
    found.push({
      ...facts,
      category: classifyAuditEntry(facts),
      color: style.color,
      background: metrics.background,
      // A declared gradient stop is an approximation; an unparseable
      // background-image keeps the flat fill but is still flagged.
      backgroundApproximate: metrics.backgroundApproximate,
      // Kept in the audit JSON so a reviewer can see how many declared stops
      // fed the advisory value. Zero means the image was unparseable.
      backgroundStops: metrics.backgroundStops,
      contrast: metrics.contrast,
      // Foreground alpha after every ancestor opacity; 1 means no opacity group
      // sits between this text node and the surface it is painted on.
      effectiveOpacity: metrics.opacity,
      effectiveContrast: metrics.effectiveContrast,
      left: Math.round(rect.left),
      right: Math.round(rect.right),
      // The icon box is sized by the stylesheet and the glyph is sized by the
      // font, so "does it fit" is scrollWidth vs clientWidth, not rect.width.
      clientWidth: el.clientWidth,
      scrollWidth: el.scrollWidth,
      // Ellipsised text is a deliberate truncation, not a layout defect; only
      // report clipping where the stylesheet did not ask for it.
      clipped: !scrolls && style.textOverflow !== "ellipsis" && (el.scrollWidth > el.clientWidth + 1 || el.scrollHeight > el.clientHeight + 1),
      // A child wider than the panel is fine when an ancestor clips it (that is
      // how the branch context line ellipsises); only unclipped overflow matters.
      overflowsViewport: (rect.right > window.innerWidth + 0.5 || rect.left < -0.5) && !(() => {
        let node = el.parentElement;
        while (node) {
          const overflow = getComputedStyle(node).overflowX;
          if (overflow !== "visible") return true;
          node = node.parentElement;
        }
        return false;
      })(),
    });
  }
  return { elements: found, hidden };
})()`;

/**
 * State probe for the pointer scenarios. The audit says what colour a text node
 * ended up with; this says *why* — which menu item the browser considers
 * hovered, whether the programmatic focus is painting a keyboard focus ring,
 * and whether any row was selected as a side effect of opening the menu.
 */
const INTERACTION_PROBE = `(() => {
  const describe = (el) => {
    if (!el) return null;
    const cls = (el.className || "").toString().split(/\\s+/).filter(Boolean).slice(0, 2).join(".");
    return el.id ? "#" + el.id : el.tagName.toLowerCase() + (cls ? "." + cls : "");
  };
  const active = document.activeElement;
  const items = [...document.querySelectorAll("#menu .item")].map((el) => {
    const style = getComputedStyle(el);
    return {
      text: el.textContent.trim().slice(0, 24),
      hovered: el.matches(":hover"),
      focusVisible: el.matches(":focus-visible"),
      painted: style.backgroundColor !== "rgba(0, 0, 0, 0)",
      color: style.color,
      backgroundColor: style.backgroundColor,
    };
  });
  const rows = [...document.querySelectorAll(".commit")];
  const menuEl = document.getElementById("menu");
  const menuRect = menuEl && !menuEl.classList.contains("hidden") ? menuEl.getBoundingClientRect() : null;
  // The audit above measures text contrast; a focus ring is not a text node, so
  // the focus scenarios need the outline geometry and both of its backgrounds:
  // the button it surrounds (C3's "same colour as the fill") and the surface it
  // is painted onto (what the keyboard user actually sees).
  const parse = (value) => {
    const m = value.match(/rgba?\\(([^)]+)\\)/);
    if (!m) return null;
    const parts = m[1].split(",").map((p) => parseFloat(p.trim()));
    return { r: parts[0], g: parts[1], b: parts[2], a: parts.length > 3 ? parts[3] : 1 };
  };
  const channel = (v) => { const s = v / 255; return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4); };
  const lum = (c) => 0.2126 * channel(c.r) + 0.7152 * channel(c.g) + 0.0722 * channel(c.b);
  const ratio = (a, b) => { const l1 = lum(a), l2 = lum(b); return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05); };
  const background = (el) => {
    const layers = [];
    for (let node = el; node && node.nodeType === 1; node = node.parentElement) {
      const bg = parse(getComputedStyle(node).backgroundColor);
      if (!bg || bg.a === 0) continue;
      if (bg.a >= 1) {
        let base = bg;
        for (let i = layers.length - 1; i >= 0; i--) {
          const top = layers[i];
          base = { r: top.r * top.a + base.r * (1 - top.a), g: top.g * top.a + base.g * (1 - top.a), b: top.b * top.a + base.b * (1 - top.a), a: 1 };
        }
        return base;
      }
      layers.push(bg);
    }
    return { r: 255, g: 255, b: 255, a: 1 };
  };
  const rgb = (c) => "rgb(" + Math.round(c.r) + ", " + Math.round(c.g) + ", " + Math.round(c.b) + ")";
  const activeOutline = (() => {
    if (!active || active === document.body) return null;
    const style = getComputedStyle(active);
    const rect = active.getBoundingClientRect();
    const width = parseFloat(style.outlineWidth) || 0;
    const offset = parseFloat(style.outlineOffset) || 0;
    const box = { left: rect.left - offset - width, top: rect.top - offset - width, right: rect.right + offset + width, bottom: rect.bottom + offset + width };
    const clippedBy = [];
    for (let node = active.parentElement; node; node = node.parentElement) {
      const s = getComputedStyle(node);
      if (s.overflowX === "visible" && s.overflowY === "visible") continue;
      const b = node.getBoundingClientRect();
      if (box.left < b.left - 0.5 || box.right > b.right + 0.5 || box.top < b.top - 0.5 || box.bottom > b.bottom + 0.5) clippedBy.push(describe(node));
    }
    const color = parse(style.outlineColor);
    const inside = background(active);
    const outside = background(active.parentElement);
    return {
      selector: describe(active),
      className: (active.className || "").toString(),
      focusVisible: active.matches(":focus-visible"),
      outlineStyle: style.outlineStyle,
      outlineWidth: width,
      outlineOffset: offset,
      outlineColor: style.outlineColor,
      background: style.backgroundColor,
      insideBackground: rgb(inside),
      outsideBackground: rgb(outside),
      contrastInside: color ? Number(ratio(color, inside).toFixed(2)) : null,
      contrastOutside: color ? Number(ratio(color, outside).toFixed(2)) : null,
      box: { left: Math.round(box.left), top: Math.round(box.top), right: Math.round(box.right), bottom: Math.round(box.bottom) },
      clippedBy,
    };
  })();
  const search = document.querySelector(".commit-search");
  // Chromium answers getComputedStyle(input, "::-webkit-search-cancel-button")
  // with the UA defaults no matter what the author sheet says, so a computed
  // style cannot prove the native affordance is hidden. Read the author rules
  // instead and check that their selector (pseudo-element stripped) matches.
  const cancelRules = [];
  if (search) {
    for (const sheet of document.styleSheets) {
      let rules;
      try { rules = [...sheet.cssRules]; } catch { continue; }
      for (const rule of rules) {
        if (!rule.selectorText || !rule.selectorText.includes("::-webkit-search-cancel-button")) continue;
        const bases = rule.selectorText.split(",").map((part) => part.replace(/::[\\w-]+/g, "").trim()).filter(Boolean);
        let matches = false;
        try { matches = bases.some((base) => search.matches(base)); } catch { /* :host() etc. */ }
        if (matches) cancelRules.push({ selector: rule.selectorText, display: rule.style.display, appearance: rule.style.webkitAppearance || rule.style.appearance });
      }
    }
  }
  const searchRect = search ? search.getBoundingClientRect() : null;
  const clear = document.querySelector(".list-controls .btn");
  return {
    searchBox: search ? {
      type: search.type,
      rect: searchRect && { left: Math.round(searchRect.left), top: Math.round(searchRect.top), width: Math.round(searchRect.width), height: Math.round(searchRect.height) },
      cancelRules,
      clearTabbable: document.body.dataset.harnessClearTabbable === "true",
      clearButton: clear ? { text: clear.textContent.trim(), tabIndex: clear.tabIndex, disabled: clear.disabled, focusVisible: clear.matches(":focus-visible") } : null,
    } : null,
    activeOutline,
    activeElement: describe(active),
    activeFocusVisible: !!active && active.matches(":focus-visible"),
    selectionForegroundToken: getComputedStyle(document.documentElement).getPropertyValue("--vscode-menu-selectionForeground").trim(),
    menuOpen: !!menuRect,
    menuRect: menuRect && { left: Math.round(menuRect.left), width: Math.round(menuRect.width), right: Math.round(menuRect.right) },
    menuItems: items,
    highlightedMenuItems: items.filter((item) => item.hovered || item.focusVisible || item.painted).map((item) => item.text),
    selectedRows: rows.filter((row) => row.classList.contains("selected")).length,
  };
})()`;

/**
 * Geometry probe for the fault-tolerance scenarios. C4 is a question about the
 * viewport, not about colour: how tall the banner gets, where the list starts,
 * and whether the banner's actions can still be brought on screen. The banner
 * is scrolled to both ends during the probe and restored, so the screenshot
 * still shows the top of a long error.
 */
const LAYOUT_PROBE = `(() => {
  const rect = (el) => {
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { top: Math.round(r.top), bottom: Math.round(r.bottom), left: Math.round(r.left), right: Math.round(r.right), width: Math.round(r.width), height: Math.round(r.height) };
  };
  const viewport = { width: window.innerWidth, height: window.innerHeight };
  const banner = document.getElementById("banner");
  const list = document.getElementById("list");
  const visible = banner && !banner.classList.contains("hidden");
  const body = visible ? banner.querySelector(".banner-body") : null;
  const actions = visible ? [...banner.querySelectorAll(".banner-actions .btn, .edit-actions .btn")] : [];
  const contains = (outer, box) => !!box && box.top >= outer.top - 0.5 && box.bottom <= outer.bottom + 0.5 && box.left >= outer.left - 0.5 && box.right <= outer.right + 0.5;
  const actionState = () => {
    const bannerBox = banner.getBoundingClientRect();
    const style = getComputedStyle(banner);
    // The scrollport is the padding box, so trim the border before intersecting.
    const scrollport = {
      top: bannerBox.top + (parseFloat(style.borderTopWidth) || 0),
      bottom: bannerBox.bottom - (parseFloat(style.borderBottomWidth) || 0),
      left: bannerBox.left + (parseFloat(style.borderLeftWidth) || 0),
      right: bannerBox.right - (parseFloat(style.borderRightWidth) || 0),
    };
    const viewportBox = { top: 0, bottom: viewport.height, left: 0, right: viewport.width };
    return actions.map((button) => {
      const box = rect(button);
      const inScrollport = contains(scrollport, box);
      const inWindow = contains(viewportBox, box);
      return {
        text: button.textContent.trim(),
        rect: box,
        // A button is reachable only when it is fully inside BOTH the banner's
        // scrollport and the window; testing the window alone hid the 7px that
        // the scroll container had clipped at 340x300.
        inScrollport,
        inWindow,
        inViewport: inScrollport && inWindow,
      };
    });
  };
  let atTop = null, atBottom = null;
  if (visible) {
    if (body) body.scrollTop = 0;
    atTop = actionState();
    if (body) body.scrollTop = body.scrollHeight;
    atBottom = actionState();
    if (body) body.scrollTop = 0;
  }
  return {
    viewport,
    banner: visible ? {
      rect: rect(banner),
      scrollHeight: banner.scrollHeight,
      clientHeight: banner.clientHeight,
      scrollTopMax: banner.scrollHeight - banner.clientHeight,
      maxHeight: getComputedStyle(banner).maxHeight,
      overflowY: getComputedStyle(banner).overflowY,
      // The action bar is outside the scroll area; the diagnostic text scrolls
      // in the banner body, so that is the box whose overflow matters.
      body: body ? {
        rect: rect(body),
        scrollHeight: body.scrollHeight,
        clientHeight: body.clientHeight,
        scrollTopMax: body.scrollHeight - body.clientHeight,
        overflowY: getComputedStyle(body).overflowY,
        tabIndex: body.tabIndex,
      } : null,
      footerBackground: banner.querySelector(".banner-footer") ? getComputedStyle(banner.querySelector(".banner-footer")).backgroundColor : null,
      // The list must keep a usable slice of the viewport even with a long error.
      listTop: list ? rect(list).top : null,
      listVisibleHeight: list ? Math.max(0, Math.min(rect(list).bottom, viewport.height) - Math.max(rect(list).top, 0)) : null,
    } : null,
    actionsAtTop: atTop,
    actionsAtBottom: atBottom,
    documentHeight: document.documentElement.scrollHeight,
  };
})()`;

const auditResults = [];
const probeResults = [];

class Cdp {
  constructor(socket) {
    this.socket = socket;
    this.nextId = 1;
    this.pending = new Map();
    socket.onmessage = (event) => {
      const message = JSON.parse(event.data);
      if (message.id && this.pending.has(message.id)) {
        const { resolve, reject } = this.pending.get(message.id);
        this.pending.delete(message.id);
        message.error ? reject(new Error(`${message.error.message} (${message.error.code})`)) : resolve(message.result);
      }
    };
  }

  send(method, params = {}) {
    const id = this.nextId++;
    this.socket.send(JSON.stringify({ id, method, params }));
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      setTimeout(() => this.pending.has(id) && (this.pending.delete(id), reject(new Error(`${method} timed out`))), 15000);
    });
  }

  async evaluate(expression) {
    const result = await this.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description || "evaluate failed");
    return result.result?.value;
  }

  wait(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  render(state) {
    return this.evaluate(`window.postMessage(${JSON.stringify(state)}, "*"), true`);
  }

  /** Push a host->webview message, the same shape `window.postMessage` delivers. */
  post(message) {
    return this.evaluate(`window.postMessage(${JSON.stringify(message)}, "*"), true`);
  }

  /**
   * Rows are recreated on every render, so every interaction re-queries them by
   * hash instead of holding a node reference across a `render()`.
   */
  rowRect(index) {
    return this.evaluate(`(() => {
      const row = document.querySelectorAll(".commit")[${index}];
      if (!row) return null;
      const r = row.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2, top: r.top, height: r.height, left: r.left };
    })()`);
  }

  async clickRow(index, { ctrl = false } = {}) {
    const rect = await this.rowRect(index);
    if (!rect) throw new Error(`row ${index} missing`);
    await this.evaluate(`(() => {
      const row = document.querySelectorAll(".commit")[${index}];
      row.dispatchEvent(new MouseEvent("click", { bubbles: true, clientX: ${rect.x}, clientY: ${rect.y}, ctrlKey: ${ctrl} }));
    })()`);
  }

  async contextMenuRow(index) {
    const rect = await this.rowRect(index);
    if (!rect) throw new Error(`row ${index} missing`);
    await this.evaluate(`(() => {
      const row = document.querySelectorAll(".commit")[${index}];
      row.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: ${rect.x}, clientY: ${rect.y} }));
    })()`);
  }

  async hoverRow(index) {
    const rect = await this.rowRect(index);
    if (!rect) throw new Error(`row ${index} missing`);
    await this.evaluate(`(() => {
      const row = document.querySelectorAll(".commit")[${index}];
      row.dispatchEvent(new MouseEvent("mouseenter", { bubbles: true, clientX: ${rect.x}, clientY: ${rect.y} }));
    })()`);
  }

  /**
   * One real Tab key press. `Input.dispatchKeyEvent` is trusted input, so the
   * browser runs its default focus traversal and marks the newly focused
   * element as keyboard-focused (`:focus-visible`). A synthetic `keydown` or a
   * programmatic `focus()` does not necessarily do either.
   */
  async pressTab({ shift = false } = {}) {
    const key = { key: "Tab", code: "Tab", windowsVirtualKeyCode: 9, nativeVirtualKeyCode: 9, modifiers: shift ? 8 : 0 };
    await this.send("Input.dispatchKeyEvent", { type: "keyDown", ...key });
    await this.send("Input.dispatchKeyEvent", { type: "keyUp", ...key });
  }

  /**
   * Press Tab until `selector` is the active element. `after` is an optional JS
   * expression yielding an element to focus first, which turns a long DOM walk
   * into one key press; the Tab itself still has to be the event that moves
   * focus, so the target really matches `:focus-visible`.
   */
  async tabTo(selector, { after = null, max = 160, shift = false } = {}) {
    if (after) {
      const found = await this.evaluate(`(() => { const el = (${after}); if (!el) return false; el.focus(); return true; })()`);
      if (!found) throw new Error(`focus start ${after} missing`);
    }
    for (let i = 0; i < max; i++) {
      await this.pressTab({ shift });
      if (await this.evaluate(`document.activeElement?.matches(${JSON.stringify(selector)}) === true`)) {
        await this.evaluate(`(() => { const el = document.activeElement; el.scrollIntoView({ block: "nearest" }); return true; })()`);
        return;
      }
    }
    throw new Error(`Tab never reached ${selector} within ${max} presses`);
  }

  /**
   * Move the hardware pointer. `mouseMoved` is what makes `:hover` match;
   * dispatching a synthetic `mouseenter` from the page does not, because the
   * cascade only consults the browser's internal hover chain.
   */
  mouseMove(x, y) {
    return this.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y, button: "none", buttons: 0 });
  }

  /** A full press/release pair with a real button, so the browser derives `click` and `contextmenu`. */
  async mouseClick(x, y, { button = "left", clickCount = 1 } = {}) {
    const buttons = button === "right" ? 2 : 1;
    await this.send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button, buttons, clickCount });
    await this.send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button, buttons: 0, clickCount });
  }

  async rightClickRow(index) {
    const rect = await this.rowRect(index);
    if (!rect) throw new Error(`row ${index} missing`);
    await this.mouseClick(rect.x, rect.y, { button: "right" });
  }

  /**
   * Aim at a menu item after the menu is on screen. `kind` is "shortcut" for
   * the only item that carries a `kbd`, or "danger" for the destructive item.
   */
  async mouseMoveToMenuItem(kind) {
    const rect = await this.evaluate(`(() => {
      const items = [...document.querySelectorAll("#menu .item")];
      const item = ${kind === "danger"
        ? `items.find((el) => el.classList.contains("danger"))`
        : `items.find((el) => el.querySelector("kbd"))`};
      if (!item) return null;
      const r = item.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2, text: item.textContent.trim() };
    })()`);
    if (!rect) throw new Error(`no menu item matching ${kind}`);
    await this.mouseMove(rect.x, rect.y);
    return rect;
  }

  /** Press the grip of `from`, then move onto `to` so the drop marker paints. */
  async dragGrip(from, to) {
    const start = await this.evaluate(`(() => {
      const grip = document.querySelectorAll(".commit")[${from}]?.querySelector(".grip");
      if (!grip) return null;
      const r = grip.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    })()`);
    const target = await this.rowRect(to);
    if (!start || !target) throw new Error("drag endpoints missing");
    const pointer = (type, x, y) => `(() => {
      const el = document.elementFromPoint(${x}, ${y})?.closest(".commit")?.querySelector(".grip") || document.querySelectorAll(".commit")[${from}]?.querySelector(".grip");
      el.dispatchEvent(new PointerEvent("${type}", { bubbles: true, cancelable: true, pointerId: 1, pointerType: "mouse", isPrimary: true, clientX: ${x}, clientY: ${y}, buttons: 1 }));
    })()`;
    await this.evaluate(pointer("pointerdown", start.x, start.y));
    await this.evaluate(pointer("pointermove", target.x, target.top + target.height * 0.75));
    await this.evaluate(pointer("pointermove", target.x, target.top + target.height * 0.75));
  }

  async typeSearch(text) {
    await this.evaluate(`(() => {
      const input = document.querySelector(".commit-search");
      input.focus();
      input.value = ${JSON.stringify(text)};
      input.dispatchEvent(new Event("input", { bubbles: true }));
    })()`);
  }
}

// ---------------------------------------------------------------- chrome

function findChrome() {
  const candidates = [
    process.env.CHROME_PATH,
    "C:/Program Files/Google/Chrome/Application/chrome.exe",
    "C:/Program Files (x86)/Google/Chrome/Application/chrome.exe",
    path.join(process.env.LOCALAPPDATA || "", "Google/Chrome/Application/chrome.exe"),
    "/usr/bin/google-chrome",
  ].filter(Boolean);
  const found = candidates.find((p) => fs.existsSync(p));
  if (!found) throw new Error("Chrome not found; set CHROME_PATH");
  return found;
}

async function launchChrome(port, profile, url) {
  // The previous instance may still be releasing its profile when the next
  // theme starts; a stale directory is harmless, so failing to delete is not fatal.
  try { fs.rmSync(profile, { recursive: true, force: true }); } catch { /* chrome still exiting */ }
  const child = spawn(findChrome(), [
    "--headless=new",
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${profile}`,
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-gpu",
    "--hide-scrollbars",
    url,
  ], { stdio: "ignore" });
  // `/json/version` is the browser endpoint, which has no `Page` domain. The
  // page target's own socket is the one that can navigate and screenshot.
  for (let attempt = 0; attempt < 100; attempt++) {
    try {
      const targets = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
      const page = targets.find((target) => target.type === "page" && target.webSocketDebuggerUrl);
      if (page) return { child, webSocketDebuggerUrl: page.webSocketDebuggerUrl };
    } catch {
      // Chrome has not opened the port yet.
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  child.kill();
  throw new Error("Chrome did not expose a page target");
}

// ---------------------------------------------------------------- server

/**
 * Serve the three real assets plus one wrapper document. The wrapper adds the
 * `acquireVsCodeApi` stub before `main.js` runs and deliberately carries no CSP:
 * this is a local render harness, not the webview.
 */
/** The host stub has to be defined before either webview's own script runs. */
const HOST_STUB = `<script>
  window.__hostMessages = [];
  window.acquireVsCodeApi = () => ({
    postMessage: (message) => { window.__hostMessages.push(message); },
    getState: () => window.__savedState,
    setState: (value) => { window.__savedState = value; },
  });
</script>`;

function bodyThemeClass(themeName) {
  const kind = themeKind(themeName);
  // VS Code adds the active theme class to the webview document. High Contrast
  // does not add `vscode-dark` / `vscode-light`; HC Light additionally carries
  // `vscode-high-contrast` alongside its own `vscode-high-contrast-light`.
  if (kind === "hcDark") return "vscode-high-contrast";
  if (kind === "hcLight") return "vscode-high-contrast vscode-high-contrast-light";
  return kind === "dark" ? "vscode-dark" : "vscode-light";
}

function buildDocument(markup, theme, themeName) {
  const variables = Object.entries(theme).map(([k, v]) => `${k}: ${v};`).join("\n");
  const bodyClass = ` class="${bodyThemeClass(themeName)}"`;
  if (surface === "compose") {
    // The panel ships its styles and controller inline; the variables have to be
    // declared before them so `var(--vscode-*)` resolves during first paint.
    return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<style>:root{${variables}}</style>
<style>${markup.style}</style>${HOST_STUB}</head><body${bodyClass}>${markup.body}</body></html>`;
  }
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<style>:root{${variables}} html,body{height:100%}</style>
<link rel="stylesheet" href="/style.css"></head><body${bodyClass}>
${HOST_STUB}
${markup.body}
<script src="/main.js"></script>
</body></html>`;
}

function startServer(html, assets) {
  const server = http.createServer((request, response) => {
    if (request.url === "/") {
      response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      response.end(html);
    } else if (assets[request.url]) {
      const [content, type] = assets[request.url];
      response.writeHead(200, { "content-type": `${type}; charset=utf-8` });
      response.end(content);
    } else {
      response.writeHead(404).end();
    }
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve({ server, port: server.address().port })));
}

// ------------------------------------------------------------- audit summary

/**
 * AA thresholds by bucket. Non-text and functional glyphs (controls the user
 * operates) are judged at the graphical-object threshold of 3:1; text at
 * 4.5:1, or 3:1 when it is large (>=24px). Disabled controls and decorative
 * nodes are counted outside the AA verdict; see their summary lines.
 */
function auditThreshold(entry) {
  if (entry.category === "non-text" || entry.category === "functional-glyph") return 3;
  return entry.fontSize >= 24 ? 3 : 4.5;
}

/**
 * What the audit can actually conclude for one node. A gradient background is
 * never a definite pass or fail: the pixel between two stops can be worse than
 * either stop, so it goes to the pixel-review bucket. Disabled controls are
 * excluded by the project's policy (WCAG 1.4.3 inactive-control exemption), and
 * decorations are not content. Everything else is a real AA verdict.
 */
function auditVerdict(entry) {
  if (entry.category === "decorative") return "excluded-decorative";
  if (entry.category === "disabled") return "excluded-disabled-policy";
  if (entry.backgroundApproximate) return "needs-pixel-review";
  return entry.effectiveContrast < auditThreshold(entry) ? "fail" : "pass";
}

function categoryCounts(entries) {
  const counts = {};
  for (const category of AUDIT_CATEGORIES) {
    counts[category] = { total: 0, failRaw: 0, failEffective: 0, notJudged: 0 };
  }
  for (const entry of entries) {
    const bucket = counts[entry.category];
    if (!bucket) throw new Error(`audit entry has unknown category: ${entry.category}`);
    bucket.total += 1;
    if (entry.category === "decorative") continue;
    if (entry.backgroundApproximate) {
      bucket.notJudged += 1;
      continue;
    }
    if (entry.contrast < auditThreshold(entry)) bucket.failRaw += 1;
    if (entry.effectiveContrast < auditThreshold(entry)) bucket.failEffective += 1;
  }
  return counts;
}

/** Total and failure counts for a subset of definite (non-approximate) entries. */
function bucketCounts(entries) {
  return {
    total: entries.length,
    failRaw: entries.filter((element) => element.contrast < auditThreshold(element)).length,
    failEffective: entries.filter((element) => element.effectiveContrast < auditThreshold(element)).length,
  };
}

/**
 * Approximate backgrounds are not judged at all. A stop value can be useful for
 * a reviewer, but it is only the least readable DECLARED stop: Chromium may
 * interpolate a worse pixel between two stops, so it must never be presented as
 * a verdict or a below-threshold count.
 */
function approximateCounts(entries) {
  return {
    total: entries.length,
    worstStopContrast: entries.length
      ? Math.min(...entries.map((element) => element.effectiveContrast))
      : null,
  };
}

/**
 * Aggregate audit.json into the numbers a review quotes. Exported so the
 * classification, thresholds and gradient counter are tested without a browser.
 *
 * Text (4.5:1), non-text/functional (3:1) and disabled (project policy, not AA)
 * are separate numbers on purpose; one combined AA failure total would mix two
 * thresholds and imply that functional glyph failures are unreadable body copy.
 *
 * `expectedThemes` must be the themes the invocation asked for. When one is
 * missing the summary says so explicitly and the aggregate line is labelled
 * partial; a failed theme must never leave a complete-looking four-theme table.
 */
function summarizeAudit(auditResults, expectedThemes = []) {
  const all = auditResults.flatMap((shot) =>
    shot.elements.map((element) => ({
      ...element,
      category: element.category || classifyAuditEntry(element),
      theme: shot.theme,
      scenario: shot.scenario,
    }))
  );
  const approximate = all.filter((element) => element.backgroundApproximate);
  const needsPixelReview = approximate.filter((element) => element.category !== "decorative");
  const decorative = all.filter((element) => element.category === "decorative");
  const disabledEntries = all.filter(
    (element) => element.category === "disabled" && !element.backgroundApproximate
  );
  // Approximate-background nodes are not definite judgments, and disabled nodes
  // are reported under the project's own policy; neither belongs in AA totals.
  const definite = all.filter(
    (element) => element.category !== "decorative"
      && element.category !== "disabled"
      && !element.backgroundApproximate
  );
  const textEntries = definite.filter(
    (element) => element.category === "interactive-text" || element.category === "static-text"
  );
  const nonTextEntries = definite.filter(
    (element) => element.category === "non-text" || element.category === "functional-glyph"
  );
  const visibleAriaHidden = (entries) => entries.filter(
    (element) => element.category === "static-text"
      && (element.ariaHidden || element.presentation)
      && typeof element.text === "string"
      && element.text.trim() !== ""
  ).length;
  const clipped = all.filter((element) => element.clipped);
  const overflowing = all.filter((element) => element.overflowsViewport);
  const hidden = auditResults.reduce((total, shot) => total + (shot.hidden || 0), 0);
  const themes = {};
  for (const theme of [...new Set(auditResults.map((shot) => shot.theme))]) {
    const shots = auditResults.filter((shot) => shot.theme === theme);
    const entries = all.filter((element) => element.theme === theme);
    const review = needsPixelReview.filter((element) => element.theme === theme);
    themes[theme] = {
      total: entries.length,
      hidden: shots.reduce((total, shot) => total + (shot.hidden || 0), 0),
      text: bucketCounts(textEntries.filter((element) => element.theme === theme)),
      nonText: bucketCounts(nonTextEntries.filter((element) => element.theme === theme)),
      approximate: approximate.filter((element) => element.theme === theme).length,
      needsPixelReview: approximateCounts(review),
      disabled: bucketCounts(disabledEntries.filter((element) => element.theme === theme)),
      visibleAriaHidden: visibleAriaHidden(entries),
      categories: categoryCounts(entries),
    };
  }
  const presentThemes = Object.keys(themes);
  const missingThemes = expectedThemes.filter((theme) => !themes[theme] || themes[theme].total === 0);
  return {
    total: all.length,
    all,
    text: bucketCounts(textEntries),
    nonText: bucketCounts(nonTextEntries),
    approximate,
    needsPixelReview: approximateCounts(needsPixelReview),
    disabled: bucketCounts(disabledEntries),
    visibleAriaHidden: visibleAriaHidden(all),
    decorativeTotal: decorative.length,
    clipped,
    overflowing,
    hidden,
    presentThemes,
    missingThemes,
    complete: missingThemes.length === 0,
    categories: categoryCounts(all),
    themes,
  };
}

/** One line per theme: semantic bucket totals with the matching threshold. */
function categorySummaryLine(counts) {
  return AUDIT_CATEGORIES.map((category) => {
    const bucket = counts[category];
    if (category === "decorative") return `${category} ${bucket.total} (excluded)`;
    if (category === "disabled") {
      let suffix = ` (${bucket.failEffective} fail policy; outside AA)`;
      if (bucket.notJudged) suffix += ` (${bucket.notJudged} not judged)`;
      return `${category} ${bucket.total}${suffix}`;
    }
    const threshold = category === "non-text" || category === "functional-glyph" ? "< 3" : "< 4.5";
    let suffix = ` (${bucket.failEffective} ${threshold})`;
    if (bucket.notJudged) suffix += ` (${bucket.notJudged} not judged)`;
    return `${category} ${bucket.total}${suffix}`;
  }).join(" · ");
}

/**
 * The canonical printed summary. Kept as a pure formatter so a test can assert
 * that approximate backgrounds never acquire a definite "0 below" verdict.
 */
function formatAuditSummary(summary) {
  const scope = summary.missingThemes.length
    ? `partial (${summary.presentThemes.join(", ")})`
    : "all themes";
  const lines = [];
  if (summary.missingThemes.length) {
    lines.push(`AUDIT INCOMPLETE — no data for: ${summary.missingThemes.join(", ")}. The aggregate below covers only ${summary.presentThemes.join(", ")} and is NOT a complete four-theme result.`);
  }
  lines.push(`Audit ${scope}: ${summary.total} visible nodes (text, glyphs and controls) · ${summary.hidden} hidden (opacity:0) skipped · ${summary.clipped.length} clipped · ${summary.overflowing.length} overflowing the panel`);
  lines.push(`  text < 4.5: ${summary.text.failEffective} (opacity-adjusted; raw ${summary.text.failRaw}) · non-text/functional < 3: ${summary.nonText.failEffective} (raw ${summary.nonText.failRaw}) · disabled policy: ${summary.disabled.failEffective} (raw ${summary.disabled.failRaw}; outside AA)`);
  const worstStop = summary.needsPixelReview.worstStopContrast === null
    ? "n/a"
    : summary.needsPixelReview.worstStopContrast.toFixed(2);
  const reviewNoun = summary.needsPixelReview.total === 1 ? "node" : "nodes";
  lines.push(`  needs pixel review: ${summary.needsPixelReview.total} ${reviewNoun} not judged (approximate background); worst stop contrast ${worstStop} (advisory, not a verdict)`);
  lines.push(`  visible-aria-hidden: ${summary.visibleAriaHidden} aria-hidden/presentation text nodes judged as text (accessibility warning, not excluded)`);
  lines.push(`  excluded: ${summary.decorativeTotal} decorative (no visible text) · ${summary.disabled.total} disabled controls (project policy; WCAG 1.4.3 inactive-control exemption)`);
  lines.push(`  ${scope}: ${categorySummaryLine(summary.categories)}`);
  for (const [themeName, theme] of Object.entries(summary.themes)) {
    const advisory = theme.needsPixelReview.worstStopContrast === null
      ? "n/a"
      : theme.needsPixelReview.worstStopContrast.toFixed(2);
    lines.push(`${themeName}: ${theme.total} visible · text < 4.5: ${theme.text.failEffective} · non-text/functional < 3: ${theme.nonText.failEffective} · disabled policy: ${theme.disabled.failEffective} · not judged (approx): ${theme.needsPixelReview.total} · visible-aria-hidden: ${theme.visibleAriaHidden} · hidden ${theme.hidden}`);
    lines.push(`  worst stop contrast ${advisory} (advisory, not a verdict) · ${categorySummaryLine(theme.categories)}`);
  }
  lines.push("Contrast verdicts read effectiveContrast (ancestor opacity included). Approximate backgrounds are never a pass or a fail; their stop value is advisory only.");
  return lines.join("\n");
}

// ---------------------------------------------------------------- main

async function renderTheme(themeName, chromePort, profile, defaults) {
  const isCompose = surface === "compose";
  const theme = themeVariables(themeName, defaults);
  const markup = isCompose ? readComposeDocument() : { body: readWebviewBody() };
  const missing = unresolvedTokens(theme, isCompose ? markup.style : null);
  if (missing.length) console.warn(`  ! ${themeName}: unresolved ${missing.join(", ")} — those fall back to the CSS defaults`);
  const assets = isCompose ? {} : {
    "/style.css": [fs.readFileSync(path.join(root, "media/style.css")), "text/css"],
    "/main.js": [fs.readFileSync(path.join(root, "media/main.js")), "text/javascript"],
  };
  const { server, port } = await startServer(buildDocument(markup, theme, themeName), assets);
  const { child, webSocketDebuggerUrl } = await launchChrome(chromePort, profile, `http://127.0.0.1:${port}/`);

  try {
    const socket = new WebSocket(webSocketDebuggerUrl);
    await new Promise((resolve, reject) => Object.assign(socket, { onopen: resolve, onerror: reject }));
    const cdp = new Cdp(socket);
    await cdp.send("Page.enable");
    await cdp.send("Runtime.enable");
    // A sidebar-sized viewport at 2x, so text is judged at the size users see.
    await cdp.send("Emulation.setDeviceMetricsOverride", {
      // The compose panel opens as an editor and gets the editor's width.
      width: isCompose ? 900 : viewportWidth,
      height: isCompose ? 720 : viewportHeight,
      deviceScaleFactor: 2,
      mobile: false,
    });
    await cdp.wait(200);

    for (let attempt = 0; attempt < 100; attempt++) {
      const ready = await cdp.evaluate("Array.isArray(window.__hostMessages) && window.__hostMessages.some((m) => m.type === 'ready')").catch(() => false);
      if (ready) break;
      await cdp.wait(50);
    }

    const activeScenarios = isCompose ? composeScenarios : scenarios;
    const names = Object.keys(activeScenarios).filter((name) => !only.length || only.includes(name));
    for (const name of names) {
      // Reload between scenarios: every scenario starts from a clean document,
      // so one scenario's state or open menu cannot leak into the next.
      await cdp.send("Page.reload");
      await cdp.wait(150);
      for (let attempt = 0; attempt < 100; attempt++) {
        const ready = await cdp.evaluate("Array.isArray(window.__hostMessages) && window.__hostMessages.some((m) => m.type === 'ready')").catch(() => false);
        if (ready) break;
        await cdp.wait(50);
      }
      await activeScenarios[name](cdp);
      await cdp.wait(80);
      // Entrance animations must be finished before anything is measured. The
      // banner fades in over 150ms; sampling mid-fade folds a transient opacity
      // into effectiveContrast and reports a colour the user never sees.
      await cdp.evaluate(`Promise.all(document.getAnimations().map((animation) => animation.finished.catch(() => {}))).then(() => true)`).catch(() => {});
      if (args.includes("--audit")) {
        const audit = await cdp.evaluate(AUDIT_PROBE);
        auditResults.push({ theme: themeName, scenario: name, elements: audit.elements, hidden: audit.hidden, interaction: await cdp.evaluate(INTERACTION_PROBE), layout: await cdp.evaluate(LAYOUT_PROBE) });
      }
      if (args.includes("--probe")) {
        const probe = await cdp.evaluate("window.__probe ?? null").catch(() => null);
        if (probe) {
          probeResults.push({ theme: themeName, scenario: name, probe });
          console.log(`  probe ${name}: ${JSON.stringify(probe)}`);
        }
      }
      if (args.includes("--debug-style") && name === "menu") {
        console.log("  menu-fit:", JSON.stringify(await cdp.evaluate(`(() => {
          const menu = document.getElementById("menu");
          const r = menu.getBoundingClientRect();
          return { innerWidth: window.innerWidth, menuWidth: Math.round(r.width), left: Math.round(r.left), right: Math.round(r.right), overflows: r.right > window.innerWidth };
        })()`)));
      }
      if (args.includes("--debug-style") && name === "list-idle") {
        // A token that fails to resolve makes its declaration invalid at
        // computed-value time, which looks like "the CSS is missing" rather
        // than "the harness forgot a variable". Print the resolved values.
        const probe = await cdp.evaluate(`(() => {
          const root = getComputedStyle(document.documentElement);
          const dot = document.querySelector(".commit .dot");
          const style = getComputedStyle(dot);
          return {
            chartsBlue: root.getPropertyValue("--vscode-charts-blue").trim(),
            editorBackground: root.getPropertyValue("--vscode-editor-background").trim(),
            dotClass: dot.className,
            dotColor: style.color,
            dotBackground: style.backgroundColor,
            dotWidth: style.width,
            bodyBackground: getComputedStyle(document.body).backgroundColor,
            bodyColor: getComputedStyle(document.body).color,
          };
        })()`);
        console.log("  debug:", JSON.stringify(probe));
      }
      const shot = await cdp.send("Page.captureScreenshot", { format: "png", captureBeyondViewport: false });
      const file = path.join(outDir, isCompose ? `compose-${themeName}` : themeName, `${name}.png`);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, Buffer.from(shot.data, "base64"));
      console.log(`  ${path.relative(outDir, file)}`);
    }
    socket.close();
  } finally {
    child.kill();
    server.close();
  }
}

const main = async () => {
  if (!vscodeRoot) throw new Error("VS Code not found; set VSCODE_APP_PATH to its `resources/app` directory");
  fs.mkdirSync(outDir, { recursive: true });
  const defaults = readColorDefaults();
  if (args.includes("--write-fixture")) {
    const fixture = buildTokenFixture(defaults);
    fs.mkdirSync(path.dirname(TOKEN_FIXTURE), { recursive: true });
    fs.writeFileSync(TOKEN_FIXTURE, JSON.stringify(fixture, null, 2) + "\n");
    const tokenCount = Object.keys(fixture.themes[Object.keys(fixture.themes)[0]].tokens).length;

    console.log(`Wrote ${path.relative(root, TOKEN_FIXTURE)} (${tokenCount} tokens x ${Object.keys(fixture.themes).length} themes, source: ${fixture.source.productName} ${fixture.source.version})`);
    return;
  }
  if (args.includes("--tokens")) {
    for (const themeName of themes) {
      const vars = themeVariables(themeName, defaults);
      console.log(JSON.stringify({ theme: themeName, unresolved: unresolvedDetails(vars, defaults, themeName) }, null, 2));
    }
    return;
  }
  for (const [index, themeName] of themes.entries()) {
    console.log(`${themeName}:`);
    // A fixed base port collides when two renders run at once (before/after
    // comparison, or a reviewer's harness next to ours); pick a per-process base.
    await renderTheme(themeName, portBase + index, path.join(outDir, `.chrome-profile-${themeName}`), defaults);
  }
  if (probeResults.length) {
    fs.writeFileSync(path.join(outDir, "probe.json"), JSON.stringify(probeResults, null, 2));
  }
  if (auditResults.length) {
    fs.writeFileSync(path.join(outDir, "audit.json"), JSON.stringify(auditResults, null, 2));
    const summary = summarizeAudit(auditResults, themes);
    console.log(`\n${formatAuditSummary(summary)}`);
  }
  console.log(`\nWrote screenshots to ${outDir}`);
};

export {
  readColorDefaults,
  themeVariables,
  unresolvedDetails,
  unresolvedTokens,
  buildTokenFixture,
  auditColorMath,
  classifyAuditEntry,
  auditThreshold,
  auditVerdict,
  summarizeAudit,
  formatAuditSummary,
  AUDIT_CATEGORIES,
  AUDIT_PROBE,
};

const invokedDirectly = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (invokedDirectly) {
  main().catch((error) => {
    console.error(error.stack || error.message);
    process.exit(1);
  });
}
