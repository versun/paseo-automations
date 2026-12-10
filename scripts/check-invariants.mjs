#!/usr/bin/env node
/**
 * Executable architecture, cross-platform UI, dependency, manifest, and i18n
 * invariant checks for paseo-automations. Zero external dependencies.
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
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

function extractImportSpecifiers(code) {
  const specs = [];
  const staticRe = /\b(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?["']([^"']+)["']/g;
  const dynamicRe = /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g;
  for (const re of [staticRe, dynamicRe]) {
    let m;
    while ((m = re.exec(code)) !== null) {
      specs.push(m[1]);
    }
  }
  return specs;
}

// ---------------------------------------------------------------------------
// 1. Strict 3-layer import boundaries (shared / server / client)
// ---------------------------------------------------------------------------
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
    files: [join(ROOT, "index.client.tsx"), ...walkFiles(join(ROOT, "client"), [".ts", ".tsx"])],
    forbidden: [
      { test: (s) => s.startsWith(".") && /(?:^|\/)server(?:\/|$)/.test(s), reason: "client/ must not import server/" },
      { test: (s) => s.startsWith("node:"), reason: "client/ must not import node:* builtins" },
      { test: (s) => s.startsWith("@getpaseo/plugin/server") || s === "@getpaseo/client/node", reason: "client/ must not import server-only Paseo modules" },
    ],
  },
  {
    name: "server",
    files: [join(ROOT, "index.server.ts"), ...walkFiles(join(ROOT, "server"), [".ts", ".tsx"])],
    forbidden: [
      { test: (s) => s.startsWith(".") && /(?:^|\/)client(?:\/|$)/.test(s), reason: "server/ must not import client/" },
      { test: (s) => s === "react" || s.startsWith("react/") || s === "react-native" || s.startsWith("react-native/"), reason: "server/ must not import React or React Native" },
      { test: (s) => s.startsWith("@getpaseo/plugin/client") || s.startsWith("@tanstack/"), reason: "server/ must not import client UI modules" },
    ],
  },
];

for (const layer of LAYER_RULES) {
  for (const file of layer.files) {
    if (!existsSync(file)) continue;
    const rel = relative(ROOT, file);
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
// 2. React Native primitives & Paseo theme.colors only in client/ + index.client.tsx
// ---------------------------------------------------------------------------
const DOM_WEB_RE =
  /\b(?:document|window|localStorage|sessionStorage|navigator)\.|className=|onClick=|<\/?(?:div|span|p|a|button|input|textarea|select|option|form|label|ul|ol|li|h[1-6]|section|article|header|footer|main|nav|aside|table|tr|td|th|img|pre|code)\b/;
const HARDCODED_COLOR_RE =
  /["'`](?:#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})|rgba?\([^)]+\))["'`]/;

for (const file of LAYER_RULES[1].files) {
  if (!existsSync(file)) continue;
  const rel = relative(ROOT, file);
  const code = stripComments(readFileSync(file, "utf8"));
  const lines = code.split("\n");
  for (let idx = 0; idx < lines.length; idx += 1) {
    const line = lines[idx];
    const domMatch = DOM_WEB_RE.exec(line);
    if (domMatch) {
      fail("mobile-ui", `${rel}:${idx + 1}: forbidden web/DOM token "${domMatch[0]}"`);
    }
    const colorMatch = HARDCODED_COLOR_RE.exec(line);
    if (colorMatch) {
      fail("theme-colors", `${rel}:${idx + 1}: hardcoded color ${colorMatch[0]} (use theme.colors instead)`);
    }
  }
}

// ---------------------------------------------------------------------------
// 3. Zero extra runtime npm dependencies
// ---------------------------------------------------------------------------
const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
const pluginJson = JSON.parse(readFileSync(join(ROOT, "paseo-plugin.json"), "utf8"));
const runtimeDeps = Object.keys(pkg.dependencies ?? {});
const ALLOWED_RUNTIME_DEPS = new Set(["@getpaseo/client"]);
for (const dep of runtimeDeps) {
  if (!ALLOWED_RUNTIME_DEPS.has(dep)) {
    fail("dependencies", `unexpected runtime dependency "${dep}" in package.json (keep zero extra runtime deps)`);
  }
}

// ---------------------------------------------------------------------------
// 4. No setInterval in scheduler (must self-reschedule setTimeout on minute boundary)
// ---------------------------------------------------------------------------
const schedulerPath = join(ROOT, "server/scheduler.ts");
if (existsSync(schedulerPath)) {
  const schedulerCode = stripComments(readFileSync(schedulerPath, "utf8"));
  if (/\bsetInterval\s*\(/.test(schedulerCode)) {
    fail("scheduler", "server/scheduler.ts must not use setInterval(); use boundary-aligned setTimeout()");
  }
}

// ---------------------------------------------------------------------------
// 5. Plugin manifest & package.json consistency
// ---------------------------------------------------------------------------
const schemaCode = readFileSync(join(ROOT, "shared/schema.ts"), "utf8");
const pluginIdMatch = /export const PLUGIN_ID\s*=\s*["']([^"']+)["']/.exec(schemaCode);
if (!pluginIdMatch) {
  fail("manifest", "shared/schema.ts missing exported PLUGIN_ID constant");
} else {
  const schemaPluginId = pluginIdMatch[1];
  if (pluginJson.id !== pkg.name || pluginJson.id !== schemaPluginId) {
    fail(
      "manifest",
      `plugin id mismatch: paseo-plugin.json="${pluginJson.id}", package.json="${pkg.name}", PLUGIN_ID="${schemaPluginId}"`,
    );
  }
}
for (const entry of pkg.files ?? []) {
  if (!entry.includes("*")) {
    if (!existsSync(join(ROOT, entry))) {
      fail("manifest", `package.json#files entry "${entry}" does not exist on disk`);
    }
    continue;
  }
  // Single-segment glob entries (e.g. "OVERVIEW.*.md") match files in their directory.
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
  if (!matched) {
    fail("manifest", `package.json#files glob "${entry}" matches no file on disk`);
  }
}

// ---------------------------------------------------------------------------
// 6. i18n locale parity, placeholder parity & referenced key integrity
// ---------------------------------------------------------------------------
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

const enLocale = flattenLocale(JSON.parse(readFileSync(join(ROOT, "client/locales/en.json"), "utf8")));
const zhLocale = flattenLocale(JSON.parse(readFileSync(join(ROOT, "client/locales/zh-CN.json"), "utf8")));

const PLURAL_SUFFIX_RE = /_(?:zero|one|two|few|many|other)$/;
const ALLOWED_EMPTY_ZH_KEYS = new Set(["editor.sentence.atConnector"]);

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
  if (!existsSync(file)) continue;
  const rel = relative(ROOT, file);
  const code = stripComments(readFileSync(file, "utf8"));
  let m;
  while ((m = T_CALL_RE.exec(code)) !== null) {
    const key = m[1];
    if (!enLocale.has(key) && !enLocale.has(`${key}_other`) && !enLocale.has(`${key}_one`)) {
      fail("i18n", `${rel}: references unknown translation key "${key}"`);
    }
  }
}

// ---------------------------------------------------------------------------
// 7. No dead references to removed SPEC.md / TODO.md in source files
// ---------------------------------------------------------------------------
const DEAD_DOC_RE = /\bSPEC\.md\b|\bSPEC\s*§|\bTODO\.md\b/;
for (const layer of LAYER_RULES) {
  for (const file of layer.files) {
    if (!existsSync(file)) continue;
    const rel = relative(ROOT, file);
    const raw = readFileSync(file, "utf8");
    const match = DEAD_DOC_RE.exec(raw);
    if (match) {
      fail("dead-doc-ref", `${rel}: references removed doc "${match[0]}" (code & tests are source of truth)`);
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
  `Invariants OK (layers: ${LAYER_RULES.reduce((n, l) => n + l.files.length, 0)} files, i18n: ${enLocale.size} keys, runtime deps: ${runtimeDeps.length}).`,
);
