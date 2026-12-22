/**
 * Omniroute auto-discovery plugin for OpenCode.
 *
 * Registers the `omniroute` provider inventory (chat + image models) and a
 * `omniroute` web search provider straight from the gateway's
 * OpenAI-compatible API, and keeps them in sync on a light interval.
 *
 * Everything runs in-process inside the OpenCode server: no child processes,
 * no flashing terminal windows, and the config file is only rewritten when
 * the inventory actually changes.
 *
 * The standalone sync script at ../../bin/omniroute-sync.mjs is kept for
 * manual runs when no OpenCode server is running; this plugin does not
 * spawn it.
 */

import { appendFileSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"

const PROVIDER_ID = "omniroute"
const PROVIDER_NAME = "OmniRoute"
const PACKAGE = "@ai-sdk/openai-compatible"
const IMAGE_PACKAGE = "@opencode/ai/providers/openai-compatible/images"
/** Fallback gateway root when the config has no omniroute entry yet. */
const DEFAULT_BASE = "https://omniroute.domainbot.my.id"
const CONFIG_PATH = join(homedir(), ".config", "opencode", "opencode.jsonc")
/** Refresh the inventory every 30 minutes. */
const SYNC_INTERVAL = 30 * 60 * 1000
const MIN_SYNC_GAP = 60 * 1000

const DEFAULT_CONTEXT = 200_000
const DEFAULT_OUTPUT = 32_000
const NON_REASONING_TYPES = new Set(["image", "video", "tts", "audio", "speech"])
const NON_REASONING_OUTPUTS = new Set(["image", "video", "audio", "speech"])
const TTS_ID_PATTERN = /(?:^|[-_/:.])tts(?:$|[-_/:.])/i

const DEBUG_LOG = join(homedir(), ".local", "share", "opencode", "omniroute-discovery.log")

function trace(message: string) {
  try {
    mkdirSync(dirname(DEBUG_LOG), { recursive: true })
    appendFileSync(DEBUG_LOG, `${new Date().toISOString()} ${message}\n`)
  } catch {}
}

/** Read existing omniroute settings so an install keeps its own endpoint and key. */
function readExistingSettings(): { baseURL?: string; apiKey?: string } {
  try {
    const config = JSON.parse(readFileSync(CONFIG_PATH, "utf8"))
    const v2 = config.providers?.[PROVIDER_ID]?.settings
    const v1 = config.provider?.[PROVIDER_ID]?.options
    const source = v2 ?? v1
    if (!source || typeof source !== "object") return {}
    return {
      baseURL: typeof source.baseURL === "string" ? source.baseURL : undefined,
      apiKey: typeof source.apiKey === "string" ? source.apiKey : undefined,
    }
  } catch {}
  return {}
}

/**
 * Gateway root without a trailing `/v1`. Inherited from whatever the config
 * already declares, so a LAN endpoint such as `http://192.168.1.111:20123/v1`
 * keeps working unchanged.
 */
function resolveBase(): string {
  const { baseURL } = readExistingSettings()
  if (baseURL) return baseURL.replace(/\/+$/, "").replace(/\/v1$/, "")
  return DEFAULT_BASE
}

/** Resolve the omniroute API key: environment, then config, then saved credentials. */
function apiKey(): string | undefined {
  const fromEnv = process.env.OMNIROUTE_API_KEY
  if (fromEnv) return fromEnv

  const fromConfig = readExistingSettings().apiKey
  if (fromConfig) return fromConfig

  try {
    const auth = JSON.parse(
      readFileSync(join(homedir(), ".local", "share", "opencode", "auth.json"), "utf8"),
    )
    const entry = auth?.[PROVIDER_ID]
    if (entry?.type === "api" && typeof entry.key === "string") return entry.key
  } catch {}
  return undefined
}

type ModelEntry = {
  id?: string
  name?: string
  type?: string
  context_length?: number
  max_input_tokens?: number
  max_output_tokens?: number
  input_modalities?: string[]
  output_modalities?: string[]
  supported_sizes?: string[]
  capabilities?: { reasoning?: boolean }
}

/** Fetch the model inventory from the gateway. */
async function fetchInventory(): Promise<ModelEntry[]> {
  const key = apiKey()
  if (!key) throw new Error("no omniroute credential (set OMNIROUTE_API_KEY or run /connect)")

  const response = await fetch(`${resolveBase()}/v1/models`, {
    headers: { Authorization: `Bearer ${key}` },
  })
  if (!response.ok) throw new Error(`/v1/models returned ${response.status}`)

  const body = (await response.json()) as { data?: ModelEntry[] }
  return Array.isArray(body?.data) ? body.data : []
}

/** Build the V2 models map, marking image models and defaulting reasoning on for chat models. */
function buildModels(entries: ModelEntry[]): Record<string, any> {
  const models: Record<string, any> = {}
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

    const model: any = {
      name: entry.name || entry.id,
      limit: {
        context: entry.context_length! > 0 ? entry.context_length! : DEFAULT_CONTEXT,
        output: entry.max_output_tokens! > 0 ? entry.max_output_tokens! : DEFAULT_OUTPUT,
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

/** Rewrite the omniroute block in config; skips the write when nothing changed. */
function writeConfig(models: Record<string, any>): number {
  let text = readFileSync(CONFIG_PATH, "utf8")
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1)

  let config: any
  try {
    config = JSON.parse(text)
  } catch {
    throw new Error(`${CONFIG_PATH} is not valid JSON, refusing to rewrite it`)
  }

  // Migrate omniroute from the V1 `provider` shape to V2 `providers` when
  // present, carrying over its endpoint and key. Other V1 providers (for
  // example a second gateway) are left completely untouched.
  const v1Entry = config.provider?.[PROVIDER_ID]
  if (v1Entry) {
    delete config.provider[PROVIDER_ID]
    if (Object.keys(config.provider).length === 0) delete config.provider
  }

  const inherited = v1Entry?.options ?? {}

  config.providers = config.providers ?? {}
  config.providers[PROVIDER_ID] = {
    name: v1Entry?.name ?? PROVIDER_NAME,
    package: v1Entry?.npm ?? v1Entry?.package ?? PACKAGE,
    settings: {
      baseURL: resolveBase() + "/v1",
      // Keep an explicitly configured key; OpenCode strips it on save otherwise.
      ...(inherited.apiKey || readExistingSettings().apiKey
        ? { apiKey: inherited.apiKey ?? readExistingSettings().apiKey }
        : {}),
    },
    models,
  }

  const output = JSON.stringify(config, null, 2) + "\n"
  if (output === text) return Object.keys(models).length

  const temp = `${CONFIG_PATH}.omniroute-sync.tmp`
  writeFileSync(temp, output, "utf8")
  renameSync(temp, CONFIG_PATH)
  return Object.keys(models).length
}

type SearchResult = {
  url: string
  title?: string
  content?: string
  snippet?: string
  published_at?: string
}

/** Register /v1/search as an OpenCode web search provider. */
async function registerWebSearch(ctx: any) {
  const key = apiKey()
  if (!key) {
    trace("websearch: no omniroute credential; provider not registered")
    return
  }

  await ctx.websearch.transform((editor: any) => {
    editor.add({
      id: PROVIDER_ID,
      name: PROVIDER_NAME,
      execute: async ({ query }: { query: string }, { signal }: { signal: AbortSignal }) => {
        const response = await fetch(`${resolveBase()}/v1/search`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${key}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ query, max_results: 10 }),
          signal,
        })
        if (!response.ok) {
          throw new Error(`omniroute search returned ${response.status}`)
        }
        const body = (await response.json()) as { results?: SearchResult[] }
        return (body.results ?? []).map((result) => ({
          url: result.url,
          title: result.title ?? result.url,
          content: result.content ?? result.snippet ?? "",
          time: result.published_at ? { published: result.published_at } : {},
        }))
      },
    })
    trace("websearch: omniroute provider registered")
  })
}

let lastSync = 0

/** Sync the model inventory in-process; failures keep the last config. */
async function runSync(): Promise<void> {
  const now = Date.now()
  if (now - lastSync < MIN_SYNC_GAP) return
  lastSync = now

  try {
    const entries = await fetchInventory()
    const count = writeConfig(buildModels(entries))
    trace(`sync: ${count} models`)
  } catch (error) {
    trace(`sync failed: ${error}`)
  }
}

export default {
  id: "omniroute-discovery",
  async setup(ctx: any) {
    trace("plugin loaded (in-process sync)")
    await registerWebSearch(ctx).catch((error) => trace(`websearch failed: ${error}`))
    await runSync()

    const timer = setInterval(() => {
      void runSync()
    }, SYNC_INTERVAL)

    return () => {
      clearInterval(timer)
      trace("disposed")
    }
  },
}
