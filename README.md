# omniroute-plugins

OpenCode plugins for the [OmniRoute](https://omniroute.domainbot.my.id) AI gateway.

## omniroute-discovery

A server plugin for OpenCode 2 that registers the `omniroute` provider and keeps
it in sync with the gateway, so every model the gateway exposes shows up in
`/models` without any manual editing.

What it does:

- **Model auto-discovery** — reads `GET /v1/models` and writes the inventory
  into the `omniroute` provider's `models` map in `opencode.jsonc`.
- **Image models** — models whose output is image-only are registered with
  `type: "image"` and the image runtime package, so they can be called through
  OpenCode's image generation (for example `agnes/agnes-image-2.5-flash`).
- **Web search** — registers `omniroute` as a web search provider by wrapping
  `POST /v1/search`. The gateway's response is mapped to OpenCode's search
  result shape.
- **Light and headless** — everything runs in-process inside the OpenCode
  server. No child processes are spawned, so no terminal windows pop up, and
  the config file is only rewritten when the inventory actually changes.

The API key is resolved from the `OMNIROUTE_API_KEY` environment variable, or
from the credential saved by `/connect`. It is never written into the config
file.

### Install

Copy the plugin into your OpenCode plugins directory:

```sh
mkdir -p ~/.config/opencode/plugins
cp index.ts ~/.config/opencode/plugins/omniroute-discovery/index.ts
```

OpenCode loads plugins from `~/.config/opencode/plugins/` automatically.

### Configure

The gateway URL is set in the plugin source:

```ts
const BASE_URL = "https://omniroute.domainbot.my.id"
```

Point it at your own instance if you self-host.

## omniroute-sync.mjs

Standalone version of the model sync, for when no OpenCode server is running
(for example in a CI machine or a container that only edits config files).

```sh
node omniroute-sync.mjs
# omniroute: synced 183 models into ~/.config/opencode/opencode.jsonc
```

It reads the same `/v1/models` endpoint and writes the `providers.omniroute`
block, including `type: "image"` metadata for image models.

## Requirements

- OpenCode 2.x (for the plugin)
- Node.js 18+ (for the standalone script)
- An OmniRoute API key, either as `OMNIROUTE_API_KEY` or saved with `/connect`
