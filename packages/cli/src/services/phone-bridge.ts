// Phone link: CastCode's one local address for the paired TokenCast phone (http://127.0.0.1:LOCAL_PORT/v1).
//
// It sends each model request down the best path PhonePath finds: USB cable, Wi-Fi, the phone's own tunnel, or the
// bridge. The bridge is for Wi-Fi routers that keep devices apart ("client isolation"): both machines can still reach
// the internet, so the phone dials out to this computer through an OpenTunnel HTTPS address and long-polls for work.
// The same tunnel address also serves CastCode's web interface, so the phone can drive sessions from anywhere.
//
// Runs as `castcode bridge`, a small detached process started by `castcode pair` and by `castcode` itself.
export * as PhoneBridge from "./phone-bridge"

import { spawn } from "node:child_process"
import { existsSync, readFileSync, writeFileSync, mkdirSync, openSync } from "node:fs"
import { connect } from "node:net"
import { join } from "node:path"
import { createHash, randomBytes, timingSafeEqual } from "node:crypto"
import { Global } from "@opencode/util/global"
import { selfCommand } from "../util/process"
import { PhonePath } from "./phone-path"

/** CastCode's model requests go here; the link picks the path to the phone. */
export const LOCAL_PORT = 0xca59 // 51801
export const LOCAL_URL = `http://127.0.0.1:${LOCAL_PORT}/v1`

export interface State {
  /** Shared with the phone; it must present it to attach. */
  secret: string
  /** OpenTunnel route name, kept so the address stays the same across restarts. */
  route: string
  /** CastCode's local service, proxied for the phone's web interface. */
  service: string
}

const dir = () => process.env.OPENCODE_CONFIG_DIR ?? Global.Path.config
export const file = () => join(dir(), "bridge.json")

export function read(): State | undefined {
  try {
    return JSON.parse(readFileSync(file(), "utf8")) as State
  } catch {
    return undefined
  }
}

export function write(state: State) {
  mkdirSync(dir(), { recursive: true })
  writeFileSync(file(), JSON.stringify(state, null, 2), { mode: 0o600 })
}

export function fresh(service: string): State {
  const prev = read()
  return {
    secret: randomBytes(24).toString("base64url"),
    route: prev?.route ?? `cc-${randomBytes(6).toString("hex")}`,
    service,
  }
}

function listening(port: number, host = "127.0.0.1") {
  return new Promise<boolean>((resolve) => {
    const socket = connect({ host: host.replace(/^\[|\]$/g, ""), port })
    socket.once("connect", () => (socket.destroy(), resolve(true)))
    socket.once("error", () => resolve(false))
    socket.setTimeout(host === "127.0.0.1" ? 800 : 1500, () => (socket.destroy(), resolve(false)))
  })
}

/** Starts the phone link (`castcode bridge`) in the background when a phone is paired and no link is running yet. */
export async function ensureRunning() {
  if (!read() && !PhonePath.read()) return false
  if (await listening(LOCAL_PORT)) return true
  const log = openSync(join(Global.Path.state ?? dir(), "bridge.log"), "a")
  const [cmd, ...args] = selfCommand()
  const child = spawn(cmd!, [...args, "bridge"], { detached: true, stdio: ["ignore", log, log] })
  child.unref()
  for (let i = 0; i < 40; i++) {
    await Bun.sleep(250)
    if (await listening(LOCAL_PORT)) return true
  }
  return false
}

/** Forgets the bridged phone and stops the bridge, for when the phone is reachable directly again. */
export async function clear() {
  await fetch(`http://127.0.0.1:${LOCAL_PORT}/__bridge/stop`, { method: "POST" }).catch(() => undefined)
  await Bun.file(file()).delete().catch(() => undefined)
}

/** Restarts the bridge so it picks up a new secret. */
export async function restart() {
  await fetch(`http://127.0.0.1:${LOCAL_PORT}/__bridge/stop`, { method: "POST" }).catch(() => undefined)
  for (let i = 0; i < 20 && (await listening(LOCAL_PORT)); i++) await Bun.sleep(150)
  return ensureRunning()
}

/** The public https address of the bridge, without attaching (works once the tunnel exists). */
export async function publicURL(route: string) {
  const { create } = await import("@opentunnel/client/promise")
  const client = create()
  try {
    const identity = await client.tunnel.ensure()
    return `https://${route}.${identity.hostname}`
  } finally {
    await client.dispose()
  }
}

/** Attaches extra tunnel routes for the lifetime of the returned connection (used by `castcode pair`). */
export async function attach(routes: Record<string, string>) {
  const { create } = await import("@opentunnel/client/promise")
  const client = create()
  const conn = await client.tunnel.connect({ routes })
  return {
    urls: conn.urls,
    close: async () => {
      await conn.close().catch(() => undefined)
      await client.dispose().catch(() => undefined)
    },
  }
}

interface Pending {
  head: (status: number, headers: Record<string, string>) => void
  data: (chunk: Uint8Array) => void
  end: (error?: string) => void
}

/** The phone link process (`castcode bridge`). Never returns while it runs.
 *
 * CastCode's provider always points at http://127.0.0.1:LOCAL_PORT/v1. For each request the link uses the best path
 * PhonePath found (USB, Wi-Fi, the phone's tunnel) and adds the phone's key; when none of those answers it falls back
 * to the bridge. It re-probes every 30 s and right after a failure. A request that fails before any response header
 * is retried on the next path (safe: model requests have no side effects); once bytes have streamed, it never is.
 *
 * The bridge: the phone long-polls `GET /bridge/poll` through OpenTunnel (plain HTTPS, nothing to install on the
 * phone), runs each request against its own server and sends the answer back in pieces: `POST /bridge/head/<id>`,
 * `POST /bridge/data/<id>` (raw bytes, repeated while it streams) and `POST /bridge/end/<id>`. Several polls can be
 * open at once. `POST /bridge/endpoints` lets the phone report new addresses (tunnel turned on, new Wi-Fi).
 */
export async function run() {
  const state = read()
  if (!state && !PhonePath.read()) throw new Error("No phone is paired. Run castcode pair first.")
  interface Job {
    id: string
    method: string
    path: string
    headers: Record<string, string>
    body: string
  }
  const queue: Job[] = []
  const waiters: ((job: Job | undefined) => void)[] = []
  const pending = new Map<string, Pending>()
  let lastPoll = 0
  let next = 0
  const same = (a: string, b: string) => {
    const x = Buffer.from(a)
    const y = Buffer.from(b)
    return x.length === y.length && timingSafeEqual(x, y)
  }
  const log = (...args: unknown[]) => console.log(new Date().toISOString(), ...args)
  const online = () => !!state && Date.now() - lastPoll < 45_000
  const dispatch = (job: Job) => {
    const waiter = waiters.shift()
    if (waiter) waiter(job)
    else queue.push(job)
  }

  /** Sends one request down the poll queue to the phone. */
  const viaQueue = (job: Omit<Job, "id">, signal?: AbortSignal) => {
    const id = String(++next)
    return new Promise<Response>((resolve) => {
      let controller!: ReadableStreamDefaultController<Uint8Array>
      const stream = new ReadableStream<Uint8Array>({ start: (c) => void (controller = c) })
      let started = false
      const timer = setTimeout(() => entry.end("The phone did not answer in time"), 10 * 60_000)
      const entry: Pending = {
        head: (status, h) => {
          started = true
          resolve(new Response(stream, { status, headers: h }))
        },
        data: (chunk) => controller.enqueue(chunk),
        end: (error) => {
          clearTimeout(timer)
          pending.delete(id)
          if (error && !started) return resolve(Response.json({ error: { message: error } }, { status: 502 }))
          try {
            if (error) controller.error(new Error(error))
            else controller.close()
          } catch {}
        },
      }
      pending.set(id, entry)
      dispatch({ ...job, id })
      signal?.addEventListener("abort", () => entry.end("cancelled"))
    })
  }

  // ---- Path selection ----
  let current: PhonePath.Probe | undefined
  let probing: Promise<void> | undefined
  const dead = new Map<string, number>()
  const bridgeProbe = async (signal: AbortSignal): Promise<PhonePath.Probe | undefined> => {
    if (!state) return undefined
    // Just after the link starts, the phone may still be backing off between polls.
    for (let i = 0; i < 16 && !online() && !signal.aborted; i++) await Bun.sleep(500)
    if (!online() || signal.aborted) return undefined
    const start = performance.now()
    const res = await viaQueue(
      { method: "GET", path: "/v1/models", headers: {}, body: "" },
      AbortSignal.any([signal, AbortSignal.timeout(6000)]),
    )
    await res.arrayBuffer().catch(() => undefined)
    if (!res.ok) return { kind: "bridge", url: LOCAL_URL, error: `answered ${res.status}` }
    return { kind: "bridge", url: LOCAL_URL, ms: Math.round(performance.now() - start) }
  }
  const reprobe = (why: string) =>
    (probing ??= (async () => {
      const phone = PhonePath.read()
      if (!phone) {
        // Paired before phone.json existed: the bridge is the only path known.
        current = online() ? { kind: "bridge", url: LOCAL_URL, ms: 0 } : undefined
        return
      }
      const now = Date.now()
      const skip = [...dead].filter(([, until]) => until > now).map(([url]) => url)
      let { chosen } = await PhonePath.survey(phone, { skip, bridge: state ? bridgeProbe : undefined })
      // Sticky: a busy phone can miss a 1.5 s probe. Only a failed request (fail()) or a second, patient probe moves
      // the link to a worse path; better paths are taken at once.
      const kept = current
      if (kept && !skip.includes(kept.url) && (!chosen || PhonePath.rank(chosen.kind) > PhonePath.rank(kept.kind))) {
        const again =
          kept.kind === "bridge"
            ? await bridgeProbe(AbortSignal.timeout(8000))
            : await PhonePath.probe(kept, phone.apiKey, AbortSignal.timeout(8000), 8000)
        if (again?.ms !== undefined) chosen = again
      }
      if (chosen?.url !== current?.url) {
        log("path", chosen ? `${chosen.kind} ${chosen.url} ${chosen.ms} ms` : "none", `(${why})`)
        if (chosen) PhonePath.write({ ...phone, chosen: { kind: chosen.kind, url: chosen.url, ms: chosen.ms!, at: now } })
      }
      current = chosen
    })().finally(() => (probing = undefined)))
  const fail = (path: PhonePath.Probe, why: string) => {
    dead.set(path.url, Date.now() + 20_000)
    if (current?.url === path.url) current = undefined
    log("path failed", path.kind, path.url, why)
    void reprobe(`${path.kind} failed`)
  }
  const status = () => ({
    phone: online(),
    route: state?.route,
    path: current?.kind ?? null,
    url: current?.url ?? null,
    ms: current?.ms ?? null,
  })
  setInterval(() => void reprobe("timer"), 30_000)
  void reprobe("start")

  const dropRequest = ["host", "connection", "content-length", "accept-encoding", "authorization", "x-api-key"]
  const dropResponse = ["content-encoding", "content-length", "transfer-encoding", "connection", "keep-alive"]

  // Local side: CastCode's provider talks to this like any OpenAI-compatible server.
  const local = Bun.serve({
    hostname: "127.0.0.1",
    port: LOCAL_PORT,
    idleTimeout: 0,
    async fetch(req) {
      const url = new URL(req.url)
      if (url.pathname === "/__bridge/stop" && req.method === "POST") {
        setTimeout(() => process.exit(0), 50)
        return new Response("bye")
      }
      if (url.pathname === "/__bridge/status") return Response.json(status())
      if (url.pathname === "/__link/probe" && req.method === "POST") {
        await reprobe("asked")
        return Response.json(status())
      }
      const body = req.method === "GET" || req.method === "HEAD" ? undefined : await req.arrayBuffer()
      const headers: Record<string, string> = {}
      req.headers.forEach((value, key) => {
        if (!dropRequest.includes(key)) headers[key] = value
      })
      // `castcode phone status` measures the bridge itself.
      const forced: PhonePath.Probe | undefined =
        req.headers.get("x-castcode-path") === "bridge" ? { kind: "bridge", url: LOCAL_URL } : undefined
      for (let attempt = 0; attempt < 5; attempt++) {
        if (!current && !forced) await reprobe("request")
        const path = forced ?? current
        if (!path)
          return Response.json(
            { error: { message: "The phone is not reachable over USB, Wi-Fi or the internet. Open TokenCast and turn its server on." } },
            { status: 503 },
          )
        if (path.kind === "bridge") {
          if (!online()) {
            if (forced) return Response.json({ error: { message: "The phone is not connected to the bridge" } }, { status: 503 })
            fail(path, "phone stopped polling")
            continue
          }
          return viaQueue(
            {
              method: req.method,
              path: url.pathname + url.search,
              headers,
              body: body ? Buffer.from(body).toString("base64") : "",
            },
            req.signal,
          )
        }
        const key = PhonePath.read()?.apiKey
        const target = new URL(url.pathname + url.search, path.url.replace(/\/v1\/?$/, "/"))
        if (target.protocol === "http:" && !(await listening(Number(target.port || 80), target.hostname))) {
          fail(path, "no connection")
          continue
        }
        try {
          const res = await fetch(target, {
            method: req.method,
            headers: { ...headers, ...(key ? { authorization: `Bearer ${key}` } : {}) },
            body,
            signal: req.signal,
            redirect: "manual",
          })
          // 530: Cloudflare's tunnel lost the phone. Nothing has streamed yet, so another path can take it.
          if (path.kind === "tunnel" && res.status === 530) {
            await res.arrayBuffer().catch(() => undefined)
            fail(path, "tunnel gone")
            continue
          }
          const out = new Headers(res.headers)
          for (const name of dropResponse) out.delete(name)
          return new Response(res.body, { status: res.status, headers: out })
        } catch (error) {
          if (req.signal.aborted) return new Response(null, { status: 499 })
          fail(path, (error as Error)?.message ?? "error")
        }
      }
      return Response.json({ error: { message: "Every path to the phone failed. Try again in a moment." } }, { status: 502 })
    },
  })

  if (!state) {
    log("link ready (no bridge)", "local", LOCAL_URL)
    process.on("SIGTERM", () => (local.stop(true), process.exit(0)))
    process.on("SIGINT", () => (local.stop(true), process.exit(0)))
    await new Promise(() => {})
    return
  }

  // Public side, reached through the tunnel: the phone's polls, plus CastCode's web interface.
  const edge = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 0,
    async fetch(req) {
      const url = new URL(req.url)
      const [, first, action, id] = url.pathname.split("/")
      if (first === "bridge") {
        if (!same(req.headers.get("x-bridge-secret") ?? "", state.secret)) return new Response("forbidden", { status: 403 })
        lastPoll = Date.now()
        if (action === "poll") {
          if (!online() || queue.length === 0) log("phone polling")
          const job =
            queue.shift() ??
            (await new Promise<Job | undefined>((resolve) => {
              waiters.push(resolve)
              setTimeout(() => {
                const i = waiters.indexOf(resolve)
                if (i >= 0) waiters.splice(i, 1)
                resolve(undefined)
              }, 20_000)
            }))
          lastPoll = Date.now()
          return job ? Response.json(job) : new Response(null, { status: 204 })
        }
        if (action === "endpoints" && req.method === "POST") {
          // The phone's addresses changed (tunnel turned on or off, new Wi-Fi): save them and look again.
          const body = (await req.json().catch(() => undefined)) as
            | { baseURLs?: { kind?: string; url?: string }[]; port?: number; keyHash?: string; device?: string }
            | undefined
          const phone = PhonePath.read()
          const hash = phone ? createHash("sha256").update(phone.apiKey).digest("hex").slice(0, 16) : undefined
          if (phone && body?.keyHash !== hash) log("ignored addresses from another phone", body?.device ?? "")
          else if (phone && Array.isArray(body?.baseURLs)) {
            phone.candidates = PhonePath.fromOffer({ baseURLs: body.baseURLs, port: body.port })
            PhonePath.write(phone)
            log("phone sent new addresses", phone.candidates.map((c) => `${c.kind} ${c.url}`).join(", "))
            void reprobe("new addresses")
          }
          return new Response("ok")
        }
        const entry = pending.get(id ?? "")
        if (!entry) return new Response("gone", { status: 410 })
        if (action === "head") {
          const head = (await req.json()) as { status: number; headers: Record<string, string> }
          entry.head(head.status, head.headers)
        } else if (action === "data") entry.data(new Uint8Array(await req.arrayBuffer()))
        else if (action === "end") entry.end(url.searchParams.get("error") ?? undefined)
        return new Response("ok")
      }
      // Everything else is CastCode's own server (it checks its password or session cookie itself).
      const target = new URL(url.pathname + url.search, state.service)
      const headers = new Headers(req.headers)
      headers.delete("host")
      return fetch(target, {
        method: req.method,
        headers,
        body: req.method === "GET" || req.method === "HEAD" ? undefined : req.body,
        redirect: "manual",
      }).catch(() => new Response("CastCode is not running on the computer", { status: 502 }))
    },
  })

  const tunnel = await attach({ [state.route]: `127.0.0.1:${edge.port}` })
  log("link ready", tunnel.urls[state.route], "local", LOCAL_URL)
  const stop = async () => {
    await tunnel.close()
    local.stop(true)
    edge.stop(true)
    process.exit(0)
  }
  process.on("SIGTERM", stop)
  process.on("SIGINT", stop)
  await new Promise(() => {})
}

export const exists = () => existsSync(file())
