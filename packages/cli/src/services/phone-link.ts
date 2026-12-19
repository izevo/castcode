// What CastCode does with the paired phone at start and in `castcode phone status`.
export * as PhoneLink from "./phone-link"

import { PhoneBridge } from "./phone-bridge"
import { PhonePath } from "./phone-path"

interface LinkStatus {
  phone: boolean
  path?: PhonePath.Kind | null
  url?: string | null
  ms?: number | null
}

const base = `http://127.0.0.1:${PhoneBridge.LOCAL_PORT}`

async function linkStatus(probe = false, timeout = 1000) {
  return fetch(`${base}/${probe ? "__link/probe" : "__bridge/status"}`, {
    method: probe ? "POST" : "GET",
    signal: AbortSignal.timeout(timeout),
  })
    .then((r) => (r.ok ? (r.json() as Promise<LinkStatus>) : undefined))
    .catch(() => undefined)
}

/** Starts the link (or replaces an older bridge that cannot pick paths) and points the provider at it. */
async function ensureLink(phone: PhonePath.State) {
  PhonePath.setBaseURL(PhoneBridge.LOCAL_URL, phone.apiKey)
  const now = await linkStatus()
  if (now && !("path" in now)) return PhoneBridge.restart()
  return PhoneBridge.ensureRunning()
}

/**
 * Runs on every CastCode start: makes sure the phone link runs, has it pick the best path now and prints one line
 * saying which. Phones paired before CastCode 0.4.0 have no phone.json; for them the bridge runs as before.
 */
export async function connect(opts: { quiet?: boolean } = {}) {
  const phone = PhonePath.read()
  if (!phone) {
    await PhoneBridge.ensureRunning().catch(() => false)
    return undefined
  }
  const say = (line: string) => {
    if (!opts.quiet) process.stderr.write(line + "\n")
  }
  if (!(await ensureLink(phone).catch(() => false))) {
    say("Could not start the phone link. See castcode phone status.")
    return undefined
  }
  const status = await linkStatus(true, 15_000)
  if (!status?.path) {
    say("Phone not reachable over USB, Wi-Fi or the internet. Open TokenCast and turn its server on.")
    return undefined
  }
  say(`Connected over ${PhonePath.label(status.path)}${phone.device ? ` to ${phone.device}` : ""} (${status.ms} ms)`)
  return status
}

/** `castcode phone status`: every path with its latency, and the one in use. */
export async function status() {
  const phone = PhonePath.read()
  if (!phone) {
    if (PhoneBridge.exists())
      return "This phone was paired with an older CastCode and only uses the internet bridge. Run castcode pair again so CastCode can pick USB or Wi-Fi on its own.\n"
    return "No phone is paired. Run castcode pair.\n"
  }
  const linked = await ensureLink(phone).catch(() => false)
  const bridge = PhoneBridge.exists() && linked
  // The link picks first (it may add an adb forward), then every path is measured.
  const inUse = linked ? await linkStatus(true, 15_000) : undefined
  const { results } = await PhonePath.survey(phone, {
    all: true,
    bridge: bridge
      ? async () => {
          // A link that just started waits for the phone's next poll.
          for (let i = 0; i < 16 && !(await linkStatus())?.phone; i++) await Bun.sleep(500)
          return PhonePath.probe({ kind: "bridge", url: PhoneBridge.LOCAL_URL }, phone.apiKey)
        }
      : undefined,
  })
  const name: Record<PhonePath.Kind, string> = {
    manual: "CASTCODE_PHONE_URL",
    usb: "USB cable",
    "usb-tether": "USB tethering",
    wifi: "Wi-Fi",
    lan: "LAN",
    mdns: "Wi-Fi (mDNS)",
    tunnel: "Internet tunnel",
    bridge: "Internet bridge",
  }
  const order = Object.values(name)
  const rows: [string, string, string, boolean][] = results.map((r) => [
    name[r.kind],
    r.url,
    r.ms !== undefined ? `${r.ms} ms` : (r.error ?? "no answer"),
    !!inUse?.path && r.kind === inUse.path && (r.kind === "bridge" || r.url === inUse.url),
  ])
  const missing = async (kind: PhonePath.Kind, why: string | (() => Promise<string> | string)) => {
    if (results.some((r) => r.kind === kind)) return
    const reason = !PhonePath.allowed(kind) ? "left out by CASTCODE_PHONE_PATHS" : typeof why === "string" ? why : await why()
    rows.push([name[kind], "-", reason, false])
  }
  await missing("usb", async () => {
    if (!PhonePath.adbPath()) return "adb not installed"
    const devices = await PhonePath.usbDevices()
    if (devices.some((d) => d.state === "unauthorized")) return "allow USB debugging on the phone"
    return devices.length ? "TokenCast not found on the attached device" : "no cable (no device on adb)"
  })
  await missing("wifi", "no address reported")
  await missing("mdns", "not advertised on this network")
  await missing("tunnel", "off on the phone")
  await missing("bridge", () => (PhoneBridge.exists() ? "phone not connected to the bridge" : "not set up"))
  rows.sort((a, b) => order.indexOf(a[0]) - order.indexOf(b[0]))
  const isolated =
    results.some((r) => r.kind === "mdns") &&
    !results.some((r) => (r.kind === "mdns" || r.kind === "wifi" || r.kind === "lan") && r.ms !== undefined)
  const w0 = Math.max(...rows.map((r) => r[0].length))
  const w1 = Math.max(...rows.map((r) => r[1].length))
  return [
    `Phone: ${phone.device ?? "TokenCast"}`,
    inUse?.path
      ? `In use: ${PhonePath.label(inUse.path)}, ${inUse.url} (${inUse.ms} ms)`
      : "In use: none; the phone did not answer on any path",
    `CastCode talks to ${PhoneBridge.LOCAL_URL}, which sends each request down the best path.`,
    "",
    ...rows.map(([n, url, result, used]) => `${used ? "* " : "  "}${n.padEnd(w0)}  ${url.padEnd(w1)}  ${result}`),
    ...(isolated ? ["", "The phone is on this Wi-Fi but the router keeps devices apart, so Wi-Fi cannot be used."] : []),
    "",
  ].join("\n")
}
