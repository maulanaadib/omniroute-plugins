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
const BASE_URL = "https://omniroute.domainbot.my.id"
const CONFIG_PATH = join(homedir(), ".config", "opencode", "opencode.jsonc")

/** Refresh the inventory every 30 minutes. */
const SYNC_INTERVAL = 30 * 60 * 1000
const MIN_SYNC_GAP = 60 * 1000

const DEFAULT_CONTEXT = 200_000
const DEFAULT_OUTPUT = 32_000

const DEBUG_LOG = join(homedir(), ".local", "share", "opencode", "omniroute-discovery.log")

function trace(message: string) {
  try {
    mkdirSync(dirname(DEBUG_LOG), { recursive: true })
    appendFileSync(DEBUG_LOG, `${new Date().toISOString()} ${message}\n`)
  } catch {}
}

/** Resolve the omniroute API key: environment first, then saved credentials. */
function apiKey(): string | undefined {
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

type ModelEntry = {
  id?: string
  name?: string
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

  const response = await fetch(`${BASE_URL}/v1/models`, {
    headers: { Authorization: `Bearer ${key}` },
  })
  if (!response.ok) throw new Error(`/v1/models returned ${response.status}`)

  const body = (await response.json()) as { data?: ModelEntry[] }
  return Array.isArray(body?.data) ? body.data : []
}

/** Build the V2 models map, marking image models so OpenCode can call them. */
function buildModels(entries: ModelEntry[]): Record<string, any> {
  const models: Record<string, any> = {}
  for (const entry of entries) {
    if (!entry?.id) continue
    const output = Array.isArray(entry.output_modalities) ? entry.output_modalities : []
    const isImage = output.includes("image") && !output.includes("text")

    const model: any = {
      name: entry.name || entry.id,
      limit: {
        context: entry.context_length! > 0 ? entry.context_length! : DEFAULT_CONTEXT,
        output: entry.max_output_tokens! > 0 ? entry.max_output_tokens! : DEFAULT_OUTPUT,
      },
      reasoning: entry.capabilities?.reasoning === true,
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
        const response = await fetch(`${BASE_URL}/v1/search`, {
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
