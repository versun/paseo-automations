#!/usr/bin/env node
/**
 * Shared zero-dependency architecture, cross-platform UI, dependency,
 * Paseo manifest, and i18n invariant checker.
 *
 * Project-specific options live in scripts/invariants.config.json.
 * Usage:
 *   node ./scripts/check-invariants.mjs
 *   node ./scripts/check-invariants.mjs --only=mobile
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
const CONFIG_PATH = join(ROOT, "scripts/invariants.config.json");
const config = existsSync(CONFIG_PATH)
  ? JSON.parse(readFileSync(CONFIG_PATH, "utf8"))
  : {};

const onlyArg = process.argv.find((arg) => arg.startsWith("--only="));
const ONLY_MODE = onlyArg ? onlyArg.slice("--only=".length) : null;

const WEB_FILES = new Set(config.webFiles ?? ["client/web.ts"]);
const FORBID_HARDCODED_COLORS = config.forbidHardcodedColors ?? true;
const COLOR_IGNORE_FILES = new Set([
  ...WEB_FILES,
  ...(config.colorCheckIgnoreFiles ?? []),
]);
const ALLOWED_RUNTIME_DEPS = Array.isArray(config.allowedRuntimeDeps)
  ? new Set(config.allowedRuntimeDeps)
  : null;
const FORBID_SET_INTERVAL_IN = config.forbidSetIntervalIn ?? [];
const FORBID_DEAD_DOC_REFS = config.forbidDeadDocRefs ?? false;
const CHECK_SCHEMA_PLUGIN_ID = config.checkSchemaPluginId ?? false;
const REQUIRE_EXACT_PKG_NAME_MATCH = config.requireExactPkgNameMatch ?? false;
const ALLOWED_EMPTY_ZH_KEYS = new Set(config.allowedEmptyZhKeys ?? []);
const CHECK_OVERVIEW_NO_INSTALL = config.checkOverviewNoInstallCommands ?? true;

const errors = [];

function fail(category, message) {
  errors.push(`[${category}] ${message}`);
}

function walkFiles(dir, extensions) {
  const results = [];
  if (!existsSync(dir)) return results;
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const stat = statSync(full);
    if (stat.isDirectory()) {
      results.push(...walkFiles(full, extensions));
    } else if (extensions.some((ext) => entry.endsWith(ext))) {
      results.push(full);
    }
  }
  return results.sort();
}

/** Strips // and /* comments while preserving string literals and newlines. */
function stripComments(source) {
  let out = "";
  let i = 0;
  let quote = null;
  while (i < source.length) {
    const ch = source[i];
    const next = source[i + 1];
    if (quote) {
      out += ch;
      if (ch === "\\" && i + 1 < source.length) {
        out += source[i + 1];
        i += 2;
        continue;
      }
      if (ch === quote) quote = null;
      i += 1;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      quote = ch;
      out += ch;
      i += 1;
      continue;
    }
    if (ch === "/" && next === "/") {
      i += 2;
      while (i < source.length && source[i] !== "\n") i += 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < source.length && !(source[i] === "*" && source[i + 1] === "/")) {
        if (source[i] === "\n") out += "\n";
        i += 1;
      }
      i += 2;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

/**
 * Replaces backtick template literal bodies with spaces (preserving newlines)
 * so embedded code snippets inside template strings are not mistaken for
 * real import/export statements.
 */
function stripTemplateLiterals(source) {
  let out = "";
  let i = 0;
  let quote = null;
  while (i < source.length) {
    const ch = source[i];
    if (quote === "`") {
      if (ch === "\\" && i + 1 < source.length) {
        out += source[i + 1] === "\n" ? "\n" : "  ";
        i += 2;
        continue;
      }
      if (ch === "`") {
        quote = null;
        out += "`";
        i += 1;
        continue;
      }
      out += ch === "\n" ? "\n" : " ";
      i += 1;
      continue;
    }
    if (quote) {
      out += ch;
      if (ch === "\\" && i + 1 < source.length) {
        out += source[i + 1];
        i += 2;
        continue;
      }
      if (ch === quote) quote = null;
      i += 1;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      quote = ch;
      out += ch;
      i += 1;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

function extractImportSpecifiers(code) {
  const sanitized = stripTemplateLiterals(code);
  const specs = [];
  const staticRe = /\b(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?["']([^"']+)["']/g;
  const dynamicRe = /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g;
  for (const re of [staticRe, dynamicRe]) {
    let m;
    while ((m = re.exec(sanitized)) !== null) {
      specs.push(m[1]);
    }
  }
  return specs;
}

const LAYER_RULES = [
  {
    name: "shared",
    files: walkFiles(join(ROOT, "shared"), [".ts", ".tsx"]),
    forbidden: [
      { test: (s) => s.startsWith(".") && /(?:^|\/)(?:server|client)(?:\/|$)/.test(s), reason: "shared/ must not import server/ or client/" },
      { test: (s) => s.startsWith("node:"), reason: "shared/ must stay runtime-neutral (no node:* imports)" },
      { test: (s) => s === "react" || s.startsWith("react/") || s === "react-native" || s.startsWith("react-native/"), reason: "shared/ must not import React or React Native" },
      { test: (s) => s.startsWith("@getpaseo/plugin/server") || s.startsWith("@getpaseo/plugin/client") || s === "@getpaseo/client" || s.startsWith("@getpaseo/client/"), reason: "shared/ must not import runtime-specific Paseo SDKs" },
      { test: (s) => s.startsWith("@tanstack/"), reason: "shared/ must not import UI query libraries" },
    ],
  },
  {
    name: "client",
    files: [join(ROOT, "index.client.tsx"), ...walkFiles(join(ROOT, "client"), [".ts", ".tsx"])].filter((f) => existsSync(f)),
    forbidden: [
      { test: (s) => s.startsWith(".") && /(?:^|\/)server(?:\/|$)/.test(s), reason: "client/ must not import server/" },
      { test: (s) => s.startsWith("node:"), reason: "client/ must not import node:* builtins" },
      { test: (s) => s.startsWith("@getpaseo/plugin/server") || s === "@getpaseo/client/node", reason: "client/ must not import server-only Paseo modules" },
    ],
  },
  {
    name: "server",
    files: [join(ROOT, "index.server.ts"), ...walkFiles(join(ROOT, "server"), [".ts", ".tsx"])].filter((f) => existsSync(f)),
    forbidden: [
      { test: (s) => s.startsWith(".") && /(?:^|\/)client(?:\/|$)/.test(s), reason: "server/ must not import client/" },
      { test: (s) => s === "react" || s.startsWith("react/") || s === "react-native" || s.startsWith("react-native/"), reason: "server/ must not import React or React Native" },
      { test: (s) => s.startsWith("@getpaseo/plugin/client") || s.startsWith("@tanstack/"), reason: "server/ must not import client UI modules" },
    ],
  },
];

// ---------------------------------------------------------------------------
// 1. Mobile UI / DOM audit (always runs; also available via --only=mobile)
// ---------------------------------------------------------------------------
const DOM_WEB_RE =
  /\b(?:document|window|localStorage|sessionStorage|navigator)\.|className=|onClick=|<\/?(?:div|span|p|a|button|input|textarea|select|option|form|label|ul|ol|li|h[1-6]|section|article|header|footer|main|nav|aside|table|thead|tbody|tr|td|th|img|svg|path|canvas|video|audio|pre|code|strong|em|br|hr)\b/;
const HARDCODED_COLOR_RE =
  /["'`](?:#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})|rgba?\([^)]+\))["'`]/;

for (const file of LAYER_RULES[1].files) {
  const rel = relative(ROOT, file).replace(/\\/g, "/");
  const code = stripComments(readFileSync(file, "utf8"));
  const lines = code.split("\n");
  for (let idx = 0; idx < lines.length; idx += 1) {
    const line = lines[idx];
    if (!WEB_FILES.has(rel)) {
      const domMatch = DOM_WEB_RE.exec(line);
      if (domMatch) {
        fail("mobile-ui", `${rel}:${idx + 1}: forbidden web/DOM token "${domMatch[0]}"`);
      }
    }
    if (ONLY_MODE !== "mobile" && FORBID_HARDCODED_COLORS && !COLOR_IGNORE_FILES.has(rel)) {
      const colorMatch = HARDCODED_COLOR_RE.exec(line);
      if (colorMatch) {
        fail("theme-colors", `${rel}:${idx + 1}: hardcoded color ${colorMatch[0]} (use theme.colors instead)`);
      }
    }
  }
}

if (ONLY_MODE === "mobile") {
  if (errors.length > 0) {
    console.error(`Mobile audit failed (${errors.length} issue${errors.length === 1 ? "" : "s"}):`);
    for (const err of errors) console.error(`  - ${err}`);
    process.exit(1);
  }
  console.log(`Mobile audit OK (${LAYER_RULES[1].files.length} client files checked, webFiles: [${[...WEB_FILES].join(", ")}]).`);
  process.exit(0);
}

// ---------------------------------------------------------------------------
// 2. Strict 3-layer import boundaries (shared / server / client)
// ---------------------------------------------------------------------------
for (const layer of LAYER_RULES) {
  for (const file of layer.files) {
    const rel = relative(ROOT, file).replace(/\\/g, "/");
    const code = stripComments(readFileSync(file, "utf8"));
    for (const spec of extractImportSpecifiers(code)) {
      for (const rule of layer.forbidden) {
        if (rule.test(spec)) {
          fail("layer-boundary", `${rel}: forbidden import "${spec}" (${rule.reason})`);
        }
      }
    }
  }
}

// ---------------------------------------------------------------------------
// 3. Runtime npm dependencies, lockfile & Paseo build compliance
// ---------------------------------------------------------------------------
const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
const pluginJson = JSON.parse(readFileSync(join(ROOT, "paseo-plugin.json"), "utf8"));
const runtimeDeps = Object.keys(pkg.dependencies ?? {});

if (ALLOWED_RUNTIME_DEPS) {
  for (const dep of runtimeDeps) {
    if (!ALLOWED_RUNTIME_DEPS.has(dep)) {
      fail("dependencies", `unexpected runtime dependency "${dep}" in package.json`);
    }
  }
}

if (runtimeDeps.length > 0) {
  if (!existsSync(join(ROOT, "package-lock.json"))) {
    fail("packaging", "package.json has runtime dependencies but package-lock.json is missing");
  }
  const buildSteps = Array.isArray(pluginJson.build) ? pluginJson.build : [];
  const hasNpmInstallStep = buildSteps.some(
    (cmd) =>
      Array.isArray(cmd) &&
      cmd[0] === "npm" &&
      (cmd[1] === "ci" || cmd[1] === "install"),
  );
  if (!hasNpmInstallStep) {
    fail(
      "packaging",
      `package.json declares ${runtimeDeps.length} runtime dep(s) (${runtimeDeps.join(", ")}) but paseo-plugin.json#build is missing ["npm", "ci", "--omit=dev", "--ignore-scripts"]`,
    );
  }
}

// ---------------------------------------------------------------------------
// 4. Optional setInterval ban in specific files
// ---------------------------------------------------------------------------
for (const relPath of FORBID_SET_INTERVAL_IN) {
  const target = join(ROOT, relPath);
  if (existsSync(target)) {
    const code = stripComments(readFileSync(target, "utf8"));
    if (/\bsetInterval\s*\(/.test(code)) {
      fail("scheduler", `${relPath} must not use setInterval(); use boundary-aligned setTimeout()`);
    }
  }
}

// ---------------------------------------------------------------------------
// 5. Plugin manifest & package.json consistency
// ---------------------------------------------------------------------------
if (!pluginJson.id || typeof pluginJson.id !== "string") {
  fail("manifest", "paseo-plugin.json is missing a string id");
}
if (REQUIRE_EXACT_PKG_NAME_MATCH && pluginJson.id !== pkg.name) {
  fail("manifest", `plugin id mismatch: paseo-plugin.json="${pluginJson.id}" vs package.json="${pkg.name}"`);
}
if (CHECK_SCHEMA_PLUGIN_ID) {
  const schemaPath = join(ROOT, "shared/schema.ts");
  if (!existsSync(schemaPath)) {
    fail("manifest", "checkSchemaPluginId is enabled but shared/schema.ts does not exist");
  } else {
    const schemaCode = readFileSync(schemaPath, "utf8");
    const pluginIdMatch = /export const PLUGIN_ID\s*=\s*["']([^"']+)["']/.exec(schemaCode);
    if (!pluginIdMatch) {
      fail("manifest", "shared/schema.ts missing exported PLUGIN_ID constant");
    } else if (pluginJson.id !== pluginIdMatch[1]) {
      fail("manifest", `plugin id mismatch: paseo-plugin.json="${pluginJson.id}" vs PLUGIN_ID="${pluginIdMatch[1]}"`);
    }
  }
}

function checkManifestAssetPath(fieldName, relPath) {
  if (typeof relPath !== "string" || !relPath.trim()) {
    fail("manifest", `paseo-plugin.json#${fieldName} must be a non-empty string`);
    return;
  }
  if (relPath.includes("..") || relPath.startsWith("/")) {
    fail("manifest", `paseo-plugin.json#${fieldName} ("${relPath}") must stay inside plugin root without ".."`);
    return;
  }
  if (!existsSync(join(ROOT, relPath))) {
    fail("manifest", `paseo-plugin.json#${fieldName} ("${relPath}") does not exist on disk`);
  }
}

if (pluginJson.icon) checkManifestAssetPath("icon", pluginJson.icon);
for (const m of pluginJson.media ?? []) checkManifestAssetPath("media", m);
for (const [lang, tr] of Object.entries(pluginJson.translations ?? {})) {
  if (tr && typeof tr === "object" && Array.isArray(tr.media)) {
    for (const m of tr.media) checkManifestAssetPath(`translations.${lang}.media`, m);
  }
}

for (const entry of pkg.files ?? []) {
  if (!entry.includes("*")) {
    if (!existsSync(join(ROOT, entry))) {
      fail("manifest", `package.json#files entry "${entry}" does not exist on disk`);
    }
    continue;
  }
  const starIndex = entry.indexOf("*");
  const dirPart = entry.slice(0, starIndex).replace(/[^/]*$/, "");
  const pattern = new RegExp(
    "^" +
      entry
        .split("*")
        .map((part) => part.replace(/[.+^${}()|[\]\\]/g, "\\$&"))
        .join("[^/]*") +
      "$",
  );
  const dir = join(ROOT, dirPart || ".");
  const names = existsSync(dir) ? readdirSync(dir) : [];
  const matched = names.some((name) => pattern.test(dirPart + name));
  if (!matched && entry !== "OVERVIEW.*.md") {
    fail("manifest", `package.json#files glob "${entry}" matches no file on disk`);
  }
}

if (CHECK_OVERVIEW_NO_INSTALL) {
  for (const name of readdirSync(ROOT)) {
    if (/^OVERVIEW(?:\.[^.]+)?\.md$/.test(name)) {
      const content = readFileSync(join(ROOT, name), "utf8");
      if (/\bpaseo\s+plugin\s+add\b|\bnpm\s+install\b|\bnpm\s+i\s+/.test(content)) {
        fail("overview", `${name} must not contain install commands (Paseo registry already renders install UI)`);
      }
    }
  }
}

// ---------------------------------------------------------------------------
// 6. i18n locale parity (when client/locales/en.json & zh-CN.json exist)
// ---------------------------------------------------------------------------
let i18nKeyCount = 0;
const enLocalePath = join(ROOT, "client/locales/en.json");
const zhLocalePath = join(ROOT, "client/locales/zh-CN.json");

if (existsSync(enLocalePath) && existsSync(zhLocalePath)) {
  function flattenLocale(obj, prefix = "", out = new Map()) {
    for (const [k, v] of Object.entries(obj)) {
      const key = prefix ? `${prefix}.${k}` : k;
      if (v && typeof v === "object" && !Array.isArray(v)) {
        flattenLocale(v, key, out);
      } else if (typeof v === "string") {
        out.set(key, v);
      } else {
        fail("i18n", `non-string leaf at key "${key}"`);
      }
    }
    return out;
  }

  function extractPlaceholders(str) {
    const matches = [...str.matchAll(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g)].map((m) => m[1]);
    return [...new Set(matches)].sort().join(",");
  }

  const enLocale = flattenLocale(JSON.parse(readFileSync(enLocalePath, "utf8")));
  const zhLocale = flattenLocale(JSON.parse(readFileSync(zhLocalePath, "utf8")));
  i18nKeyCount = enLocale.size;

  const PLURAL_SUFFIX_RE = /_(?:zero|one|two|few|many|other)$/;
  const enBaseKeys = new Set([...enLocale.keys()].map((k) => k.replace(PLURAL_SUFFIX_RE, "")));
  const zhBaseKeys = new Set([...zhLocale.keys()].map((k) => k.replace(PLURAL_SUFFIX_RE, "")));

  for (const [key, enVal] of enLocale) {
    if (!enVal.trim()) fail("i18n", `client/locales/en.json has empty value for "${key}"`);
    const baseKey = key.replace(PLURAL_SUFFIX_RE, "");
    if (!zhBaseKeys.has(baseKey)) {
      fail("i18n", `key "${baseKey}" missing in client/locales/zh-CN.json`);
      continue;
    }
    const zhVal = zhLocale.get(key) ?? zhLocale.get(`${baseKey}_other`);
    if (zhVal !== undefined && extractPlaceholders(enVal) !== extractPlaceholders(zhVal)) {
      fail(
        "i18n",
        `placeholder mismatch for "${key}": en=[${extractPlaceholders(enVal)}] vs zh-CN=[${extractPlaceholders(zhVal)}]`,
      );
    }
  }
  for (const [key, zhVal] of zhLocale) {
    if (!zhVal.trim() && !ALLOWED_EMPTY_ZH_KEYS.has(key)) {
      fail("i18n", `client/locales/zh-CN.json has empty value for "${key}"`);
    }
    const baseKey = key.replace(PLURAL_SUFFIX_RE, "");
    if (!enBaseKeys.has(baseKey)) {
      fail("i18n", `key "${baseKey}" missing in client/locales/en.json`);
    }
  }

  const T_CALL_RE = /\bt\(\s*["']([a-zA-Z0-9_.-]+)["']/g;
  for (const file of LAYER_RULES[1].files) {
    const rel = relative(ROOT, file).replace(/\\/g, "/");
    const code = stripComments(readFileSync(file, "utf8"));
    let m;
    while ((m = T_CALL_RE.exec(code)) !== null) {
      const key = m[1];
      if (!enLocale.has(key) && !enLocale.has(`${key}_other`) && !enLocale.has(`${key}_one`)) {
        fail("i18n", `${rel}: references unknown translation key "${key}"`);
      }
    }
  }
}

// ---------------------------------------------------------------------------
// 7. Optional dead-doc reference check
// ---------------------------------------------------------------------------
if (FORBID_DEAD_DOC_REFS) {
  const DEAD_DOC_RE = /\bSPEC\.md\b|\bSPEC\s*§|\bTODO\.md\b/;
  for (const layer of LAYER_RULES) {
    for (const file of layer.files) {
      const rel = relative(ROOT, file).replace(/\\/g, "/");
      const raw = readFileSync(file, "utf8");
      const match = DEAD_DOC_RE.exec(raw);
      if (match) {
        fail("dead-doc-ref", `${rel}: references removed doc "${match[0]}" (code & tests are source of truth)`);
      }
    }
  }
}

if (errors.length > 0) {
  console.error(`Invariant check failed (${errors.length} issue${errors.length === 1 ? "" : "s"}):`);
  for (const err of errors) {
    console.error(`  - ${err}`);
  }
  process.exit(1);
}

console.log(
  `Invariants OK (layers: ${LAYER_RULES.reduce((n, l) => n + l.files.length, 0)} files, i18n: ${i18nKeyCount} keys, runtime deps: ${runtimeDeps.length}).`,
);
