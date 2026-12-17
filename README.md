<p align="center">
  <img src="docs/media/castcode-banner.svg" alt="CastCode by Aerless AI: code with the AI on your phone. A coding agent for your terminal that runs on the model in your pocket. Scan one QR code to connect." width="100%">
</p>

<p align="center">
  <a href="https://github.com/izevo/castcode/releases/latest"><img alt="Latest release" src="https://img.shields.io/github/v/release/izevo/castcode?style=for-the-badge&label=release&color=D41F26&labelColor=1C1C1E"></a>
  <a href="LICENSE"><img alt="MIT License" src="https://img.shields.io/badge/license-MIT-F2F2F2?style=for-the-badge&labelColor=1C1C1E"></a>
  <a href="https://github.com/anomalyco/opencode"><img alt="Fork of OpenCode" src="https://img.shields.io/badge/fork%20of-opencode-F2F2F2?style=for-the-badge&labelColor=1C1C1E"></a>
  <a href="https://github.com/izevo/tokencast"><img alt="Pairs with TokenCast" src="https://img.shields.io/badge/pairs%20with-TokenCast-D41F26?style=for-the-badge&labelColor=1C1C1E"></a>
</p>

<p align="center">
  <a href="https://aerless.ai"><img src="https://raw.githubusercontent.com/izevo/tokencast/main/docs/media/made-by-aerless.svg" alt="Made by Aerless AI" height="56"></a>
</p>

<br>

CastCode is a coding agent for your terminal that runs on the language model on your phone. It is a fork of [OpenCode](https://github.com/anomalyco/opencode) v2.5.1, tuned for the small models that [TokenCast](https://github.com/izevo/tokencast) serves from an Android phone over your Wi-Fi. Run `castcode pair`, scan the code with the phone, and the agent writes code with a model that never leaves your house.

## Install

macOS, Linux and WSL:

```bash
curl -fsSL https://github.com/izevo/castcode/releases/latest/download/install.sh | sh
```

Windows (PowerShell):

```powershell
irm https://github.com/izevo/castcode/releases/latest/download/install.ps1 | iex
```

It installs one file, `castcode`, into `~/.castcode/bin` and adds that folder to your PATH. No admin rights needed.

## Pair with your phone

1. Install [TokenCast](https://github.com/izevo/tokencast/releases/latest/download/TokenCast.apk) 0.5.0 or later on an Android phone, pick a model and tap **Turn on**.
2. On the computer, run:

   ```bash
   castcode pair
   ```

3. In TokenCast, open **Server → CastCode → Scan pairing code** and point the camera at the code in your terminal.

CastCode checks that it can reach the phone (directly on your Wi-Fi, or through the internet bridge when the router keeps devices apart), then saves it as the `tokencast` provider with the `phone` agent as the default. Type `castcode` in any project folder to start.

## Drive it from your phone

After pairing, **Open CastCode** in TokenCast shows CastCode's web interface with the same sessions as your terminal. You can read what the agent is doing, approve steps and send new prompts from the couch. To make this work, `castcode pair` lets CastCode's background service listen on your network, protected by a password that only paired devices get.

## What's built in

- **Phone agent.** A short system prompt and only the core tools: read, grep, glob, edit, shell, skill, webfetch, websearch and question. Small models get less to read and fewer ways to go wrong.
- **Six skills**, ready without setup: `fix-bug`, `write-tests`, `web-research`, `git-commit`, `explain-code` and `new-project`. The agent loads one when the task fits.
- **Web access.** `websearch` works without an API key through Exa's public endpoint, and `webfetch` reads any page as markdown.
- **Everything else from OpenCode.** Other agents, MCP servers, plugins and every other provider and model. Switch with `/models` when a job needs a bigger model.

## Honest expectations

Phone models are small. Qwen3 1.7B to 4B is the useful range for coding; 0.6B models answer quickly but lose track of multi-step work. Give the model room: set TokenCast to 16K context with one request at a time (it offers this when you pair). The first reply in a session waits while the phone reads the prompt, and later replies are faster because the phone keeps it cached. For large refactors, switch to a bigger model with `/models`.

## Runs next to OpenCode

CastCode keeps its own config in `~/.config/castcode`, its own sessions and data, and its own background service port, so it doesn't touch an OpenCode install on the same machine. It never checks opencode.ai for updates; to update, run the install command again.

## Wi-Fi that keeps devices apart

Many routers, offices and hotels block devices on the same Wi-Fi from talking to each other. CastCode handles this for you: the pairing code also carries a private internet address, and when the computer cannot reach the phone directly, `castcode pair` switches to the internet bridge.

- The phone dials out to your computer over HTTPS and asks for work; nothing listens on the phone, and no ports are opened on your router.
- CastCode sends model requests to the bridge on `127.0.0.1`, the phone runs them on its own model and streams the answer back.
- **Open CastCode** on the phone works through the same address, still behind CastCode's password.
- The bridge starts by itself whenever you run `castcode`. It needs TokenCast 0.5.0 or later.

The bridge uses [OpenTunnel](https://opentunnel.xyz) for the internet address. Your prompts travel to your own computer through it, encrypted with HTTPS; if you would rather keep everything on your network, use USB or a phone hotspot.

## Phone on USB instead of Wi-Fi

```bash
adb forward tcp:8080 tcp:8080
```

```bash
CASTCODE_PHONE_URL=http://127.0.0.1:8080/v1 castcode pair
```

## Build from source

Needs [Bun](https://bun.sh).

```bash
bun install
cd packages/cli
OPENCODE_CHANNEL=latest OPENCODE_VERSION=0.1.0 bun run script/build.ts --single
```

The binary lands in `packages/cli/dist/cli-<os>-<arch>/bin/castcode`.

## Credits and license

CastCode is made by **[Aerless AI](https://aerless.ai)** and released under the [MIT License](LICENSE). It is built on [OpenCode](https://github.com/anomalyco/opencode) by Anomaly, also MIT; their copyright notice is kept in the license. Phone inference comes from [TokenCast](https://github.com/izevo/tokencast) and [llama.cpp](https://github.com/ggml-org/llama.cpp).

<br>

<p align="center">
  <a href="https://aerless.ai"><img src="https://raw.githubusercontent.com/izevo/tokencast/main/docs/media/aerless-mark.svg" alt="Aerless AI" height="28"></a><br>
  <sub>Made by <a href="https://aerless.ai">Aerless AI</a></sub>
</p>
