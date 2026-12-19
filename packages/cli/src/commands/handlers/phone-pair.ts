// `castcode pair`: connect this computer to a phone running TokenCast.
//
// Shows a QR code holding tokencast://pair?u=<one-shot pairing URL>&t=<token>&n=<computer name>. TokenCast scans
// it and POSTs its base URL, API key and model to that URL. CastCode checks that it can reach the phone, saves the
// phone as the "tokencast" provider in its global config, and answers with a one-time sign-in link for its own web
// interface so the phone can drive the same sessions the terminal shows.
//
// Newer phones also send `baseURLs`, every address they can be reached at. CastCode saves them (phone.json) and picks
// the best path now and on every start: USB cable (adb forward), Wi-Fi, mDNS, the internet bridge, the phone's tunnel.
// The bridge is set up whenever this computer can open an internet route, so CastCode can fall back to it later.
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
import { PhoneBridge } from "../../services/phone-bridge"
import { PhonePath } from "../../services/phone-path"

const WAIT_MS = 5 * 60_000

interface PhoneOffer {
  token: string
  baseURL: string
  apiKey: string
  device?: string
  model: { id: string; name?: string; context?: number; output?: number; router?: boolean }
  /** TokenCast 0.6.2+: every address the phone can be reached at, best first. */
  baseURLs?: { kind?: string; url?: string }[]
  port?: number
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
    type Paired = PhoneOffer & { reached: string; path: PhonePath.Kind; ms?: number }
    let finish!: (offer: Paired) => void
    const done = new Promise<Paired>((resolve) => (finish = resolve))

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
        const viaTunnel = /opentunnel\./.test(req.headers.get("host") ?? "")
        const from = viaTunnel ? undefined : srv.requestIP(req)?.address?.replace(/^::ffff:/, "")
        const phone: PhonePath.State = {
          apiKey: offer.apiKey,
          device: offer.device,
          port: offer.port,
          candidates: PhonePath.fromOffer(offer, from),
        }
        // The bridge is not probed here: the phone learns its new secret from this reply, so it cannot answer yet.
        const fresh = PhoneBridge.fresh(endpoint.url)
        const [{ chosen }, pairing, bridgeWeb] = await Promise.all([
          PhonePath.survey(phone),
          client.server.pair(),
          // The fallback for routers that keep devices apart: the phone dials out to this computer and polls.
          // Set up whenever possible, so the link can switch to it later on its own.
          PhoneBridge.publicURL(fresh.route).catch(() => undefined),
        ])
        if (!chosen && !bridgeWeb)
          return json({ error: "Could not reach the phone, and could not open an internet route on the computer" }, 502)
        PhonePath.write({
          ...phone,
          chosen: chosen ? { kind: chosen.kind, url: chosen.url, ms: chosen.ms!, at: Date.now() } : undefined,
        })
        // CastCode always talks to the local phone link, which picks the path for each request.
        savePhone({ ...offer, baseURL: PhoneBridge.LOCAL_URL })
        if (bridgeWeb) PhoneBridge.write(fresh)
        else await PhoneBridge.clear()
        void PhoneBridge.restart()
        finish({ ...offer, reached: chosen?.url ?? "the internet bridge", path: chosen?.kind ?? "bridge", ms: chosen?.ms })
        // The phone reached this computer over the LAN unless the request came through the tunnel or the USB cable
        // (adb reverse); then it gets the internet address, which works on any network.
        const site = (viaTunnel || from === "127.0.0.1") && bridgeWeb ? bridgeWeb : web
        return json({
          name,
          web: site,
          connect: new URL(`/auth/connect/${pairing.code}`, site).href,
          user: "opencode",
          password,
          ...(bridgeWeb ? { bridge: `${bridgeWeb}/bridge`, secret: fresh.secret } : {}),
        })
      },
    })

    // A phone with TokenCast on a USB cable (USB debugging on) pairs with no scan: adb reverse brings the pairing
    // listener to the phone's localhost, and the same tokencast:// link opens TokenCast there.
    const pairPort = server.port!
    const cable = yield* Effect.promise(() => pairOverUsb(pairPort, token, name))
    let result = cable ? yield* Effect.promise(() => Promise.race([done, Bun.sleep(45_000).then(() => undefined)])) : undefined
    if (cable && !result) process.stdout.write(`  The phone did not answer over the cable; scan the code instead.${EOL}`)

    // Routers that keep Wi-Fi devices apart block the LAN address, so the QR also carries an internet address
    // (OpenTunnel) for the pairing listener; the phone tries the LAN first.
    if (!result) process.stdout.write(`  Opening an internet route in case your Wi-Fi keeps devices apart...${EOL}`)
    const pairRoute = `pair-${randomBytes(5).toString("hex")}`
    const pairTunnel = result
      ? undefined
      : yield* Effect.promise(() => PhoneBridge.attach({ [pairRoute]: `127.0.0.1:${server.port}` }).catch(() => undefined))
    const remotePair = pairTunnel?.urls[pairRoute]
    const link =
      `tokencast://pair?u=${encodeURIComponent(`http://${lanHost}:${server.port}`)}` +
      (remotePair ? `&r=${encodeURIComponent(remotePair)}` : "") +
      `&t=${token}&n=${encodeURIComponent(name)}`
    if (!result) process.stdout.write(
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

    result ??= yield* Effect.promise(() =>
      Promise.race([done, new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), WAIT_MS))]),
    )
    // Give the reply time to reach the phone before closing the listener.
    yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 500)))
    server.stop(true)
    yield* Effect.promise(() => pairTunnel?.close() ?? Promise.resolve())
    if (cable) yield* Effect.promise(() => PhonePath.sh([cable.adb, "-s", cable.serial, "reverse", "--remove", `tcp:${pairPort}`]))
    if (!result) return yield* Effect.fail(new Error("No phone answered in time. Run castcode pair again."))
    if (result.path === "bridge") {
      process.stdout.write(`  Neither a USB cable nor Wi-Fi reaches the phone, so CastCode goes through the internet.${EOL}`)
      const ok = yield* Effect.promise(() => waitForPhone())
      process.stdout.write(
        (ok ? "  Connected over the internet (bridge)." : "  The bridge is up; the phone will connect when TokenCast's server is on.") + EOL,
      )
    } else process.stdout.write(`  Connected over ${PhonePath.label(result.path)} (${result.ms} ms)${EOL}`)
    process.stdout.write(
      [
        `  Paired with ${result.device || "your phone"}.`,
        result.model.router
          ? `  Model: auto, the phone's free cloud providers first and its own model as backup, at ${result.reached}`
          : `  Model: ${result.model.name ?? result.model.id} at ${result.reached}`,
        "  CastCode picks the best path on each start: USB cable, then Wi-Fi, then the internet. See castcode phone status.",
        "",
        "  Type castcode in any project folder to start coding with it.",
        "  On the phone, tap Open CastCode to follow along or send prompts.",
        "",
      ].join(EOL) + EOL,
    )
  }),
)

/** Opens TokenCast's pairing on a phone attached over USB. Returns undefined when there is none. */
async function pairOverUsb(port: number, token: string, name: string) {
  const adb = PhonePath.adbPath()
  if (!adb) return undefined
  const devices = (await PhonePath.usbDevices(adb)).filter((d) => d.state === "device")
  for (const { serial } of devices) {
    if (!(await PhonePath.hasTokenCast(serial, adb))) continue
    if (!(await PhonePath.sh([adb, "-s", serial, "reverse", `tcp:${port}`, `tcp:${port}`])).ok) continue
    const link =
      `tokencast://pair?u=${encodeURIComponent(`http://127.0.0.1:${port}`)}&t=${token}&n=${encodeURIComponent(name)}`.replace(/'/g, "%27")
    const opened = await PhonePath.sh([
      adb,
      "-s",
      serial,
      "shell",
      `am start -a android.intent.action.VIEW -d '${link}' dev.tokencast`,
    ])
    if (!opened.ok || /Error/.test(opened.out + opened.err)) {
      await PhonePath.sh([adb, "-s", serial, "reverse", "--remove", `tcp:${port}`])
      continue
    }
    process.stdout.write(`  Found TokenCast on the phone on the USB cable; pairing over the cable. Confirm on the phone if it asks.${EOL}`)
    return { adb, serial }
  }
  return undefined
}

async function waitForPhone() {
  for (let i = 0; i < 60; i++) {
    const status = await fetch(`http://127.0.0.1:${PhoneBridge.LOCAL_PORT}/__bridge/status`)
      .then((r) => r.json() as Promise<{ phone: boolean }>)
      .catch(() => undefined)
    if (status?.phone) return true
    await Bun.sleep(1000)
  }
  return false
}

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
        name: offer.model.router ? "Free cloud models via my phone" : `${offer.model.name ?? offer.model.id} on my phone`,
        limit: { context, output: Math.min(offer.model.output ?? 2048, Math.floor(context / 4)) },
      },
    },
  })
  set(["model"], `tokencast/${offer.model.id}`)
  // The router serves big free cloud models (the phone's own model is only the backup), so they get the full agent;
  // a small model on the phone alone gets the compact "phone" agent.
  set(["default_agent"], offer.model.router ? "build" : "phone")
  writeFileSync(file, text)
}
