// `castcode pair`: connect this computer to a phone running TokenCast.
//
// Shows a QR code holding tokencast://pair?u=<one-shot pairing URL>&t=<token>&n=<computer name>. TokenCast scans
// it and POSTs its base URL, API key and model to that URL. CastCode checks that it can reach the phone, saves the
// phone as the "tokencast" provider in its global config, and answers with a one-time sign-in link for its own web
// interface so the phone can drive the same sessions the terminal shows.
import { EOL, hostname, networkInterfaces } from "os"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "fs"
import { join } from "path"
import { randomBytes, timingSafeEqual } from "crypto"
import { Effect, Option } from "effect"
import { applyEdits, modify } from "jsonc-parser"
import { Service } from "@opencode/client/effect/service"
import { OpenCode } from "@opencode/client/promise"
import { Global } from "@opencode/util/global"
import { renderUnicodeCompact } from "@opencode/util/qr"
import { Commands } from "../commands"
import { Runtime } from "../../framework/runtime"
import { ServiceConfig } from "../../services/service-config"
import { isLoopback, serverURLs } from "../../services/service-urls"

const WAIT_MS = 5 * 60_000

interface PhoneOffer {
  token: string
  baseURL: string
  apiKey: string
  device?: string
  model: { id: string; name?: string; context?: number; output?: number }
}

export default Runtime.handler(
  Commands.commands.pair,
  Effect.fn("cli.phone-pair")(function* (input: Runtime.Input<typeof Commands.commands.pair>) {
    if (input.remote || Option.isSome(input.url))
      return yield* Effect.fail(new Error("castcode pair connects a phone on your Wi-Fi; --remote and --url are not supported"))

    let config = yield* ServiceConfig.read()
    if (config.disabled === true)
      return yield* Effect.fail(new Error("Pairing needs the background service; run `castcode service unset disabled` first"))
    // The phone has to reach this computer, so the service listens on the network (password protected).
    if (config.hostname !== "0.0.0.0") {
      process.stdout.write(`  Letting devices on your network reach CastCode (password protected)...${EOL}`)
      yield* ServiceConfig.set("hostname", "0.0.0.0")
      config = yield* ServiceConfig.read()
    }
    const endpoint = yield* Service.ensure(yield* ServiceConfig.options())
    const client = OpenCode.make({ baseUrl: endpoint.url, headers: Service.headers(endpoint) })
    const urls = (yield* serverURLs(client, Option.none())).filter((url) => !isLoopback(new URL(url).hostname))
    const web = pickLan(urls)
    if (!web) return yield* Effect.fail(new Error("This computer has no network address. Connect it to the same Wi-Fi as the phone."))
    const password = yield* ServiceConfig.password()
    const lanHost = new URL(web).hostname

    const token = randomBytes(18).toString("base64url")
    const name = hostname().replace(/\.local$/, "")
    let finish!: (offer: PhoneOffer & { reached: string }) => void
    const done = new Promise<PhoneOffer & { reached: string }>((resolve) => (finish = resolve))

    const server = Bun.serve({
      hostname: "0.0.0.0",
      port: 0,
      async fetch(req, srv) {
        const url = new URL(req.url)
        if (req.method !== "POST" || url.pathname !== "/pair") return json({ error: "Not found" }, 404)
        const offer = (await req.json().catch(() => undefined)) as PhoneOffer | undefined
        if (!offer || typeof offer.token !== "string" || !same(offer.token, token))
          return json({ error: "This pairing code is not valid any more. Run castcode pair again." }, 403)
        if (typeof offer.baseURL !== "string" || typeof offer.apiKey !== "string" || !offer.model?.id)
          return json({ error: "The phone sent incomplete details" }, 400)
        const from = srv.requestIP(req)?.address?.replace(/^::ffff:/, "")
        const reached = await reachPhone(offer, from)
        if (!reached)
          return json({ error: `This computer cannot reach the phone at ${offer.baseURL}. Are both on the same Wi-Fi?` }, 502)
        savePhone({ ...offer, baseURL: reached })
        const pairing = await client.server.pair()
        finish({ ...offer, reached })
        return json({
          name,
          web,
          connect: new URL(`/auth/connect/${pairing.code}`, web).href,
          user: "opencode",
          password,
        })
      },
    })

    const link = `tokencast://pair?u=${encodeURIComponent(`http://${lanHost}:${server.port}`)}&t=${token}&n=${encodeURIComponent(name)}`
    process.stdout.write(
      [
        "",
        "  Pair with your phone",
        "",
        "  1. Open TokenCast on the phone (same Wi-Fi as this computer).",
        "  2. Server tab → CastCode → Scan pairing code.",
        "",
        renderUnicodeCompact(link, { border: 2 })
          .split("\n")
          .map((line) => "  " + line)
          .join(EOL),
        "",
        `  Waiting for the phone... (code works for ${WAIT_MS / 60_000} minutes)`,
        "",
      ].join(EOL) + EOL,
    )
    if (process.env.CASTCODE_DEBUG_PAIR) process.stdout.write(`  ${link}${EOL}`)

    const result = yield* Effect.promise(() =>
      Promise.race([done, new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), WAIT_MS))]),
    )
    // Give the reply time to reach the phone before closing the listener.
    yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 500)))
    server.stop(true)
    if (!result) return yield* Effect.fail(new Error("No phone answered in time. Run castcode pair again."))
    process.stdout.write(
      [
        `  Paired with ${result.device || "your phone"}.`,
        `  Model: ${result.model.name ?? result.model.id} at ${result.reached}`,
        "",
        "  Type castcode in any project folder to start coding with it.",
        "  On the phone, tap Open CastCode to follow along or send prompts.",
        "",
      ].join(EOL) + EOL,
    )
  }),
)

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })
}

function same(a: string, b: string) {
  const x = Buffer.from(a)
  const y = Buffer.from(b)
  return x.length === y.length && timingSafeEqual(x, y)
}

// Prefer the Wi-Fi/Ethernet address in a private range over VPN or virtual adapters.
function pickLan(urls: string[]) {
  const priv = (h: string) => /^(192\.168\.|10\.|172\.(1[6-9]|2\d|3[01])\.)/.test(h)
  const ordered = [...urls].sort((a, b) => Number(priv(new URL(b).hostname)) - Number(priv(new URL(a).hostname)))
  const found = ordered.find((url) => new URL(url).hostname.includes(".")) ?? ordered[0]
  if (found) return found.replace(/\/+$/, "")
  for (const list of Object.values(networkInterfaces()))
    for (const item of list ?? []) if (item.family === "IPv4" && !item.internal) return `http://${item.address}`
  return undefined
}

// The phone reports its Wi-Fi address; when that is wrong (several networks, USB forwarding), try the address the
// request came from. CASTCODE_PHONE_URL forces one, e.g. http://127.0.0.1:8080/v1 after `adb forward tcp:8080 tcp:8080`.
async function reachPhone(offer: PhoneOffer, from: string | undefined) {
  const reported = offer.baseURL.replace(/\/+$/, "")
  const candidates = process.env.CASTCODE_PHONE_URL ? [process.env.CASTCODE_PHONE_URL.replace(/\/+$/, "")] : [reported]
  if (!process.env.CASTCODE_PHONE_URL && from) {
    const u = new URL(reported)
    candidates.push(`${u.protocol}//${from.includes(":") ? `[${from}]` : from}:${u.port || 8080}${u.pathname}`)
  }
  for (const base of candidates) {
    const ok = await fetch(`${base}/models`, {
      headers: { authorization: `Bearer ${offer.apiKey}` },
      signal: AbortSignal.timeout(5000),
    })
      .then((res) => res.ok)
      .catch(() => false)
    if (ok) return base
  }
  return undefined
}

function savePhone(offer: PhoneOffer) {
  const dir = process.env.OPENCODE_CONFIG_DIR ?? Global.Path.config
  mkdirSync(dir, { recursive: true })
  const file = [join(dir, "opencode.jsonc"), join(dir, "opencode.json")].find(existsSync) ?? join(dir, "opencode.json")
  let text = existsSync(file) ? readFileSync(file, "utf8") : "{}"
  const context = Math.max(4096, offer.model.context ?? 8192)
  const set = (path: (string | number)[], value: unknown) => {
    text = applyEdits(text, modify(text, path, value, { formattingOptions: { insertSpaces: true, tabSize: 2 } }))
  }
  set(["$schema"], "https://opencode.ai/config.json")
  set(["providers", "tokencast"], {
    name: `TokenCast (${offer.device || "phone"})`,
    package: "@opencode/ai/providers/openai-compatible",
    settings: { baseURL: offer.baseURL, apiKey: offer.apiKey },
    models: {
      [offer.model.id]: {
        name: `${offer.model.name ?? offer.model.id} on my phone`,
        limit: { context, output: Math.min(offer.model.output ?? 2048, Math.floor(context / 4)) },
      },
    },
  })
  set(["model"], `tokencast/${offer.model.id}`)
  set(["default_agent"], "phone")
  writeFileSync(file, text)
}
