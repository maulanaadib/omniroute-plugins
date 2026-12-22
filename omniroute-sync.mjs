/**
 * OmniRoute model sync for OpenCode.
 *
 * Reads the gateway's OpenAI-compatible `/v1/models` endpoint and writes the
 * inventory into the `omniroute` provider's `models` map in opencode.jsonc.
 * OpenCode resolves a model call against that map, so this map is the single
 * place the inventory has to live - no model ever has to be typed by hand.
 *
 * The map is written in the shape OpenCode 1.x expects, which OpenCode 2.x
 * also reads, so one config file serves both installs.
 *
 * The script also folds a V2 `"permissions"` array into the V1 `"permission"`
 * map: OpenCode 1 rejects the V2 key outright and refuses to start, while the
 * V2 desktop app keeps writing it. Translating keeps both installs running.
 *
 * Usable two ways:
 *   node omniroute-sync.mjs      -> sync once from a shell
 *   import { sync } from "..."   -> called by the discovery plugin
 */

import { readFileSync, writeFileSync, renameSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"

export const PROVIDER_ID = "omniroute"
export const PROVIDER_NAME = "OmniRoute"
export const PACKAGE = "@ai-sdk/openai-compatible"
export const IMAGE_PACKAGE = "@opencode/ai/providers/openai-compatible/images"
export const BASE_URL = "https://omniroute.domainbot.my.id"
export const CONFIG_PATH = join(homedir(), ".config", "opencode", "opencode.jsonc")

const DEFAULT_CONTEXT = 200_000
const DEFAULT_OUTPUT = 32_000
const NON_REASONING_TYPES = new Set(["image", "video", "tts", "audio", "speech"])
const NON_REASONING_OUTPUTS = new Set(["image", "video", "audio", "speech"])
const TTS_ID_PATTERN = /(?:^|[-_/:.])tts(?:$|[-_/:.])/i

const V2_ACTION_TO_V1_KEY = {
  shell: "bash",
  execute: "bash",
  subagent: "task",
  task: "task",
  read: "read",
  edit: "edit",
  glob: "glob",
  grep: "grep",
  webfetch: "webfetch",
  websearch: "websearch",
  todowrite: "todowrite",
  skill: "skill",
  question: "question",
  lsp: "lsp",
  external_directory: "external_directory",
  doom_loop: "doom_loop",
}

function apiKey() {
  const fromEnv = process.env.OMNIROUTE_API_KEY
  if (fromEnv) return fromEnv
  try {
    const auth = JSON.parse(
      readFileSync(join(homedir(), ".local", "share", "opencode", "auth.json"), "utf8"),
    )
    const entry = auth?.[PROVIDER_ID]
    if (entry?.type === "api" && typeof entry.key === "string") return entry.key
  } catch {}
  return undefined
}

async function fetchInventory() {
  const key = apiKey()
  if (!key) throw new Error("no omniroute credential found (set OMNIROUTE_API_KEY or run /connect)")

  const response = await fetch(`${BASE_URL}/v1/models`, {
    headers: { Authorization: `Bearer ${key}` },
  })
  if (!response.ok) throw new Error(`/v1/models returned ${response.status}`)

  const body = await response.json()
  return Array.isArray(body?.data) ? body.data : []
}

function buildModels(entries) {
  const models = {}
  for (const entry of entries) {
    if (!entry?.id) continue
    const type = typeof entry.type === "string" ? entry.type.toLowerCase() : ""
    const output = Array.isArray(entry.output_modalities)
      ? entry.output_modalities.map((m) => String(m).toLowerCase())
      : []
    const isImage = output.includes("image") && !output.includes("text")
    const isNonReasoning =
      NON_REASONING_TYPES.has(type) ||
      (!output.includes("text") && output.some((m) => NON_REASONING_OUTPUTS.has(m))) ||
      TTS_ID_PATTERN.test(entry.id)
    const model = {
      name: entry.name || entry.id,
      limit: {
        context: entry.context_length > 0 ? entry.context_length : DEFAULT_CONTEXT,
        output: entry.max_output_tokens > 0 ? entry.max_output_tokens : DEFAULT_OUTPUT,
      },
      reasoning: !isNonReasoning,
    }
    if (isImage) {
      model.type = "image"
      // The image route lives in a sibling package entry; without it OpenCode
      // treats the model as chat-only and rejects /generate/image calls.
      model.package = IMAGE_PACKAGE
      if (Array.isArray(entry.supported_sizes) && entry.supported_sizes.length) {
        model.imageSizes = entry.supported_sizes.slice()
      }
    }
    models[entry.id] = model
  }
  return models
}

function renderModels(models) {
  const lines = Object.entries(models).map(([id, model]) => {
    const parts = [
      `"name": ${JSON.stringify(model.name)}`,
      `"limit": { "context": ${model.limit.context}, "output": ${model.limit.output} }`,
      `"reasoning": ${model.reasoning}`,
    ]
    if (model.type) parts.push(`"type": ${JSON.stringify(model.type)}`)
    if (model.package) parts.push(`"package": ${JSON.stringify(model.package)}`)
    if (model.imageSizes) parts.push(`"imageSizes": ${JSON.stringify(model.imageSizes)}`)
    return `      ${JSON.stringify(id)}: { ${parts.join(", ")} }`
  })
  return `{\n${lines.join(",\n")}\n    }`
}

/** Replace the value of the single `"models"` key, leaving the rest of the file untouched. */
function replaceModelsBlock(text, modelsJson) {
  const key = /"models"\s*:/.exec(text)
  if (!key) return undefined

  const open = text.indexOf("{", key.index + key[0].length)
  if (open === -1) return undefined

  let depth = 0
  let inString = false
  let escaped = false
  for (let i = open; i < text.length; i++) {
    const char = text[i]
    if (escaped) {
      escaped = false
      continue
    }
    if (char === "\\") {
      escaped = true
      continue
    }
    if (char === '"') {
      inString = !inString
      continue
    }
    if (inString) continue
    if (char === "{") depth++
    if (char === "}") {
      depth--
      if (depth === 0) return text.slice(0, open) + modelsJson + text.slice(i + 1)
    }
  }
  return undefined
}

/** Fold a V2 `"permissions"` array into the V1 `"permission"` map. */
function foldV2Permissions(config) {
  if (!Array.isArray(config.permissions)) return false
  const permission = config.permission && typeof config.permission === "object" ? config.permission : {}

  for (const rule of config.permissions) {
    const key = V2_ACTION_TO_V1_KEY[rule?.action]
    const effect = rule?.effect
    if (!key || !effect) continue
    const resource = rule.resource === undefined || rule.resource === "*" ? "*" : String(rule.resource)
    if (resource === "*") {
      permission[key] = effect
    } else {
      permission[key] = { ...(permission[key] ?? {}), [resource]: effect }
    }
  }

  config.permission = permission
  delete config.permissions
  return true
}

export async function sync() {
  const entries = await fetchInventory()
  const models = buildModels(entries)

  let text = readFileSync(CONFIG_PATH, "utf8")
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1)

  let config
  try {
    config = JSON.parse(text)
  } catch {
    throw new Error(`${CONFIG_PATH} is not valid JSON, refusing to rewrite it`)
  }

  const folded = foldV2Permissions(config)

  // Single source of truth: V2 `providers`. Drop any stale V1 `provider`
  // entry for omniroute so both shapes cannot drift apart.
  if (config.provider?.[PROVIDER_ID]) {
    delete config.provider[PROVIDER_ID]
    if (Object.keys(config.provider).length === 0) delete config.provider
  }

  config.providers = config.providers ?? {}
  config.providers[PROVIDER_ID] = {
    name: PROVIDER_NAME,
    package: PACKAGE,
    settings: { baseURL: `${BASE_URL}/v1` },
    models,
  }

  let output = JSON.stringify(config, null, 2) + "\n"
  const compacted = replaceModelsBlock(output, renderModels(models))
  if (compacted !== undefined) output = compacted

  if (output === text) {
    return { changed: false, count: Object.keys(models).length, folded }
  }

  const temp = `${CONFIG_PATH}.omniroute-sync.tmp`
  writeFileSync(temp, output, "utf8")
  renameSync(temp, CONFIG_PATH)
  return { changed: true, count: Object.keys(models).length, folded }
}

const invokedDirectly =
  typeof process.argv[1] === "string" && process.argv[1].endsWith("omniroute-sync.mjs")
if (invokedDirectly) {
  sync()
    .then((result) => {
      process.stdout.write(
        result.changed
          ? `omniroute: synced ${result.count} models into ${CONFIG_PATH}\n`
          : `omniroute: ${result.count} models already up to date\n`,
      )
    })
    .catch((error) => {
      process.stderr.write(`omniroute sync failed: ${error}\n`)
      process.exitCode = 1
    })
}
