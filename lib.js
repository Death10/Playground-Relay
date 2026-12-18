"use strict";
// Helpers: wire-format building, streaming JSON splitting, text extraction.
//
// !! The AI Studio "wire" layout below is a best-effort reconstruction. Index 1 (contents)
// !! and the text/inline-data part shapes are confirmed by the userscript's own code.
// !! GenerationConfig (index 3) and thinkingConfig slot are calibrated from captured requests.

const WIRE = {
  // positions inside generationConfig array (index 3 of the wire)
  gen: {
    maxOutputTokens: 3,
    temperature: 4,
    topP: 5,
    topK: 6,
    // AI Studio's generationConfig slot 16 is thinkingConfig; 17 is mediaResolution.
    thinkingConfig: Number(process.env.THINKING_CONFIG_INDEX ?? 16),
  },
  genLength: 47,
};

const THINKING_CONFIG_SCALAR = process.env.THINKING_CONFIG_SCALAR === "1";

// Wire codes used by AI Studio for `thinkingConfig[3]` (the thinking level enum).
// Calibrated from GGGateway's MakerSuite wire encoder / captures:
//   LOW=1, MEDIUM=2, HIGH=3, MINIMAL=4, XHIGH=6.
// Override via THINKING_MAP='{"low":1,"medium":2,"high":3,"minimal":4,"xhigh":6}'
const DEFAULT_THINKING_MAP = {
  minimal: 4,
  low: 1,
  medium: 2,
  high: 3,
  xhigh: 6,
  max: 3,
  extra_high: 6,
  "extra high": 6,
  "extra-high": 6,
  off: 0,
  none: 0,
};

// Canonical order used when picking a fallback level for a model.
const CANONICAL_THINKING_LEVELS = ["minimal", "low", "medium", "high", "xhigh"];
const THINKING_LEVEL_RANK = { minimal: 0, low: 1, medium: 2, high: 3, xhigh: 4 };

// Model-name suffixes recognised by clients (same scheme as GGGateway):
// e.g. gemini-4-hydrogen-high -> gemini-4-hydrogen + HIGH.
const THINKING_MODEL_SUFFIXES = [
  ["-minimal", "minimal"],
  ["-low", "low"],
  ["-medium", "medium"],
  ["-high", "high"],
  ["-xhigh", "xhigh"],
];

// Legacy (non-level-control) models take a token budget in thinkingConfig[1].
const LEGACY_THINKING_BUDGETS = {
  minimal: 1,
  low: 1024,
  medium: 16000,
  high: 32000,
  xhigh: 32000,
  max: 32000,
};

const LEVEL_ALIASES = {
  xhigh: "xhigh",
  extra_high: "xhigh",
  "extra high": "xhigh",
  "extra-high": "xhigh",
  med: "medium",
  off: "none",
  none: "none",
  disabled: "none",
  disable: "none",
  minimal: "minimal",
  low: "low",
  medium: "medium",
  high: "high",
  max: "max",
};

const DEFAULT_THINKING_FALLBACKS = {
  minimal: "low",
};

let ENV_THINKING_FALLBACKS = {};
try {
  ENV_THINKING_FALLBACKS = JSON.parse(process.env.THINKING_FALLBACKS || "{}");
} catch (_) {}

let ENV_SUPPORTED_LEVELS = {};
try {
  ENV_SUPPORTED_LEVELS = JSON.parse(process.env.SUPPORTED_THINKING_LEVELS || "{}");
} catch (_) {}

// Optional: put a generationConfig array captured from a real AI Studio request (with
// thinking enabled) in gen-template.json next to this file. It becomes the base config;
// maxOutputTokens/temperature/topP/topK/thinkingConfig are then written over it.
let GEN_TEMPLATE = null;
try {
  const t = JSON.parse(require("fs").readFileSync(require("path").join(__dirname, "gen-template.json"), "utf8"));
  if (Array.isArray(t)) GEN_TEMPLATE = t;
} catch (_) {}

// Optional: wire-template.json = a full captured GenerateContent body (see make-template.js).
// Everything except model, contents, sampling values, thinkingConfig, and the signature is kept.
let WIRE_TEMPLATE = null;
try {
  const t = JSON.parse(require("fs").readFileSync(require("path").join(__dirname, "wire-template.json"), "utf8"));
  if (Array.isArray(t) && Array.isArray(t[3])) WIRE_TEMPLATE = t;
} catch (_) {}

function textPart(text) {
  return [null, String(text)];
}

function inlinePart(mime, b64) {
  // userscript digest code: part[2] = [mime, data]
  return [null, null, [mime, b64]];
}

function convertContentPart(p) {
  if (typeof p === "string") return textPart(p);
  if (!p || typeof p !== "object") return null;
  if (p.type === "text") return textPart(p.text ?? "");
  if (p.type === "image_url") {
    const url = typeof p.image_url === "string" ? p.image_url : p.image_url?.url || "";
    const m = /^data:([^;,]+);base64,(.+)$/s.exec(url);
    if (m) return inlinePart(m[1], m[2]);
    return textPart(`[image: ${url}]`); // remote URLs can't be fetched by the page
  }
  return null;
}

function canonicalizeLevelName(rawName, map) {
  if (rawName === null || rawName === undefined || rawName === "") return null;
  const cleaned = String(rawName).trim().toLowerCase().replace(/\s+/g, " ");
  const aliased = LEVEL_ALIASES[cleaned] || cleaned;
  if (Object.prototype.hasOwnProperty.call(map, aliased)) return aliased;
  const underscored = cleaned.replace(/[\s-]+/g, "_");
  if (Object.prototype.hasOwnProperty.call(map, underscored)) return underscored;
  return aliased;
}

function findLevelNameByCode(code, map) {
  const entries = Object.entries(map).filter(([, v]) => Number(v) === Number(code));
  if (!entries.length) return null;
  const preferred = entries.find(([k]) => !k.includes(" ") && !k.includes("-") && k !== "extra_high");
  return canonicalizeLevelName(preferred ? preferred[0] : entries[0][0], map);
}

function normalizeModelKey(model) {
  return String(model || "").replace(/^models\//, "").replace(/^pg-/, "").toLowerCase();
}

// Fallback capability table mirroring GGGateway's built-in catalog.
function fallbackThinkingLevels(model) {
  const lower = normalizeModelKey(model);
  if (lower === "gemini-4-hydrogen" || lower === "gemini-4-neon" || lower === "gemini-helium") return [...CANONICAL_THINKING_LEVELS];
  if (lower === "gemini-4-carbon") return ["low", "medium", "high"];
  if (lower.startsWith("gemini-3") || lower.startsWith("gemini-4")) return ["minimal", "low", "medium", "high"];
  return [];
}

function supportedThinkingLevels(model) {
  const modelKey = normalizeModelKey(model);
  const allowed = ENV_SUPPORTED_LEVELS[modelKey] || ENV_SUPPORTED_LEVELS[model];
  if (Array.isArray(allowed)) {
    const canonical = allowed
      .map((lvl) => canonicalizeLevelName(lvl, DEFAULT_THINKING_MAP))
      .filter((lvl) => lvl && CANONICAL_THINKING_LEVELS.includes(lvl));
    return CANONICAL_THINKING_LEVELS.filter((lvl) => canonical.includes(lvl));
  }
  return fallbackThinkingLevels(model);
}

function nearestSupportedLevel(levelName, supported) {
  if (!levelName || !supported.length) return levelName;
  if (supported.includes(levelName)) return levelName;
  const target = THINKING_LEVEL_RANK[levelName];
  if (target == null) return levelName;

  // Prefer the closest supported level at or below the requested one, then the next one up.
  const ranked = supported
    .map((lvl) => ({ lvl, rank: THINKING_LEVEL_RANK[lvl] }))
    .filter((x) => x.rank != null);
  const below = ranked.filter((x) => x.rank <= target).sort((a, b) => b.rank - a.rank)[0];
  if (below) return below.lvl;
  const above = ranked.sort((a, b) => a.rank - b.rank)[0];
  return above ? above.lvl : levelName;
}

function applyModelFallback(levelName, model, map) {
  if (!levelName) return null;
  const modelKey = normalizeModelKey(model);
  const perModelMap = ENV_THINKING_FALLBACKS[modelKey] || ENV_THINKING_FALLBACKS[model] || {};

  let current = levelName;
  if (perModelMap[current] != null) {
    current = canonicalizeLevelName(perModelMap[current], map) || current;
  }

  if (current === "max") current = "high";
  if (current === "none") return current;

  const supported = supportedThinkingLevels(model);
  if (supported.length) return nearestSupportedLevel(current, supported);

  if (DEFAULT_THINKING_FALLBACKS[current] && !Object.prototype.hasOwnProperty.call(map, current)) {
    const fb = DEFAULT_THINKING_FALLBACKS[current];
    if (Object.prototype.hasOwnProperty.call(map, fb)) return fb;
  }
  return current;
}

function legacyThinkingBudget(levelName) {
  return Object.prototype.hasOwnProperty.call(LEGACY_THINKING_BUDGETS, levelName)
    ? LEGACY_THINKING_BUDGETS[levelName]
    : null;
}

function firstDefined(...values) {
  for (const value of values) {
    if (value !== null && value !== undefined && value !== "") return value;
  }
  return null;
}

function isNoneLevel(value) {
  if (value === null || value === undefined) return false;
  const norm = String(value).trim().toLowerCase();
  return norm === "none" || norm === "off" || norm === "disabled" || norm === "disable" || norm === "0";
}

function coerceLevelName(raw, map) {
  if (raw === null || raw === undefined || raw === "") return null;
  if (typeof raw === "number" && Number.isFinite(raw)) {
    if (raw === 0) return "none";
    if (raw === 5) return "xhigh"; // ListModels enum uses 5 for EXTRA_HIGH.
    return findLevelNameByCode(raw, map) || raw;
  }
  const key = String(raw).trim().toLowerCase();
  if (/^-?\d+$/.test(key)) {
    const num = Number(key);
    if (num === 0) return "none";
    if (num === 5) return "xhigh";
    return findLevelNameByCode(num, map) || num;
  }
  return canonicalizeLevelName(key, map);
}

/**
 * Parse a model name, stripping the optional `pg-`/`models/` prefixes and a thinking
 * level suffix (`-minimal`, `-low`, `-medium`, `-high`, `-xhigh`).
 */
function parseModelName(rawModel) {
  let name = String(rawModel || "").trim().replace(/^models\//, "");
  let thinkingLevel = null;
  const lower = name.toLowerCase();
  for (const [suffix, level] of THINKING_MODEL_SUFFIXES) {
    if (lower.endsWith(suffix)) {
      name = name.slice(0, -suffix.length);
      thinkingLevel = level;
      break;
    }
  }
  if (name.toLowerCase().startsWith("pg-")) name = name.slice(3);
  return { model: name, thinkingLevel };
}

function resolveThinkingConfig(body, model = "", suffixLevel = null) {
  const genCfg = body.generation_config || body.generationConfig || {};
  const extra = body.extra_body || {};
  const google = extra.google || {};
  const cfgObj = {
    ...(google.thinking_config || {}),
    ...(google.thinkingConfig || {}),
    ...(genCfg.thinking_config || {}),
    ...(genCfg.thinkingConfig || {}),
  };
  const thinking = body.thinking;
  const thinkingObj = thinking && typeof thinking === "object" && !Array.isArray(thinking) ? thinking : null;
  const thinkingType = String(thinkingObj?.type || "").trim().toLowerCase();
  const hasThinkingConfig =
    google.thinking_config != null ||
    google.thinkingConfig != null ||
    genCfg.thinking_config != null ||
    genCfg.thinkingConfig != null ||
    thinkingObj != null;

  const explicitLevel = firstDefined(
    body.thinking_level,
    body.thinkingLevel,
    genCfg.thinking_level,
    genCfg.thinkingLevel,
    cfgObj.thinking_level,
    cfgObj.thinkingLevel,
    extra.thinking_level,
    extra.thinkingLevel,
    typeof thinking === "string" ? thinking : null
  );

  const effort = firstDefined(
    body.reasoning_effort,
    body.reasoning?.effort,
    genCfg.reasoning_effort,
    genCfg.reasoning?.effort,
    extra.reasoning_effort,
    extra.reasoning?.effort,
    cfgObj.reasoning_effort,
    cfgObj.reasoning?.effort
  );

  const budget = firstDefined(
    cfgObj.thinking_budget,
    cfgObj.thinkingBudget,
    body.thinking_budget,
    body.thinkingBudget,
    genCfg.thinking_budget,
    genCfg.thinkingBudget,
    extra.thinking_budget,
    extra.thinkingBudget,
    thinkingObj?.budget_tokens,
    thinkingObj?.budgetTokens
  );

  const include = firstDefined(
    cfgObj.include_thoughts,
    cfgObj.includeThoughts,
    body.include_thoughts,
    body.includeThoughts,
    genCfg.include_thoughts,
    genCfg.includeThoughts,
    extra.include_thoughts,
    extra.includeThoughts,
    thinkingObj?.include_thoughts,
    thinkingObj?.includeThoughts
  );

  const parsedBudget =
    budget !== null && budget !== undefined && budget !== "" && Number.isFinite(Number(budget))
      ? Number(budget)
      : null;

  const envLevel =
    process.env.THINKING_LEVEL != null && process.env.THINKING_LEVEL !== ""
      ? process.env.THINKING_LEVEL
      : null;

  // Priority follows GGGateway: an explicit `thinking.type` wins; otherwise a model-name
  // suffix wins over request fields, then reasoning_effort, then THINKING_LEVEL.
  let requested;
  if (thinkingType === "adaptive") {
    requested = firstDefined(effort, "high");
  } else if (thinkingType === "enabled") {
    // No explicit budget: level-control models default to HIGH, legacy models to LOW
    // (1024 tokens), matching GGGateway's conversion.
    requested =
      parsedBudget != null
        ? null
        : supportedThinkingLevels(model).length
          ? "high"
          : "low";
  } else {
    requested = firstDefined(suffixLevel, explicitLevel, effort, envLevel);
  }

  const disabled =
    thinkingType === "disabled" ||
    parsedBudget === 0 ||
    isNoneLevel(requested) ||
    (thinkingType === "" && (isNoneLevel(explicitLevel) || isNoneLevel(effort)));

  if (disabled) {
    return {
      levelName: "none",
      levelCode: null,
      budget: 0,
      includeThoughts: false,
      disabled: true,
    };
  }

  let envMap = {};
  try {
    envMap = JSON.parse(process.env.THINKING_MAP || "{}");
  } catch (_) {}
  const map = { ...DEFAULT_THINKING_MAP, ...envMap };

  const includeThoughts =
    include === null || include === undefined
      ? true
      : typeof include === "string"
        ? !/^(false|0|no|off)$/i.test(include.trim())
        : Boolean(include);

  const supported = supportedThinkingLevels(model);
  const supportsLevels = supported.length > 0;

  let levelName = null;
  let levelCode = null;
  let finalBudget = parsedBudget;

  if (requested != null) {
    let canon = coerceLevelName(requested, map);
    if (canon === "max") canon = "high";
    if (canon === "none") {
      return {
        levelName: "none",
        levelCode: null,
        budget: 0,
        includeThoughts: false,
        disabled: true,
      };
    }

    if (supportsLevels) {
      levelName = applyModelFallback(canon, model, map) || canon;
      levelCode =
        Object.prototype.hasOwnProperty.call(map, levelName) && Number.isFinite(Number(map[levelName]))
          ? Number(map[levelName])
          : null;
      // Level-control models use thinkingLevel exclusively; an explicit budget is dropped.
      finalBudget = null;
    } else {
      // Legacy models use a token budget. A model-name suffix wins over an explicit
      // budget; otherwise an explicit budget wins over the requested level.
      levelName = canon;
      finalBudget = suffixLevel ? legacyThinkingBudget(canon) : parsedBudget ?? legacyThinkingBudget(canon);
      levelCode = null;
    }
  }

  if (levelCode == null && finalBudget == null && include === null && !hasThinkingConfig) {
    // Nothing to encode; leave the model's default thinking behaviour untouched.
    return { levelName: null, levelCode: null, budget: null, includeThoughts: null, disabled: false };
  }

  return { levelName, levelCode, budget: finalBudget, includeThoughts, disabled: false };
}

function applyThinkingToGen(genBase, thinking, idx = WIRE.gen.thinkingConfig) {
  const gen = genBase ? JSON.parse(JSON.stringify(genBase)) : new Array(WIRE.genLength).fill(null);
  if (!thinking) return gen;

  const hasThinking =
    thinking.disabled ||
    thinking.levelCode != null ||
    thinking.budget != null ||
    thinking.includeThoughts != null;
  if (!hasThinking) return gen;

  while (gen.length <= idx) gen.push(null);

  if (THINKING_CONFIG_SCALAR) {
    gen[idx] = thinking.disabled
      ? 0
      : thinking.levelCode ?? thinking.budget ?? (thinking.includeThoughts === false ? 0 : 1);
    return gen;
  }

  let cfg;
  if (thinking.disabled || thinking.levelCode === 0 || thinking.budget === 0) {
    // includeThoughts=false, thinkingBudget=0
    cfg = [0, 0];
  } else if (thinking.levelCode != null) {
    // [includeThoughts, budget, null, thinkingLevel]
    cfg = [thinking.includeThoughts === false ? 0 : 1, null, null, thinking.levelCode];
  } else if (thinking.budget != null) {
    // [includeThoughts, thinkingBudget]
    cfg = [thinking.includeThoughts === false ? 0 : 1, thinking.budget];
  } else {
    cfg = [thinking.includeThoughts === false ? 0 : 1];
  }
  gen[idx] = cfg;
  return gen;
}

function buildContents(body) {
  const contents = [];
  let systemText = "";

  if (Array.isArray(body.messages) && body.messages.length > 0) {
    for (const msg of body.messages) {
      const raw = Array.isArray(msg.content) ? msg.content : [msg.content ?? ""];
      const parts = raw.map(convertContentPart).filter(Boolean);
      if (!parts.length) continue;
      if (msg.role === "system" || msg.role === "developer") {
        systemText += parts.filter((p) => typeof p[1] === "string").map((p) => p[1]).join("\n") + "\n";
        continue;
      }
      const role = msg.role === "assistant" ? "model" : "user";
      const last = contents[contents.length - 1];
      if (last && last[1] === role) last[0].push(...parts);
      else contents.push([parts, role]);
    }
  } else if (body.input !== undefined && body.input !== null) {
    if (Array.isArray(body.input)) {
      for (const item of body.input) {
        if (typeof item === "string") {
          const last = contents[contents.length - 1];
          if (last && last[1] === "user") last[0].push(textPart(item));
          else contents.push([[textPart(item)], "user"]);
        } else if (item && typeof item === "object") {
          const role = item.role === "assistant" || item.role === "model" ? "model" : "user";
          const rawParts = Array.isArray(item.content) ? item.content : [item.content ?? item.text ?? ""];
          const parts = rawParts.map(convertContentPart).filter(Boolean);
          if (!parts.length) continue;
          if (item.role === "system" || item.role === "developer") {
            systemText += parts.filter((p) => typeof p[1] === "string").map((p) => p[1]).join("\n") + "\n";
            continue;
          }
          const last = contents[contents.length - 1];
          if (last && last[1] === role) last[0].push(...parts);
          else contents.push([parts, role]);
        }
      }
    } else if (typeof body.input === "string") {
      contents.push([[textPart(body.input)], "user"]);
    } else if (typeof body.input === "object") {
      const part = convertContentPart(body.input);
      if (part) contents.push([[part], "user"]);
    }
  }

  if (systemText.trim()) {
    if (contents[0] && contents[0][1] === "user") contents[0][0].unshift(textPart(systemText.trim() + "\n\n"));
    else contents.unshift([[textPart(systemText.trim())], "user"]);
  }
  if (!contents.length) contents.push([[textPart("")], "user"]);
  return contents;
}

/** OpenAI / Interactions-style body -> wire array (wire[4], the signature, is filled in by the userscript). */
function openAIToWire(body) {
  const requestedModel = String(body.model || "gemini-4-hydrogen").trim().replace(/^models\//, "");
  const parsed = parseModelName(requestedModel);
  const model = parsed.model || "gemini-4-hydrogen";
  const contents = buildContents(body);
  const genCfg = body.generation_config || body.generationConfig || {};

  const genBase = WIRE_TEMPLATE ? WIRE_TEMPLATE[3] : GEN_TEMPLATE;
  const gen = genBase ? JSON.parse(JSON.stringify(genBase)) : new Array(WIRE.genLength).fill(null);

  const maxTok =
    body.max_completion_tokens ??
    body.max_tokens ??
    genCfg.max_output_tokens ??
    genCfg.maxOutputTokens;
  const temp = body.temperature ?? genCfg.temperature;
  const topP = body.top_p ?? genCfg.top_p ?? genCfg.topP;
  const topK = body.top_k ?? genCfg.top_k ?? genCfg.topK;

  if (maxTok != null) gen[WIRE.gen.maxOutputTokens] = maxTok;
  if (temp != null) gen[WIRE.gen.temperature] = temp;
  if (topP != null) gen[WIRE.gen.topP] = topP;
  if (topK != null) gen[WIRE.gen.topK] = topK;

  const thinking = resolveThinkingConfig(body, model, parsed.thinkingLevel);
  const finalGen = applyThinkingToGen(gen, thinking);

  let wire;
  if (WIRE_TEMPLATE) {
    wire = JSON.parse(JSON.stringify(WIRE_TEMPLATE));
    wire[0] = "models/" + model;
    wire[1] = contents;
    wire[3] = finalGen;
    wire[4] = ""; // userscript fills in the signature
  } else {
    // [model, contents, safetySettings, generationConfig, signature]
    wire = ["models/" + model, contents, null, finalGen, ""];
  }

  // Non-indexed metadata (ignored by JSON.stringify(wire), available to server.js)
  wire._thinking = thinking;

  return { model, requestedModel, wire, thinking };
}

/** Incremental splitter for a streamed top-level JSON array: `)]}'\n[ [..], [..], ... ]` */
class ArraySplitter {
  constructor() {
    this.started = false;
    this.done = false;
    this.depth = 0;
    this.inStr = false;
    this.esc = false;
    this.buf = "";
  }
  feed(text) {
    const out = [];
    for (const ch of text) {
      if (this.done) break;
      if (!this.started) {
        if (ch === "[") {
          this.started = true;
          this.depth = 1;
        }
        continue;
      }
      if (this.inStr) {
        this.buf += ch;
        if (this.esc) this.esc = false;
        else if (ch === "\\") this.esc = true;
        else if (ch === '"') this.inStr = false;
        continue;
      }
      if (ch === '"') {
        this.inStr = true;
        this.buf += ch;
      } else if (ch === "[" || ch === "{") {
        this.depth++;
        this.buf += ch;
      } else if (ch === "]" || ch === "}") {
        this.depth--;
        if (this.depth === 0) {
          this.done = true;
          continue;
        }
        this.buf += ch;
        if (this.depth === 1) {
          try {
            out.push(JSON.parse(this.buf));
          } catch (_) {}
          this.buf = "";
        }
      } else if (this.depth >= 2) {
        this.buf += ch;
      }
    }
    return out;
  }
}

/** Heuristic: model content looks like [ [part, part...], "model" ]; text part looks like [null, "text"]. */
function extractText(node, acc = []) {
  if (!Array.isArray(node)) return acc;
  if (node[1] === "model" && Array.isArray(node[0])) {
    for (const part of node[0]) {
      if (Array.isArray(part) && typeof part[1] === "string") acc.push(part[1]);
    }
    return acc;
  }
  for (const child of node) extractText(child, acc);
  return acc;
}

// Thought parts in captured responses have flag === 1 at index 12 (override via THOUGHT_INDEX=<n>).
const THOUGHT_INDEX = process.env.THOUGHT_INDEX !== undefined ? Number(process.env.THOUGHT_INDEX) : 12;
function isThoughtPart(part) {
  if (THOUGHT_INDEX !== null && Number.isInteger(THOUGHT_INDEX)) return part[THOUGHT_INDEX] === 1;
  return part.length > 2 && part.slice(2).some((v) => v === 1);
}
function extractParts(node, acc = []) {
  if (!Array.isArray(node)) return acc;
  if (node[1] === "model" && Array.isArray(node[0])) {
    for (const part of node[0]) {
      if (Array.isArray(part) && typeof part[1] === "string") acc.push({ text: part[1], thought: isThoughtPart(part) });
    }
    return acc;
  }
  for (const child of node) extractParts(child, acc);
  return acc;
}

function extractUsage(node, usage = { input: null, output: null }) {
  if (!Array.isArray(node)) return usage;
  const c = node[2];
  if (Array.isArray(c) && (Number.isSafeInteger(c[0]) || Number.isSafeInteger(c[1])) && c.length <= 4) {
    if (Number.isSafeInteger(c[0])) usage.input = c[0];
    if (Number.isSafeInteger(c[1])) usage.output = c[1];
  }
  for (const child of node) if (Array.isArray(child)) extractUsage(child, usage);
  return usage;
}

function stripPrefix(s) {
  return s.replace(/^\s*\)\]\}'\s*/, "");
}

// The stream looks like [ [ chunk, chunk, ... ] ] (outer array -> batch array -> chunks).
// Emit each chunk (depth 3 element) as soon as it closes, so streaming is incremental.
class ChunkSplitter {
  constructor(emitDepth = 2) {
    this.E = emitDepth;
    this.started = false;
    this.done = false;
    this.depth = 0;
    this.inStr = false;
    this.esc = false;
    this.buf = "";
  }
  feed(text) {
    const out = [];
    for (const ch of text) {
      if (this.done) break;
      if (!this.started) {
        if (ch === "[") {
          this.started = true;
          this.depth = 1;
        }
        continue;
      }
      const inside = this.depth > this.E;
      if (this.inStr) {
        if (inside) this.buf += ch;
        if (this.esc) this.esc = false;
        else if (ch === "\\") this.esc = true;
        else if (ch === '"') this.inStr = false;
        continue;
      }
      if (ch === '"') {
        this.inStr = true;
        if (inside) this.buf += ch;
      } else if (ch === "[" || ch === "{") {
        this.depth++;
        if (this.depth > this.E) this.buf += ch;
      } else if (ch === "]" || ch === "}") {
        if (this.depth > this.E) {
          this.buf += ch;
          this.depth--;
          if (this.depth === this.E) {
            try {
              out.push(JSON.parse(this.buf));
            } catch (_) {}
            this.buf = "";
          }
        } else {
          this.depth--;
          if (this.depth === 0) this.done = true;
        }
      } else if (inside) {
        this.buf += ch;
      }
    }
    return out;
  }
}

// chunk = [candidates, null, [promptTokens, candidateTokens, total, null, [...], ..., thoughtTokens], ...]
function extractChunkUsage(chunk, usage = { input: null, output: null }) {
  const c = Array.isArray(chunk) ? chunk[2] : null;
  if (Array.isArray(c)) {
    if (Number.isSafeInteger(c[0])) usage.input = c[0];
    if (Number.isSafeInteger(c[1])) usage.output = c[1] + (Number.isSafeInteger(c[9]) ? c[9] : 0); // include thinking tokens
  }
  return usage;
}

module.exports = {
  openAIToWire,
  resolveThinkingConfig,
  applyThinkingToGen,
  parseModelName,
  supportedThinkingLevels,
  legacyThinkingBudget,
  DEFAULT_THINKING_MAP,
  CANONICAL_THINKING_LEVELS,
  ArraySplitter: ChunkSplitter,
  extractText,
  extractParts,
  extractUsage: extractChunkUsage,
  stripPrefix,
  WIRE,
};