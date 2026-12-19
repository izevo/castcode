// Phone paths: every way this computer can reach the paired TokenCast phone, and which one answers best.
//
// `castcode pair` saves the addresses the phone reported (phone.json, next to the config, mode 0600 because it holds
// the key). The phone link (`castcode bridge`, see phone-bridge.ts) probes them and sends each model request down the
// best path, in this order:
//   1. USB cable: `adb forward tcp:<free port> tcp:8080`, then localhost (~10 ms; works with Wi-Fi exposure off)
//   2. Wi-Fi / LAN at the addresses the phone reported, then at addresses found with mDNS (`_tokencast._tcp`).
//      Routers with client isolation still pass mDNS, so a discovered address is only a hint until it answers.
//   3. The phone's own internet tunnel (Cloudflare quick tunnel), ~0.3 s
//   4. The bridge: the phone dials out to this computer through OpenTunnel and long-polls, ~1.2 s
// Probes run at the same time; answers are taken in rank order, so USB wins over Wi-Fi even when both answer.
export * as PhonePath from "./phone-path"

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { homedir } from "node:os"
import { lookup } from "node:dns/promises"
import { applyEdits, modify, parse } from "jsonc-parser"
import { Global } from "@opencode/util/global"

export type Kind = "manual" | "usb" | "usb-tether" | "wifi" | "lan" | "mdns" | "tunnel" | "bridge"

export interface Candidate {
  kind: Kind
  url: string
}

export interface Probe extends Candidate {
  /** Round trip in ms when the phone answered. */
  ms?: number
  error?: string
}

export interface State {
  apiKey: string
  device?: string
  /** The phone's server port (8080). */
  port?: number
  /** Addresses the phone reported, best first. */
  candidates: Candidate[]
  chosen?: { kind: Kind; url: string; ms: number; at: number }
}

/** Per-probe timeout for direct paths; the tunnel crosses the internet and gets longer. */
export const TIMEOUT = 1500
const TUNNEL_TIMEOUT = 4000

const dir = () => process.env.OPENCODE_CONFIG_DIR ?? Global.Path.config
export const file = () => join(dir(), "phone.json")

export function read(): State | undefined {
  try {
    const state = JSON.parse(readFileSync(file(), "utf8")) as State
    return typeof state.apiKey === "string" && Array.isArray(state.candidates) ? state : undefined
  } catch {
    return undefined
  }
}

export function write(state: State) {
  mkdirSync(dir(), { recursive: true })
  writeFileSync(file(), JSON.stringify(state, null, 2), { mode: 0o600 })
}

/** How the path reads in "Connected over …". */
export function label(kind: Kind) {
  switch (kind) {
    case "usb":
      return "USB cable"
    case "usb-tether":
      return "USB cable (tethering)"
    case "wifi":
    case "lan":
    case "mdns":
      return "Wi-Fi"
    case "tunnel":
      return "the internet"
    case "bridge":
      return "the internet (bridge)"
    case "manual":
      return "CASTCODE_PHONE_URL"
  }
}

const trim = (url: string) => url.replace(/\/+$/, "")
const isLoopback = (url: string) => {
  try {
    return ["127.0.0.1", "localhost", "[::1]"].includes(new URL(url).hostname)
  } catch {
    return false
  }
}

/** Ordered, de-duplicated candidates from a pairing offer. Old phones send only `baseURL`. */
export function fromOffer(
  offer: { baseURL?: string; baseURLs?: { kind?: string; url?: string }[]; port?: number },
  from?: string,
): Candidate[] {
  const out: Candidate[] = []
  const add = (kind: Kind, url: string) => {
    url = trim(url)
    if (!/^https?:\/\//.test(url) || isLoopback(url) || out.some((c) => c.url === url)) return
    out.push({ kind, url })
  }
  const known: Kind[] = ["usb-tether", "wifi", "lan", "tunnel"]
  for (const c of offer.baseURLs ?? [])
    if (typeof c?.url === "string" && c.kind !== "usb") add(known.includes(c.kind as Kind) ? (c.kind as Kind) : "lan", c.url)
  // 127.0.0.1 is the phone's own loopback, reached only through adb forward (found separately).
  if (offer.baseURL) add("wifi", offer.baseURL)
  // The address the pairing request came from, when the phone reported a wrong one (several networks).
  if (from && !["127.0.0.1", "::1"].includes(from)) add("lan", `http://${from.includes(":") ? `[${from}]` : from}:${offer.port ?? 8080}/v1`)
  return out
}

/** GET /models with the phone's key: proves this is a phone with our key and that its server is up. */
export async function probe(c: Candidate, key: string, signal?: AbortSignal, wait?: number): Promise<Probe> {
  const timeout = wait ?? (c.kind === "tunnel" ? TUNNEL_TIMEOUT : c.kind === "bridge" ? 6000 : TIMEOUT)
  const start = performance.now()
  try {
    const res = await fetch(`${trim(c.url)}/models`, {
      // The link's own address: ask it to go through the bridge, whatever path it uses for requests.
      headers: { authorization: `Bearer ${key}`, ...(c.kind === "bridge" ? { "x-castcode-path": "bridge" } : {}) },
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(timeout)]) : AbortSignal.timeout(timeout),
    })
    await res.arrayBuffer().catch(() => undefined)
    if (res.ok) return { ...c, ms: Math.max(1, Math.round(performance.now() - start)) }
    return { ...c, error: res.status === 401 ? "wrong key (another phone?)" : `answered ${res.status}` }
  } catch (error) {
    const name = (error as Error)?.name
    return { ...c, error: name === "TimeoutError" || name === "AbortError" ? "no answer" : "unreachable" }
  }
}

export async function sh(cmd: string[], timeout = 4000) {
  try {
    const proc = Bun.spawn(cmd, { stdin: "ignore", stdout: "pipe", stderr: "pipe" })
    const timer = setTimeout(() => proc.kill(), timeout)
    const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()])
    await proc.exited
    clearTimeout(timer)
    return { ok: proc.exitCode === 0, out, err }
  } catch {
    return { ok: false, out: "", err: "" }
  }
}

/** Reads a long-running command's output for `ms`, or until `done` says enough, then stops it. */
async function stream(cmd: string[], ms: number, done?: (text: string) => boolean, signal?: AbortSignal) {
  let proc: ReturnType<typeof Bun.spawn>
  try {
    proc = Bun.spawn(cmd, { stdin: "ignore", stdout: "pipe", stderr: "ignore" })
  } catch {
    return ""
  }
  let text = ""
  const stop = () => proc.kill()
  const timer = setTimeout(stop, ms)
  signal?.addEventListener("abort", stop)
  const decoder = new TextDecoder()
  try {
    for await (const chunk of proc.stdout as ReadableStream<Uint8Array>) {
      text += decoder.decode(chunk, { stream: true })
      if (done?.(text)) break
    }
  } catch {}
  clearTimeout(timer)
  signal?.removeEventListener("abort", stop)
  proc.kill()
  return text
}

/** adb on PATH, or in the usual Android SDK places. */
export function adbPath() {
  const found = Bun.which("adb")
  if (found) return found
  const sdk = [process.env.ANDROID_HOME, process.env.ANDROID_SDK_ROOT, join(homedir(), "Library/Android/sdk"), join(homedir(), "Android/Sdk")]
  for (const root of sdk) {
    const adb = root && join(root, "platform-tools", process.platform === "win32" ? "adb.exe" : "adb")
    if (adb && existsSync(adb)) return adb
  }
  return undefined
}

export interface UsbPhone {
  serial: string
  state: string
}

/** Attached Android devices (emulators left out). `state` is "device", "unauthorized" or "offline". */
export async function usbDevices(adb = adbPath()): Promise<UsbPhone[]> {
  if (!adb) return []
  const { out } = await sh([adb, "devices"])
  return out
    .split("\n")
    .slice(1)
    .map((line) => line.trim().split(/\s+/))
    .filter((parts) => parts[0] && parts[1] && !parts[0].startsWith("emulator-"))
    .map((parts) => ({ serial: parts[0]!, state: parts[1]! }))
}

export async function hasTokenCast(serial: string, adb = adbPath()) {
  if (!adb) return false
  const { out } = await sh([adb, "-s", serial, "shell", "pm", "list", "packages", "dev.tokencast"])
  return /package:dev\.tokencast\s*$/m.test(out)
}

export interface Forward extends Candidate {
  serial: string
  port: number
  created: boolean
}

/** USB: each attached phone with TokenCast gets (or already has) `adb forward tcp:<port> tcp:<phone port>`. */
export async function usb(phonePort = 8080): Promise<Forward[]> {
  const adb = adbPath()
  if (!adb) return []
  const devices = (await usbDevices(adb)).filter((d) => d.state === "device")
  if (devices.length === 0) return []
  const existing = (await sh([adb, "forward", "--list"])).out.split("\n").map((line) => line.trim().split(/\s+/))
  const out: Forward[] = []
  for (const { serial } of devices) {
    const found = existing.find((p) => p[0] === serial && p[2] === `tcp:${phonePort}` && p[1]?.startsWith("tcp:"))
    let port = found ? Number(found[1]!.slice(4)) : NaN
    if (!found) {
      if (!(await hasTokenCast(serial, adb))) continue
      // tcp:0 lets adb pick a free port and print it.
      port = Number((await sh([adb, "-s", serial, "forward", "tcp:0", `tcp:${phonePort}`])).out.trim())
    }
    if (Number.isInteger(port) && port > 0) out.push({ kind: "usb", url: `http://127.0.0.1:${port}/v1`, serial, port, created: !found })
  }
  return out
}

export async function unforward(f: Forward) {
  const adb = adbPath()
  if (adb && f.created) await sh([adb, "-s", f.serial, "forward", "--remove", `tcp:${f.port}`])
}

/**
 * LAN discovery: TokenCast advertises `_tokencast._tcp` with Android NSD. macOS: `dns-sd` (mDNSResponder needs no
 * local-network permission; raw multicast from Bun is blocked there). Linux: `avahi-browse`.
 */
export async function mdns(ms = TIMEOUT, signal?: AbortSignal): Promise<Candidate[]> {
  const found: Candidate[] = []
  const add = (host: string, port: number, path = "/v1") => {
    const url = `http://${host.includes(":") ? `[${host}]` : host}:${port}${path}`
    if (!found.some((c) => c.url === url)) found.push({ kind: "mdns", url })
  }
  if (process.platform === "darwin" && Bun.which("dns-sd")) {
    const browse = await stream(["dns-sd", "-B", "_tokencast._tcp", "local."], ms, undefined, signal)
    const names = [
      ...new Set(
        browse
          .split("\n")
          .map((line) => line.match(/\sAdd\s+\d+\s+\d+\s+\S+\s+\S+\s+(.+?)\s*$/)?.[1])
          .filter((name): name is string => !!name),
      ),
    ]
    await Promise.all(
      names.map(async (name) => {
        const info = await stream(
          ["dns-sd", "-L", name, "_tokencast._tcp", "local."],
          1500,
          (text) => /can be reached at [^\n]*\n[^\n]*\n/.test(text),
          signal,
        )
        const at = info.match(/can be reached at (\S+?)\.?:(\d+)/)
        if (!at) return
        const path = info.match(/\bpath=(\/\S*)/)?.[1] ?? "/v1"
        const ip = await Promise.race([
          lookup(at[1]!, { family: 4 }).then((r) => r.address),
          Bun.sleep(1500).then(() => undefined),
        ]).catch(() => undefined)
        if (ip) add(ip, Number(at[2]), path)
      }),
    )
  } else if (Bun.which("avahi-browse")) {
    const out = (await sh(["avahi-browse", "-rpt", "_tokencast._tcp"], ms + 1500)).out
    for (const line of out.split("\n")) {
      const f = line.split(";")
      if (f[0] === "=" && f[2] === "IPv4" && f[7] && f[8]) add(f[7], Number(f[8]))
    }
  }
  return found
}

/**
 * CASTCODE_PHONE_PATHS limits the paths, e.g. "usb,wifi" to never use the internet, or "wifi,bridge" to test the
 * fallback with the cable still in. Kinds: usb, usb-tether, wifi, lan, mdns, tunnel, bridge.
 */
export function allowed(kind: Kind) {
  const only = process.env.CASTCODE_PHONE_PATHS?.split(",").map((k) => k.trim()).filter(Boolean)
  return kind === "manual" || !only?.length || only.includes(kind)
}

/** Lower is better: the order paths are preferred in. */
export function rank(kind: Kind) {
  return ["manual", "usb", "usb-tether", "wifi", "lan", "mdns", "tunnel", "bridge"].indexOf(kind) - (kind === "lan" || kind === "mdns" ? 1 : 0)
}

export interface Survey {
  chosen?: Probe
  results: Probe[]
  forwards: Forward[]
}

/**
 * Probes the paths and returns the best that answers. With `all`, waits for every path (for `castcode phone status`).
 * `bridge` checks the bridge (the link passes its own poll queue); `skip` leaves out URLs known to be dead.
 */
export async function survey(
  state: State,
  opts: { all?: boolean; bridge?: (signal: AbortSignal) => Promise<Probe | undefined>; skip?: string[] } = {},
): Promise<Survey> {
  const key = state.apiKey
  const stop = new AbortController()
  const skip = new Set(opts.skip ?? [])
  const keep = (c: Candidate) => !skip.has(c.url) && allowed(c.kind)
  const manual = process.env.CASTCODE_PHONE_URL
  const direct = state.candidates.filter((c) => (c.kind === "usb-tether" || c.kind === "wifi" || c.kind === "lan") && keep(c))
  const tunnels = state.candidates.filter((c) => c.kind === "tunnel" && keep(c))
  const each = (list: Candidate[]) => Promise.all(list.map((c) => probe(c, key, stop.signal)))

  const forwards = allowed("usb") ? usb(state.port ?? 8080).catch(() => [] as Forward[]) : Promise.resolve([] as Forward[])
  const groups: Promise<Probe[]>[] = [
    manual ? each([{ kind: "manual", url: trim(manual) }]) : Promise.resolve([]),
    forwards.then((list) => each(list.filter(keep))),
    each(direct),
    (allowed("mdns") ? mdns(TIMEOUT, stop.signal) : Promise.resolve([])).then((found) => each(found.filter((c) => keep(c) && !direct.some((d) => d.url === c.url)))),
    each(tunnels),
    opts.bridge && allowed("bridge") ? opts.bridge(stop.signal).then((p) => (p ? [p] : [])) : Promise.resolve([]),
  ]
  const results: Probe[] = []
  let chosen: Probe | undefined
  for (const group of groups) {
    const answers = await group.catch(() => [] as Probe[])
    results.push(...answers)
    chosen ??= answers.find((r) => r.ms !== undefined)
    if (chosen && !opts.all) break
  }
  stop.abort()
  const made = await forwards
  // Forwards made for phones that did not answer are removed again.
  for (const f of made) if (f.created && !results.some((r) => r.url === f.url && r.ms !== undefined)) await unforward(f)
  return { chosen, results, forwards: made }
}

function configFile() {
  const d = dir()
  return [join(d, "opencode.jsonc"), join(d, "opencode.json")].find(existsSync) ?? join(d, "opencode.json")
}

/** The tokencast provider's baseURL, or undefined when there is no such provider. */
export function configuredBaseURL() {
  const path = configFile()
  if (!existsSync(path)) return undefined
  const config = parse(readFileSync(path, "utf8")) as { providers?: { tokencast?: { settings?: { baseURL?: string } } } }
  return config?.providers?.tokencast?.settings?.baseURL
}

/** Points the tokencast provider at `url`. Returns false when it already did or there is no such provider. */
export function setBaseURL(url: string, apiKey?: string) {
  const path = configFile()
  if (!existsSync(path)) return false
  let text = readFileSync(path, "utf8")
  const config = parse(text) as { providers?: { tokencast?: { settings?: { baseURL?: string; apiKey?: string } } } }
  const settings = config?.providers?.tokencast?.settings
  if (!config?.providers?.tokencast) return false
  if (settings?.baseURL === url && (apiKey === undefined || settings?.apiKey === apiKey)) return false
  const fmt = { formattingOptions: { insertSpaces: true, tabSize: 2 } }
  text = applyEdits(text, modify(text, ["providers", "tokencast", "settings", "baseURL"], url, fmt))
  if (apiKey !== undefined) text = applyEdits(text, modify(text, ["providers", "tokencast", "settings", "apiKey"], apiKey, fmt))
  writeFileSync(path, text)
  return true
}
