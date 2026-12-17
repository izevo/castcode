// Phone bridge: reaches a TokenCast phone when the Wi-Fi router keeps devices apart ("client isolation").
//
// Both machines can still reach the internet, so the phone dials out to this computer through an OpenTunnel HTTPS
// address and keeps a WebSocket open. CastCode sends its model requests to http://127.0.0.1:LOCAL_PORT/v1; the
// bridge forwards each one down the WebSocket, the phone runs it against its own llama-server and streams the answer
// back. The same tunnel address also serves CastCode's web interface, so the phone can drive sessions from anywhere.
//
// Runs as `castcode bridge`, a small detached process started by `castcode pair` and by `castcode` itself.
export * as PhoneBridge from "./phone-bridge"

import { spawn } from "node:child_process"
import { existsSync, readFileSync, writeFileSync, mkdirSync, openSync } from "node:fs"
import { connect } from "node:net"
import { join } from "node:path"
import { randomBytes, timingSafeEqual } from "node:crypto"
import { Global } from "@opencode/util/global"
import { selfCommand } from "../util/process"

/** CastCode's model requests go here when the phone is bridged. */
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

function listening(port: number) {
  return new Promise<boolean>((resolve) => {
    const socket = connect({ host: "127.0.0.1", port })
    socket.once("connect", () => (socket.destroy(), resolve(true)))
    socket.once("error", () => resolve(false))
    socket.setTimeout(800, () => (socket.destroy(), resolve(false)))
  })
}

/** Starts `castcode bridge` in the background when the phone is bridged and no bridge is running yet. */
export async function ensureRunning() {
  if (!read()) return false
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

/** The bridge process itself. Never returns while it runs.
 *
 * The phone long-polls `GET /bridge/poll` for work (plain HTTPS, nothing to install on the phone), runs each request
 * against its own llama-server and sends the answer back in pieces: `POST /bridge/head/<id>`, `POST /bridge/data/<id>`
 * (raw bytes, repeated while it streams) and `POST /bridge/end/<id>`. Several polls can be open at once.
 */
export async function run() {
  const state = read()
  if (!state) throw new Error("No phone is bridged. Run castcode pair first.")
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
  const online = () => Date.now() - lastPoll < 45_000
  const dispatch = (job: Job) => {
    const waiter = waiters.shift()
    if (waiter) waiter(job)
    else queue.push(job)
  }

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
      if (url.pathname === "/__bridge/status") return Response.json({ phone: online(), route: state.route })
      if (!online())
        return Response.json(
          { error: { message: "The phone is not connected to CastCode. Open TokenCast and make sure the server is on." } },
          { status: 503 },
        )
      const id = String(++next)
      const body = req.body ? Buffer.from(await req.arrayBuffer()).toString("base64") : ""
      const headers: Record<string, string> = {}
      req.headers.forEach((value, key) => {
        if (!["host", "connection", "content-length", "accept-encoding"].includes(key)) headers[key] = value
      })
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
        dispatch({ id, method: req.method, path: url.pathname + url.search, headers, body })
        req.signal.addEventListener("abort", () => entry.end("cancelled"))
      })
    },
  })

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
  log("bridge ready", tunnel.urls[state.route], "local", LOCAL_URL)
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
