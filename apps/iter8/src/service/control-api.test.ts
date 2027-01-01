import type { Database } from "bun:sqlite"
import { afterEach, describe, expect, spyOn, test } from "bun:test"
import { realpathSync } from "node:fs"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  AGENT_ROUTES,
  AgentNoteResult,
  AgentState,
  AgentWaitResult,
  type Capture,
  DoneResult,
  DraftBody,
  ExitCode,
  formatPageMessage,
  formatPointer,
  HookPointers,
  IdempotencyKey,
  LANDING_PATH,
  LandingFragment,
  OpenResult,
  OwnerId,
  type PageId,
  PageToken,
  type Pairing,
  PairingGeneration,
  PairResult,
  PROTOCOL_VERSION,
  type Round,
  type RoundId,
  type RoundPointer,
  RoundsResult,
  ServerMessage,
  ServiceStatus,
  ShowResult,
  TranscriptResult,
} from "@iter8/protocol"
import { runCommand } from "citty"
import fc from "fast-check"
import { hc } from "hono/client"
import type { CliDeps } from "../cli/client"
import { hook } from "../cli/commands/hook"
import { createAgentNotes } from "../pages/agent-notes"
import { createPages, type PageRecord } from "../pages/pages"
import { createScreenshots } from "../pages/screenshots"
import { createOwners } from "../pairing/owners"
import { createInbox } from "../rounds/inbox"
import { openStore, readOrCreateMachineId } from "../store/db"
import { type ControlApp, createControlApi } from "./control-api"
import { createLiveHub } from "./live"
import { createWaiters, MOD_GRACE_MS, type Waiters } from "./waiters"

const databases: Database[] = []
const directories: string[] = []
const waiterSets: Waiters[] = []
const pendingRequests: Promise<Response>[] = []

afterEach(async () => {
  for (const waiters of waiterSets.splice(0)) waiters.cancelAll()
  await Promise.allSettled(pendingRequests.splice(0))
  for (const db of databases.splice(0)) db.close()
  for (const path of directories.splice(0)) await rm(path, { recursive: true, force: true })
})

const projectRoot = "/home/ada/dev/larkspur"
const devServer = "http://localhost:5173"
const cliPid = 9001

function setup(waiterNow?: () => number) {
  const db = openStore(":memory:")
  databases.push(db)
  const starts = new Map<number, string>([[cliPid, "linux:1:9001"]])
  const now = () => new Date(Date.UTC(2026, 9, 9, 18, 0, 0))
  // A start time the next read of a pid returns once, as when the pid is reused right after it.
  const staleRead = new Map<number, string>()
  const processStart = (pid: number) => {
    const stale = staleRead.get(pid)
    staleRead.delete(pid)
    return stale ?? starts.get(pid) ?? null
  }
  const owners = createOwners(db, { processStart, now })
  let tokens = 0
  const pages = createPages(db, {
    randomToken: () => PageToken.parse(`token${String(++tokens).padStart(40, "0")}`),
  })
  const waiters = createWaiters(waiterNow)
  waiterSets.push(waiters)
  const live = createLiveHub()
  const listener = (owner: OwnerId) => (waiters.isArmed(owner) ? "armed" : "none")
  const inbox = createInbox(db, {
    now,
    ownerState: (owner) => owners.state(owner),
    pairing(pageId) {
      const link = pages.get(pageId)?.page.pairing
      return link ? owners.pairing(link.owner, link.generation, listener(link.owner)) : null
    },
  })
  const agentNotes = createAgentNotes(db, { now })
  const screenshots = createScreenshots(db, { now })
  const machineId = readOrCreateMachineId(db)
  const opened: PageRecord[] = []
  const drains: number[] = []
  const app = createControlApi({
    pages,
    owners,
    inbox,
    agentNotes,
    screenshots,
    live,
    waiters,
    ...(waiterNow && { now: waiterNow }),
    status: (owner) =>
      ServiceStatus.parse({
        state: "ready",
        version: "0.1.0",
        build: "source",
        protocolVersion: PROTOCOL_VERSION,
        schemaVersion: 1,
        machineId,
        machineName: "workstation",
        pid: process.pid,
        home: "/home/ada/.iter8",
        pool: [3990, 3991, 3992, 3993],
        overlay: "present",
        owner: owner && owners.pairing(owner, PairingGeneration.parse(0), listener(owner)),
      }),
    drain: () => drains.push(drains.length + 1),
    onPageOpened: (record) => opened.push(record),
    poolPorts: () => [3990, 3991, 3992, 3993],
    machineId,
  })

  const client = hc<ControlApp>("http://iter8", {
    fetch: (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input))
      const response = Promise.resolve(app.request(`${url.pathname}${url.search}`, init))
      pendingRequests.push(response)
      return response
    },
  })

  const post = (path: string, body: unknown) =>
    app.request(path, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    })

  async function startSession(pid: number, label: string, agent = "claude") {
    const startedAt = `linux:1:${pid}`
    starts.set(pid, startedAt)
    const response = await post("/hook/start", {
      pid,
      label,
      source: "startup",
      agent,
      cwd: projectRoot,
    })
    expect(response.status).toBe(200)
    const { pairing } = PairResult.parse(await response.json())
    return {
      pid,
      label,
      ownerId: pairing.owner,
      // The CLI's own process comes first, as the nearest ancestor that is not an owner.
      identities: [
        { pid: cliPid, startedAt: "linux:1:9001" },
        { pid, startedAt },
      ],
    }
  }
  type Session = Awaited<ReturnType<typeof startSession>>

  async function openServer(session: Session | null, upstream = devServer) {
    const response = await post("/open", {
      target: { kind: "server", upstream },
      upstreams: [],
      identities: session?.identities ?? [],
      owner: null,
      cwd: projectRoot,
    })
    expect(response.status).toBe(200)
    return OpenResult.parse(await response.json())
  }

  function sendDrafts(pageId: PageId, drafts: DraftBody[]): Round {
    const notes = drafts.map((draft) => inbox.createDraft(pageId, draft))
    const generation = pages.get(pageId)?.page.pairing?.generation
    if (generation === undefined) throw new Error(`Page ${pageId} is not paired`)
    const result = inbox.send(pageId, {
      idempotencyKey: IdempotencyKey.parse(`send-key-${notes[0]?.id}`),
      noteIds: notes.map((note) => note.id),
      generation,
    })
    if (result.outcome !== "accepted") throw new Error(`Send refused: ${result.reason}`)
    return result.round
  }

  const sendRound = (pageId: PageId, body: string, capture?: Capture): Round =>
    sendDrafts(pageId, [draftBody(body, capture)])

  const sendNotes = (pageId: PageId, bodies: string[]): Round =>
    sendDrafts(
      pageId,
      bodies.map((body) => draftBody(body)),
    )

  function socket(pageId: PageId): ServerMessage[] {
    const messages: ServerMessage[] = []
    live.attach(pageId, {
      send: (data) => messages.push(ServerMessage.parse(JSON.parse(data))),
      close() {},
    })
    return messages
  }

  return {
    db,
    starts,
    staleRead,
    app,
    client,
    owners,
    pages,
    inbox,
    agentNotes,
    waiters,
    screenshots,
    machineId,
    opened,
    drains,
    post,
    startSession,
    openServer,
    sendRound,
    sendNotes,
    sendDrafts,
    socket,
  }
}

function draftBody(body: string, capture?: Capture) {
  return DraftBody.parse({
    intent: "fix",
    body,
    target: {
      kind: "element",
      anchor: {
        selector: ["[data-source-target=card]"],
        role: "article",
        box: { x: 24, y: 80, width: 320, height: 180 },
        renderGeneration: 3,
      },
    },
    anchorStatus: "anchored",
    ...(capture === undefined ? {} : { capture }),
  })
}

function captureWith(text: string): Capture {
  return {
    completeness: "complete",
    omittedParts: [],
    url: `http://larkspur.localhost:3990/${text}`,
    viewport: { width: 1280, height: 800, devicePixelRatio: 2 },
    theme: "dark",
    landmark: `main ${text}`,
    surroundingText: `Card copy ${text}`,
    computedStyles: { padding: "8px", content: text },
    consoleErrors: [{ message: `TypeError ${text}`, at: "2026-10-09T17:59:00.000Z" }],
  }
}

async function until(label: string, condition: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = performance.now() + timeoutMs
  while (!condition()) {
    if (performance.now() >= deadline) throw new Error(`Timed out waiting for ${label}`)
    await Bun.sleep(5)
  }
}

const settle = () => new Promise<void>((resolve) => setImmediate(resolve))

function pngBytes(width: number, height: number): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(33)
  bytes.set([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82])
  const view = new DataView(bytes.buffer)
  view.setUint32(16, width)
  view.setUint32(20, height)
  return bytes
}

describe("agent control routes", () => {
  const row = (
    key: string,
    text = "Changed the heading",
    role: "assistant" | "user" = "assistant",
  ) => ({
    key,
    role,
    text,
    at: "2026-10-09T18:00:00.000Z",
  })

  test("every agent route validates its response for a known owner", async () => {
    const t = setup()
    const session = await t.startSession(4821, "larkspur-session")
    await t.openServer(session)
    const bodies = {
      wait: { owner: session.ownerId, timeoutSeconds: "1" },
      state: { owner: session.ownerId },
      transcript: { owner: session.ownerId, rows: [row("parity")] },
      turn: { owner: session.ownerId, state: "idle" },
      delivered: { owner: session.ownerId, rounds: ["R404"] },
      hookTool: { pid: session.pid },
    }
    for (const [name, route] of Object.entries(AGENT_ROUTES)) {
      const body = bodies[name as keyof typeof bodies]
      const response =
        route.method === "GET"
          ? await t.app.request(
              `${route.path}?${new URLSearchParams(body as Record<string, string>)}`,
            )
          : await t.post(route.path, body)
      expect(response.status).toBe(200)
      expect(route.response.safeParse(await response.json()).success).toBe(true)
    }
  })

  test("an idle agent wait returns pointer text and announces the round", async () => {
    const t = setup()
    const session = await t.startSession(4821, "larkspur-session")
    const { page } = await t.openServer(session)
    const round = t.sendRound(page.id, "Improve heading")
    const pointer = { roundId: round.id, pageId: page.id, noteCount: 1 }
    const response = await t.client.agent.wait.$get({
      query: { owner: session.ownerId, timeoutSeconds: "1" },
    })
    expect(AgentWaitResult.parse(await response.json())).toEqual({
      outcome: "deliver",
      deliveries: [{ kind: "round", pointer, text: formatPointer(pointer) }],
    })
    expect(formatPointer(pointer)).toBe(
      "Review round R1 from larkspur · 1 note — run `iter8 show R1`",
    )
    expect(t.inbox.round(round.id)?.state.stage).toBe("announced")
  })

  test.each([
    ["agent", "idle"],
    ["agent", "stop"],
    ["hook", "idle"],
    ["hook", "stop"],
  ] as const)("%s wait holds a busy round across wakes until %s", async (channel, idle) => {
    const t = setup()
    const session = await t.startSession(4821, "larkspur-session")
    const { page } = await t.openServer(session)
    await t.client.agent.turn.$post({ json: { owner: session.ownerId, state: "busy" } })
    const round = t.sendRound(page.id, "Mid-turn round")
    const arm = spyOn(t.waiters, channel === "agent" ? "armMod" : "arm")
    try {
      const waiting =
        channel === "agent"
          ? t.client.agent.wait.$get({ query: { owner: session.ownerId, timeoutSeconds: "25" } })
          : t.client.hook.wait.$get({ query: { pid: String(session.pid), timeoutSeconds: "25" } })
      await until("busy waiter to arm", () => arm.mock.calls.length === 1)
      expect(t.inbox.round(round.id)?.state.stage).toBe("queued")
      t.waiters.wake(session.ownerId)
      await until("busy waiter to re-arm", () => arm.mock.calls.length === 2)
      expect(t.inbox.round(round.id)?.state.stage).toBe("queued")
      if (idle === "idle") {
        await t.client.agent.turn.$post({ json: { owner: session.ownerId, state: "idle" } })
      } else {
        await t.client.hook.stop.$post({ json: { pid: session.pid } })
      }
      const pointer = { roundId: round.id, pageId: page.id, noteCount: 1 }
      expect(await (await waiting).json()).toEqual(
        channel === "agent"
          ? {
              outcome: "deliver",
              deliveries: [{ kind: "round", pointer, text: formatPointer(pointer) }],
            }
          : { outcome: "woken", pointers: [pointer] },
      )
      expect(t.inbox.round(round.id)?.state.stage).toBe("announced")
    } finally {
      arm.mockRestore()
    }
  })

  test("agent wait delivers page messages after round pointers and pushes their delivery updates", async () => {
    const t = setup()
    const session = await t.startSession(4821, "larkspur-session")
    const { page } = await t.openServer(session)
    const round = t.sendRound(page.id, "Review first")
    const message = t.inbox.conversation.post(page.id, session.ownerId, {
      generation: page.pairing?.generation ?? PairingGeneration.parse(0),
      idempotencyKey: IdempotencyKey.parse("page-message-key"),
      text: "Can you make the heading smaller?",
    })
    const events = t.socket(page.id)
    const response = await t.client.agent.wait.$get({
      query: { owner: session.ownerId, timeoutSeconds: "1" },
    })
    const pointer = { roundId: round.id, pageId: page.id, noteCount: 1 }
    expect(AgentWaitResult.parse(await response.json())).toEqual({
      outcome: "deliver",
      deliveries: [
        { kind: "round", pointer, text: formatPointer(pointer) },
        {
          kind: "page-message",
          messageId: message.id,
          pageId: page.id,
          text: formatPageMessage(message),
        },
      ],
    })
    const delivered = {
      ...message,
      author: {
        ...message.author,
        delivery: { status: "delivered" as const, at: "2026-10-09T18:00:00.000Z" },
      },
    }
    expect(t.inbox.conversation.byKey(page.id, IdempotencyKey.parse("page-message-key"))).toEqual(
      delivered,
    )
    expect(events).toContainEqual({ type: "message", message: delivered })
    expect(t.inbox.conversation.takeQueued(session.ownerId)).toEqual([])
    expect(t.inbox.conversation.focus(session.ownerId)).toEqual({ pageId: page.id, roundId: null })
  })

  test("an empty agent wait times out and pushes reachable chat when first armed", async () => {
    const t = setup()
    const session = await t.startSession(4821, "larkspur-session")
    const { page } = await t.openServer(session)
    const events = t.socket(page.id)
    const waiting = t.client.agent.wait.$get({
      query: { owner: session.ownerId, timeoutSeconds: "1" },
    })
    await until("mod wait to arm", () => t.waiters.modAttached(session.ownerId))
    expect(events).toContainEqual({
      type: "chat",
      chat: { enabled: true, defaultEnabled: true, reachable: true },
    })
    expect(await (await waiting).json()).toEqual({ outcome: "timeout" })
  })

  test("a mod wait replaces a pending hook and blocks hook waits during its grace window", async () => {
    const t = setup()
    const session = await t.startSession(4821, "larkspur-session")
    const hookWait = t.client.hook.wait.$get({
      query: { pid: String(session.pid), timeoutSeconds: "25" },
    })
    await until("hook wait to arm", () => t.waiters.isArmed(session.ownerId))
    const modWait = t.client.agent.wait.$get({
      query: { owner: session.ownerId, timeoutSeconds: "25" },
    })
    expect(await (await hookWait).json()).toEqual({ outcome: "replaced" })
    await until("mod wait to arm", () => t.waiters.modAttached(session.ownerId))
    const arm = spyOn(t.waiters, "arm")
    try {
      const query = { pid: String(session.pid), timeoutSeconds: "25" }
      expect(await (await t.client.hook.wait.$get({ query })).json()).toEqual({
        outcome: "replaced",
      })
      t.waiters.cancelAll()
      expect(await (await modWait).json()).toEqual({ outcome: "cancelled" })
      expect(await (await t.client.hook.wait.$get({ query })).json()).toEqual({
        outcome: "replaced",
      })
      expect(arm).not.toHaveBeenCalled()
    } finally {
      arm.mockRestore()
    }
  })

  test("a woken agent wait collects a newly queued page message while busy", async () => {
    const t = setup()
    const session = await t.startSession(4821, "larkspur-session")
    const { page } = await t.openServer(session)
    t.owners.setBusy(session.ownerId, true)
    const round = t.sendRound(page.id, "Held round")
    const waiting = t.client.agent.wait.$get({
      query: { owner: session.ownerId, timeoutSeconds: "25" },
    })
    await until("mod wait to arm", () => t.waiters.modAttached(session.ownerId))
    const message = t.inbox.conversation.post(page.id, session.ownerId, {
      generation: page.pairing?.generation ?? PairingGeneration.parse(0),
      idempotencyKey: IdempotencyKey.parse("mid-turn-chat"),
      text: "A page question",
    })
    t.waiters.wake(session.ownerId)
    expect(await (await waiting).json()).toEqual({
      outcome: "deliver",
      deliveries: [
        {
          kind: "page-message",
          messageId: message.id,
          pageId: page.id,
          text: formatPageMessage(message),
        },
      ],
    })
    expect(t.inbox.round(round.id)?.state.stage).toBe("queued")
  })

  test("transcripts use attach focus, then the page and round claimed by show, and push each stored row", async () => {
    const t = setup()
    const session = await t.startSession(4821, "larkspur-session")
    const first = (await t.openServer(session)).page
    const second = (await t.openServer(session, "http://localhost:4000")).page
    const round = t.sendRound(second.id, "Second page round")
    await t.post("/attach", { page: first.id, identities: session.identities, owner: null })
    const firstEvents = t.socket(first.id)
    const secondEvents = t.socket(second.id)
    const firstResponse = await t.client.agent.transcript.$post({
      json: {
        owner: session.ownerId,
        rows: [row("first"), row("user-first", "Please update this", "user")],
      },
    })
    const firstResult = TranscriptResult.parse(await firstResponse.json())
    expect(firstResult.pageId).toBe(first.id)
    expect(firstResult.stored).toHaveLength(2)
    const firstMessages = t.inbox.conversation.list(first.id, { before: null, limit: 30 }).messages
    expect(firstMessages.map((message) => message.roundId)).toEqual([null, null])
    expect(firstMessages[0]?.author).toEqual({
      kind: "agent",
      owner: session.ownerId,
      name: session.label,
      agent: "claude",
    })
    expect(firstMessages[1]?.author).toEqual({ kind: "user", owner: session.ownerId })
    expect(firstEvents).toEqual(firstMessages.map((message) => ({ type: "message", message })))
    expect(secondEvents).toEqual([])
    await t.post("/show", { round: round.id, identities: session.identities, owner: null })
    secondEvents.length = 0
    const secondResponse = await t.client.agent.transcript.$post({
      json: { owner: session.ownerId, rows: [row("second")] },
    })
    expect(TranscriptResult.parse(await secondResponse.json())).toMatchObject({ pageId: second.id })
    const secondMessages = t.inbox.conversation.list(second.id, {
      before: null,
      limit: 30,
    }).messages
    expect(secondMessages[0]?.roundId).toBe(round.id)
    expect(secondEvents).toEqual(secondMessages.map((message) => ({ type: "message", message })))
    const repeat = await t.client.agent.transcript.$post({
      json: { owner: session.ownerId, rows: [row("second")] },
    })
    expect(await repeat.json()).toEqual({ pageId: second.id, stored: [] })
    expect(secondEvents).toHaveLength(1)
  })

  test("transcripts skip user echoes of delivered page messages and pointer lines", async () => {
    const t = setup()
    const session = await t.startSession(4821, "larkspur-session")
    const { page } = await t.openServer(session)
    const round = t.sendRound(page.id, "Review heading")
    const message = t.inbox.conversation.post(page.id, session.ownerId, {
      generation: page.pairing?.generation ?? PairingGeneration.parse(0),
      idempotencyKey: IdempotencyKey.parse("echo-chat"),
      text: "Please make the heading smaller",
    })
    const delivery = await t.client.agent.wait.$get({
      query: { owner: session.ownerId, timeoutSeconds: "1" },
    })
    expect(delivery.status).toBe(200)
    const events = t.socket(page.id)
    const response = await t.client.agent.transcript.$post({
      json: {
        owner: session.ownerId,
        rows: [
          row("echo", formatPageMessage(message), "user"),
          row(
            "pointer",
            formatPointer({ roundId: round.id, pageId: page.id, noteCount: 1 }),
            "user",
          ),
          row("answer"),
        ],
      },
    })
    expect(TranscriptResult.parse(await response.json()).stored).toHaveLength(1)
    expect(t.inbox.conversation.list(page.id, { before: null, limit: 30 }).messages).toHaveLength(2)
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({ type: "message", message: { text: "Changed the heading" } })
  })

  test("agent state keeps active rounds in order and reports gone sessions from their pairing", async () => {
    const t = setup()
    const session = await t.startSession(4821, "larkspur-session")
    const { page } = await t.openServer(session)
    const announced = t.sendRound(page.id, "Announced")
    await t.client.agent.wait.$get({ query: { owner: session.ownerId, timeoutSeconds: "1" } })
    const claimed = t.sendRound(page.id, "Claimed and open")
    await t.post("/show", { round: claimed.id, identities: session.identities, owner: null })
    const complete = t.sendRound(page.id, "Complete")
    await t.post("/show", { round: complete.id, identities: session.identities, owner: null })
    await t.post("/done", {
      note: complete.notes[0]?.id,
      reply: null,
      identities: session.identities,
      owner: null,
    })
    const queued = t.sendRound(page.id, "Queued")
    const response = await t.client.agent.state.$get({ query: { owner: session.ownerId } })
    const state = AgentState.parse(await response.json())
    expect(state.session).toMatchObject({ owner: session.ownerId, state: { status: "live" } })
    expect(state.focus).toEqual({ pageId: page.id, roundId: complete.id })
    expect(state.pages).toEqual([
      {
        pageId: page.id,
        origin: page.origin,
        chat: { enabled: true, defaultEnabled: true, reachable: false },
      },
    ])
    expect(state.rounds.map((round) => round.id)).toEqual([announced.id, claimed.id, queued.id])
    await t.post("/hook/end", { pid: session.pid, label: session.label, reason: "logout" })
    const gone = AgentState.parse(
      await (await t.client.agent.state.$get({ query: { owner: session.ownerId } })).json(),
    )
    expect(gone.session.state).toEqual({ status: "gone", reason: "ended" })
    expect(gone.rounds.map((round) => round.state.stage)).toEqual([
      "orphaned",
      "claimed",
      "orphaned",
    ])
    expect(gone.pages[0]?.chat.reachable).toBe(false)
  })

  test("unknown and gone owners refuse agent wait, transcript and turn; state can read gone owners", async () => {
    const t = setup()
    const session = await t.startSession(4821, "larkspur-session")
    const unknown = OwnerId.parse("unknown-owner")
    const requests = (owner: OwnerId) => [
      t.client.agent.wait.$get({ query: { owner, timeoutSeconds: "1" } }),
      t.client.agent.transcript.$post({ json: { owner, rows: [row("error")] } }),
      t.client.agent.turn.$post({ json: { owner, state: "idle" } }),
    ]
    for (const response of await Promise.all(requests(unknown))) expect(response.status).toBe(404)
    expect((await t.client.agent.state.$get({ query: { owner: unknown } })).status).toBe(404)
    await t.post("/hook/end", { pid: session.pid, label: session.label, reason: "logout" })
    for (const response of await Promise.all(requests(session.ownerId)))
      expect(response.status).toBe(409)
  })

  test("agent queries and bodies reject malformed requests", async () => {
    const t = setup()
    for (const timeout of ["0", "26", "01", "nope"]) {
      expect(
        (await t.app.request(`/agent/wait?owner=owner-test&timeoutSeconds=${timeout}`)).status,
      ).toBe(400)
    }
    expect((await t.app.request("/agent/state")).status).toBe(400)
    expect((await t.post("/agent/transcript", { owner: "owner-test", rows: [] })).status).toBe(400)
    expect((await t.post("/agent/turn", { owner: "owner-test", state: "gone" })).status).toBe(400)
    expect((await t.post("/hook/tool", { pid: 0 })).status).toBe(400)
    expect((await t.post("/hook/tool", { pid: 7777 })).status).toBe(404)
  })

  test("gone hook end fails queued page messages and pushes the failed updates", async () => {
    const t = setup()
    const session = await t.startSession(4821, "larkspur-session")
    const { page } = await t.openServer(session)
    const key = IdempotencyKey.parse("failed-chat")
    const message = t.inbox.conversation.post(page.id, session.ownerId, {
      generation: page.pairing?.generation ?? PairingGeneration.parse(0),
      idempotencyKey: key,
      text: "Left queued",
    })
    const events = t.socket(page.id)
    await t.post("/hook/end", { pid: session.pid, label: session.label, reason: "logout" })
    const failed = {
      ...message,
      author: {
        ...message.author,
        delivery: { status: "failed" as const, reason: "session-gone" as const },
      },
    }
    expect(t.inbox.conversation.byKey(page.id, key)).toEqual(failed)
    expect(events).toContainEqual({ type: "message", message: failed })
    expect(events).toContainEqual({
      type: "chat",
      chat: { enabled: true, defaultEnabled: true, reachable: false },
    })
  })

  test.each(["clear", "resume"] as const)(
    "hook end with %s keeps a queued page message queued and pushes no failed message",
    async (reason) => {
      const t = setup()
      const session = await t.startSession(4821, "larkspur-session")
      const { page } = await t.openServer(session)
      const key = IdempotencyKey.parse("kept-chat")
      const message = t.inbox.conversation.post(page.id, session.ownerId, {
        generation: page.pairing?.generation ?? PairingGeneration.parse(0),
        idempotencyKey: key,
        text: "Still waiting",
      })
      const events = t.socket(page.id)
      const response = await t.post("/hook/end", {
        pid: session.pid,
        label: session.label,
        reason,
      })
      expect(response.status).toBe(200)
      expect(t.owners.state(session.ownerId).status).not.toBe("gone")
      expect(t.inbox.conversation.byKey(page.id, key)).toEqual(message)
      expect(events.filter((event) => event.type === "message")).toEqual([])
      const waited = await t.client.agent.wait.$get({
        query: { owner: session.ownerId, timeoutSeconds: "1" },
      })
      expect(AgentWaitResult.parse(await waited.json())).toMatchObject({
        outcome: "deliver",
        deliveries: [{ kind: "page-message", messageId: message.id }],
      })
    },
  )

  test("a hook wait arms normally once MOD_GRACE_MS has passed since the mod wait ended", async () => {
    let clock = Date.UTC(2026, 9, 10, 9, 0, 0)
    const t = setup(() => clock)
    const session = await t.startSession(4821, "larkspur-session")
    const modWait = t.client.agent.wait.$get({
      query: { owner: session.ownerId, timeoutSeconds: "25" },
    })
    await until("mod wait to arm", () => t.waiters.modAttached(session.ownerId))
    t.waiters.cancelAll()
    expect(await (await modWait).json()).toEqual({ outcome: "cancelled" })
    const query = { pid: String(session.pid), timeoutSeconds: "0" }
    const arm = spyOn(t.waiters, "arm")
    try {
      clock += MOD_GRACE_MS - 1
      expect(await (await t.client.hook.wait.$get({ query })).json()).toEqual({
        outcome: "replaced",
      })
      expect(arm).not.toHaveBeenCalled()
      clock += 1
      expect(await (await t.client.hook.wait.$get({ query })).json()).toEqual({
        outcome: "timeout",
      })
      expect(arm).toHaveBeenCalledTimes(1)
    } finally {
      arm.mockRestore()
    }
  })

  test.each([
    ["busy", "busy"],
    ["idle", "live"],
  ] as const)(
    "agent turn %s pushes a %s pairing to the owner's pages and to no other page",
    async (turn, status) => {
      const t = setup()
      const session = await t.startSession(4821, "larkspur-session")
      const { page } = await t.openServer(session)
      const unpaired = await t.openServer(null, "http://localhost:5174")
      if (turn === "idle") t.owners.setBusy(session.ownerId, true)
      const events = t.socket(page.id)
      const elsewhere = t.socket(unpaired.page.id)
      const response = await t.client.agent.turn.$post({
        json: { owner: session.ownerId, state: turn },
      })
      expect(response.status).toBe(200)
      expect(events.filter((event) => event.type === "pairing")).toMatchObject([
        {
          type: "pairing",
          pairing: {
            owner: session.ownerId,
            generation: page.pairing?.generation,
            state: { status },
          },
        },
      ])
      expect(elsewhere).toEqual([])
    },
  )

  const operations = [
    "send",
    "sendNow",
    "busy",
    "idle",
    "prompt",
    "stop",
    "tool",
    "hookWait",
    "agentWait",
  ] as const

  test("property: a busy owner is handed a round pointer only by the prompt that pulls it or by Send now between tool calls", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.constantFrom(...operations), { minLength: 1, maxLength: 24 }),
        async (sequence) => {
          const t = setup()
          const session = await t.startSession(4821, "larkspur-session")
          const { page } = await t.openServer(session)
          const owner = session.ownerId
          const sent: Round["id"][] = []
          const sentNow = new Set<Round["id"]>()
          const waits: Promise<unknown>[] = []
          const announced = () =>
            sent.filter((id) => t.inbox.round(id)?.state.stage === "announced")
          const turn = (state: "busy" | "idle") =>
            t.client.agent.turn.$post({ json: { owner, state } })
          const pid = session.pid
          const run: Record<(typeof operations)[number], () => unknown> = {
            send() {
              sent.push(t.sendRound(page.id, "Check the heading").id)
              t.waiters.wake(owner)
            },
            sendNow() {
              const id = sent.findLast((candidate) => {
                return t.inbox.round(candidate)?.state.stage === "queued"
              })
              if (id && t.inbox.sendNow(page.id, id)?.outcome === "accepted") sentNow.add(id)
            },
            busy: () => turn("busy"),
            idle: () => turn("idle"),
            prompt: () => t.post("/hook/prompt", { pid }),
            stop: () => t.post("/hook/stop", { pid }),
            tool: () => t.post("/hook/tool", { pid }),
            hookWait() {
              waits.push(
                t.client.hook.wait.$get({ query: { pid: String(pid), timeoutSeconds: "25" } }),
              )
            },
            agentWait() {
              waits.push(t.client.agent.wait.$get({ query: { owner, timeoutSeconds: "25" } }))
            },
          }
          for (const operation of sequence) {
            const before = new Set(announced())
            await run[operation]()
            await settle()
            const handed = announced().filter((id) => !before.has(id))
            if (operation === "tool") {
              expect(handed.filter((id) => !sentNow.has(id))).toEqual([])
            } else if (operation !== "prompt" && t.owners.state(owner).status === "busy") {
              expect(handed).toEqual([])
            }
          }
          t.waiters.cancelAll()
          await Promise.allSettled(waits)
        },
      ),
      { numRuns: 40 },
    )
  })
})

describe("send-now hook pointers", () => {
  test("hook tool returns all six send-now rounds once, including while busy", async () => {
    const t = setup()
    const session = await t.startSession(4821, "larkspur-session")
    const { page } = await t.openServer(session)
    const ordinary = t.sendRound(page.id, "Wait for idle")
    const urgent = Array.from({ length: 6 }, (_, i) => t.sendRound(page.id, `Send now ${i + 1}`))
    t.owners.setBusy(session.ownerId, true)
    for (const round of urgent) t.inbox.sendNow(page.id, round.id)
    const response = await t.client.hook.tool.$post({ json: { pid: session.pid } })
    expect(HookPointers.parse(await response.json())).toEqual({
      pointers: urgent.map((round) => ({ roundId: round.id, pageId: page.id, noteCount: 1 })),
    })
    expect(t.inbox.round(ordinary.id)?.state.stage).toBe("queued")
    for (const round of urgent) expect(t.inbox.round(round.id)?.state.stage).toBe("announced")
    expect(await (await t.client.hook.tool.$post({ json: { pid: session.pid } })).json()).toEqual({
      pointers: [],
    })
  })

  test.each([false, true])(
    "hook tool prints pointer lines once with json=%s and never starts the service",
    async (json) => {
      const t = setup()
      const session = await t.startSession(4821, "larkspur-session")
      const { page } = await t.openServer(session)
      const round = t.sendRound(page.id, "Send now")
      t.inbox.sendNow(page.id, round.id)
      const stdout: string[] = []
      const stderr: string[] = []
      const exits: number[] = []
      const connections: { start: boolean }[] = []
      const deps: CliDeps = {
        connect: async (options) => {
          connections.push(options)
          return t.client
        },
        stdout: (text) => stdout.push(text),
        stderr: (text) => stderr.push(text),
        exit: (code) => exits.push(code),
        cwd: projectRoot,
        pid: cliPid,
        ancestry: () => [],
        processStart: (pid) => `linux:1:${pid}`,
        readStdin: async () => "",
        makeTempDir: async () => {
          throw new Error("Unexpected temporary directory")
        },
        version: "0.1.0",
      }
      const rawArgs = ["tool", "--pid", String(session.pid), ...(json ? ["--json"] : [])]
      await runCommand(hook(deps), { rawArgs })
      expect(stdout).toEqual([
        `${formatPointer({ roundId: round.id, pageId: page.id, noteCount: 1 })}\n`,
      ])
      expect(exits).toEqual([ExitCode.ok])
      stdout.length = 0
      await runCommand(hook(deps), { rawArgs })
      expect(stdout).toEqual([])
      expect(exits).toEqual([ExitCode.ok, ExitCode.ok])
      expect(stderr).toEqual([])
      deps.connect = async (options) => {
        connections.push(options)
        return null
      }
      await runCommand(hook(deps), { rawArgs })
      expect(exits).toEqual([ExitCode.ok, ExitCode.ok, ExitCode.serviceUnavailable])
      expect(connections).toEqual([{ start: false }, { start: false }, { start: false }])
      expect(stdout).toEqual([])
    },
  )
})

describe("a session resumed in a new process", () => {
  const oldPid = 4821
  const newPid = 5000
  const label = "larkspur-session"
  const LEASE_MS = 60_000

  async function resume(t: ReturnType<typeof setup>, pid = newPid) {
    t.starts.delete(oldPid)
    t.starts.set(pid, "linux:1:resumed")
    const response = await t.post("/hook/start", {
      pid,
      label,
      source: "resume",
      agent: "claude",
      cwd: projectRoot,
    })
    expect(response.status).toBe(200)
    const body = (await response.json()) as { pairing: Pairing; pointers: RoundPointer[] }
    return { owner: body.pairing.owner, pairing: body.pairing, pointers: body.pointers }
  }

  const offer = async (t: ReturnType<typeof setup>, owner: OwnerId) => {
    const response = await t.app.request(
      `${AGENT_ROUTES.wait.path}?owner=${owner}&timeoutSeconds=1&delivery=confirm`,
    )
    const { deliveries = [] } = (await response.json()) as {
      deliveries?: { pointer: RoundPointer }[]
    }
    return deliveries.map(({ pointer }) => pointer.roundId)
  }

  const prompt = async (t: ReturnType<typeof setup>, pid: number) => {
    const response = await t.post("/hook/prompt", { pid })
    return ((await response.json()) as { pointers: RoundPointer[] }).pointers.map(
      ({ roundId }) => roundId,
    )
  }

  const confirm = (t: ReturnType<typeof setup>, owner: OwnerId, rounds: RoundId[]) =>
    t.post(AGENT_ROUTES.delivered.path, { owner, rounds })

  // The start hook reports five rounds at most, so the sixth waits for the next prompt.
  const sendSix = (t: ReturnType<typeof setup>, pageId: PageId) =>
    ["one", "two", "three", "four", "five", "six"].map((body) => t.sendRound(pageId, body).id)

  test("a wait left by the old process takes no round", async () => {
    const t = setup()
    const old = await t.startSession(oldPid, label)
    const { page } = await t.openServer(old)
    const stale = t.app.request(`/hook/wait?pid=${oldPid}&timeoutSeconds=1`)
    await until("the wait to arm", () => t.waiters.isArmed(old.ownerId))

    const resumed = await resume(t)
    const round = t.sendRound(page.id, "Tighten the card padding")
    t.waiters.wake(old.ownerId)
    expect(await (await stale).json()).toEqual({ outcome: "timeout" })

    const next = await t.app.request(`/hook/wait?pid=${newPid}&timeoutSeconds=0`)
    expect(await next.json()).toEqual({
      outcome: "woken",
      pointers: [{ roundId: round.id, pageId: page.id, noteCount: 1 }],
    })
    expect(t.inbox.round(round.id)?.owner).toBe(resumed.owner)
  })

  test("a round the old process was told about and never claimed is told again", async () => {
    const t = setup()
    const old = await t.startSession(oldPid, label)
    const { page } = await t.openServer(old)
    const round = t.sendRound(page.id, "Tighten the card padding")
    expect(await prompt(t, oldPid)).toEqual([round.id])

    const { pointers } = await resume(t)
    expect(pointers).toEqual([{ roundId: round.id, pageId: page.id, noteCount: 1 }])
  })

  test("a round the old mod was offered and never confirmed is told at once", async () => {
    const t = setup()
    const old = await t.startSession(oldPid, label)
    const { page } = await t.openServer(old)
    const round = t.sendRound(page.id, "Tighten the card padding")
    expect(await offer(t, old.ownerId)).toEqual([round.id])

    const { pointers } = await resume(t)
    expect(pointers).toEqual([{ roundId: round.id, pageId: page.id, noteCount: 1 }])
  })

  test("the old mod's late confirmation is refused and uses up no round", async () => {
    const t = setup()
    const old = await t.startSession(oldPid, label)
    const { page } = await t.openServer(old)
    const rounds = sendSix(t, page.id)
    expect(await offer(t, old.ownerId)).toEqual(rounds)

    expect((await resume(t)).pointers).toHaveLength(5)
    expect((await confirm(t, old.ownerId, rounds)).status).toBe(409)
    expect(await prompt(t, newPid)).toEqual(rounds.slice(5))
  })

  test.each([false, true])(
    "an old confirmation leaves a round offered to the new mod and not submitted (old hook had told it: %p)",
    async (oldHookTold) => {
      let time = 0
      const t = setup(() => time)
      const old = await t.startSession(oldPid, label)
      const { page } = await t.openServer(old)
      const rounds = sendSix(t, page.id)
      expect(await offer(t, old.ownerId)).toEqual(rounds)
      if (oldHookTold) {
        time += LEASE_MS
        expect([...(await prompt(t, oldPid)), ...(await prompt(t, oldPid))]).toEqual(rounds)
      }

      const resumed = await resume(t)
      expect(resumed.pointers).toHaveLength(5)
      expect(await offer(t, resumed.owner)).toEqual(rounds.slice(5))
      expect((await confirm(t, old.ownerId, rounds)).status).toBe(409)
      expect(await prompt(t, newPid)).toEqual([])
      time += LEASE_MS
      expect(await prompt(t, newPid)).toEqual(rounds.slice(5))
    },
  )

  type LateHook = (t: ReturnType<typeof setup>, startedAt: string) => Response | Promise<Response>
  const waitHook: LateHook = (t, startedAt) =>
    t.app.request(`/hook/wait?pid=${oldPid}&startedAt=${startedAt}&timeoutSeconds=1`)
  const postHook =
    (hook: string): LateHook =>
    (t, startedAt) =>
      t.post(`/hook/${hook}`, {
        pid: oldPid,
        startedAt,
        ...((hook === "end" || hook === "start") && { label }),
        ...(hook === "end" && { reason: "other" }),
        ...(hook === "start" && { source: "resume", agent: "claude", cwd: projectRoot }),
      })

  test.each<[string, LateHook]>([
    ["wait", waitHook],
    ...["prompt", "tool", "stop", "end", "start"].map((hook): [string, LateHook] => [
      hook,
      postHook(hook),
    ]),
  ])(
    "a late %s hook of the old process does nothing when the new one has its process id",
    async (_, late) => {
      const t = setup()
      const old = await t.startSession(oldPid, label)
      const { page } = await t.openServer(old)
      const rounds = sendSix(t, page.id)
      expect(await offer(t, old.ownerId)).toEqual(rounds)

      const resumed = await resume(t, oldPid)
      expect(resumed.pointers).toHaveLength(5)
      expect((await late(t, `linux:1:${oldPid}`)).status).toBe(404)
      expect(t.owners.state(resumed.owner)).toEqual({ status: "live" })
      expect(await prompt(t, oldPid)).toEqual(rounds.slice(5))
    },
  )

  test("a late start hook of the old process does not register the new one in its place", async () => {
    const t = setup()
    const old = await t.startSession(oldPid, label)
    const { page } = await t.openServer(old)
    const round = t.sendRound(page.id, "Tighten the card padding")
    t.starts.set(oldPid, "linux:1:resumed")

    expect((await postHook("start")(t, `linux:1:${oldPid}`)).status).toBe(404)
    const { pointers } = await resume(t, oldPid)
    expect(pointers.map(({ roundId }) => roundId)).toEqual([round.id])
  })

  test("a start hook whose process id is reused while it is served leaves all to the new process", async () => {
    const t = setup()
    const old = await t.startSession(oldPid, label)
    const { page } = await t.openServer(old)
    const rounds = sendSix(t, page.id)
    expect(await offer(t, old.ownerId)).toEqual(rounds)

    t.starts.set(oldPid, "linux:1:resumed")
    t.staleRead.set(oldPid, `linux:1:${oldPid}`)
    const late = await postHook("start")(t, `linux:1:${oldPid}`)
    expect(await late.json()).toMatchObject({ pairing: { owner: old.ownerId }, pointers: [] })
    expect(t.owners.pagesOf(old.ownerId)).toEqual([page.id])

    const { pointers } = await resume(t, oldPid)
    expect(pointers.map(({ roundId }) => roundId)).toEqual(rounds.slice(0, 5))
    expect(await prompt(t, oldPid)).toEqual(rounds.slice(5))
  })

  test.each(["prompt", "end"])(
    "a late %s hook whose process id is reused while it is served does not touch the new owner",
    async (hook) => {
      const t = setup()
      const old = await t.startSession(oldPid, label)
      const { page } = await t.openServer(old)
      const rounds = sendSix(t, page.id)
      const resumed = await resume(t, oldPid)

      t.staleRead.set(oldPid, `linux:1:${oldPid}`)
      const late = await postHook(hook)(t, `linux:1:${oldPid}`)
      expect(await late.json()).toEqual(hook === "prompt" ? { pointers: [] } : { ok: true })
      expect(t.owners.state(resumed.owner)).toEqual({ status: "live" })
      expect(await prompt(t, oldPid)).toEqual(rounds.slice(5))
    },
  )

  test("a hook that names its own start time is served", async () => {
    const t = setup()
    const session = await t.startSession(oldPid, label)
    const { page } = await t.openServer(session)
    const round = t.sendRound(page.id, "Tighten the card padding")
    const waited = await waitHook(t, `linux:1:${oldPid}`)
    expect(await waited.json()).toMatchObject({ pointers: [{ roundId: round.id }] })
  })

  const ownedTables = (db: Database) =>
    db
      .query<{ name: string }, []>(
        `SELECT m.name FROM sqlite_schema m JOIN pragma_table_info(m.name) c
         WHERE m.type = 'table' AND c.name = 'owner_id' ORDER BY m.name`,
      )
      .all()
      .map(({ name }) => name)

  const rowsByOwner = (db: Database, owner: OwnerId) =>
    Object.fromEntries(
      ownedTables(db).map((table) => [
        table,
        db.query(`SELECT * FROM ${table} WHERE owner_id = ? ORDER BY rowid`).all(owner),
      ]),
    )

  // Leaves a row for the old owner in every table that names one.
  async function workedSession(t: ReturnType<typeof setup>, pid = oldPid, upstream = devServer) {
    const old = await t.startSession(pid, label)
    const { page } = await t.openServer(old, upstream)
    const claimed = t.sendRound(page.id, "Tighten the card padding")
    await prompt(t, pid)
    await t.post("/show", { round: claimed.id, identities: old.identities, owner: null })
    const row = {
      key: "line-one",
      role: "assistant",
      text: "Working on it",
      at: "2026-10-09T18:00:00.000Z",
    }
    const said = await t.post(AGENT_ROUTES.transcript.path, { owner: old.ownerId, rows: [row] })
    expect(said.status).toBe(200)
    const waiting = t.sendRound(page.id, "Align the header")
    const before = rowsByOwner(t.db, old.ownerId)
    for (const [table, rows] of Object.entries(before)) {
      expect({ table, empty: rows.length === 0 }).toEqual({ table, empty: false })
    }
    return { old, page, claimed, waiting, row, before }
  }

  // A store written before resumed sessions took over holds one gone owner per past resume.
  test("nothing stays filed under two old owners, and the new one carries the work on", async () => {
    const t = setup()
    const older = await workedSession(t, 4700, "http://localhost:4321")
    t.starts.delete(4700)
    const { old, page, claimed, waiting, row } = await workedSession(t)
    const messages = t.socket(page.id)

    const resumed = await resume(t)
    expect(resumed.owner).not.toBe(old.ownerId)
    for (const { ownerId } of [older.old, old]) {
      for (const [table, rows] of Object.entries(rowsByOwner(t.db, ownerId))) {
        expect({ table, rows }).toEqual({ table, rows: [] })
      }
    }
    expect(resumed.pointers.map(({ roundId }) => roundId)).toEqual([older.waiting.id, waiting.id])
    for (const pageId of [older.page.id, page.id]) {
      const { messages: kept } = t.inbox.conversation.list(pageId, { before: null, limit: 10 })
      expect(kept.map(({ text }) => text)).toEqual([row.text])
    }
    expect(t.inbox.conversation.focus(resumed.owner)?.pageId).toBe(page.id)

    const shown = messages.flatMap((message) => (message.type === "round" ? [message.round] : []))
    expect(shown.findLast(({ id }) => id === claimed.id)?.owner).toBe(resumed.owner)
    expect(messages.findLast(({ type }) => type === "pairing")).toMatchObject({
      pairing: { owner: resumed.owner, state: { status: "live" } },
    })

    const again = await t.post(AGENT_ROUTES.transcript.path, {
      owner: resumed.owner,
      rows: [row, { ...row, key: "line-two", text: "Done" }],
    })
    expect(await again.json()).toMatchObject({ pageId: page.id, stored: [expect.any(String)] })

    const done = { note: claimed.notes[0]?.id, reply: null, identities: [] }
    expect((await t.post("/done", { ...done, owner: old.ownerId })).status).toBe(409)
    expect((await t.post("/done", { ...done, owner: resumed.owner })).status).toBe(200)
  })

  test("a move that fails part way leaves everything with the old owner", async () => {
    const t = setup()
    const { old, before } = await workedSession(t)
    t.db.run(
      `CREATE TRIGGER stop_move BEFORE UPDATE OF owner_id ON announcements
       BEGIN SELECT RAISE(ABORT, 'stopped'); END`,
    )
    t.starts.delete(oldPid)
    t.starts.set(newPid, `linux:1:${newPid}`)
    const start = { pid: newPid, label, source: "resume", agent: "claude", cwd: projectRoot }
    const logged = spyOn(console, "error").mockImplementation(() => {})
    expect((await t.post("/hook/start", start)).status).toBe(500)
    logged.mockRestore()
    expect(rowsByOwner(t.db, old.ownerId)).toEqual(before)
    expect(t.owners.byPid(newPid)).toBeNull()

    t.db.run("DROP TRIGGER stop_move")
    const { owner } = await resume(t)
    expect(rowsByOwner(t.db, owner).pages).toHaveLength(1)
  })
})

describe("a round sent to a session that has ended", () => {
  const pid = 4821
  const label = "larkspur-session"

  async function start(
    t: ReturnType<typeof setup>,
    { pid: from = pid, source = "startup" }: { pid?: number; source?: string } = {},
  ) {
    if (!t.starts.has(from)) t.starts.set(from, `linux:1:${from}`)
    const body = { pid: from, label, source, agent: "claude", cwd: projectRoot }
    const response = await t.post("/hook/start", body)
    expect(response.status).toBe(200)
    const result = (await response.json()) as { pairing: Pairing; pointers: RoundPointer[] }
    return {
      owner: result.pairing.owner,
      state: result.pairing.state,
      told: result.pointers.map(({ roundId }) => roundId),
    }
  }

  const end = async (t: ReturnType<typeof setup>) => {
    expect((await t.post("/hook/end", { pid, label, reason: "other" })).status).toBe(200)
  }

  const stageOf = (t: ReturnType<typeof setup>, id: RoundId) => t.inbox.round(id)?.state.stage

  async function endedPage(t: ReturnType<typeof setup>) {
    const session = await t.startSession(pid, label)
    const { page } = await t.openServer(session)
    await end(t)
    return { session, page }
  }

  const prompt = async (t: ReturnType<typeof setup>, from = pid) => {
    const response = await t.post("/hook/prompt", { pid: from })
    return ((await response.json()) as { pointers: RoundPointer[] }).pointers.map(
      ({ roundId }) => roundId,
    )
  }

  test("stays saved when the same process registers again, until the page is attached to it", async () => {
    const t = setup()
    const session = await t.startSession(pid, label)
    const { page } = await t.openServer(session)
    t.starts.delete(pid)
    expect(t.owners.state(session.ownerId).status).toBe("gone")
    const round = t.sendRound(page.id, "Tighten the card padding")
    const messages = t.socket(page.id)

    expect(await start(t, { source: "compact" })).toEqual({
      owner: session.ownerId,
      state: { status: "live" },
      told: [],
    })
    expect(await prompt(t)).toEqual([])
    expect(t.inbox.round(round.id)).toEqual(round)
    expect(messages.filter(({ type }) => type === "round")).toEqual([])

    const request = { page: page.id, identities: session.identities, owner: null }
    expect((await t.post("/attach", request)).status).toBe(200)
    expect(await prompt(t)).toEqual([round.id])
    expect(stageOf(t, round.id)).toBe("announced")
    expect(await prompt(t)).toEqual([])
  })

  test("is told to the process that takes the session over, in order", async () => {
    const t = setup()
    const { page } = await endedPage(t)
    const rounds = [t.sendRound(page.id, "one").id, t.sendRound(page.id, "two").id]
    t.starts.delete(pid)
    const taken = await start(t, { pid: 5000, source: "resume" })
    expect(taken.told).toEqual(rounds)
    expect(rounds.map((id) => t.inbox.round(id)?.owner)).toEqual([taken.owner, taken.owner])
    expect(await prompt(t, 5000)).toEqual([])
  })

  test("moves in order to the session the page is attached to, and never back", async () => {
    const t = setup()
    const { page } = await endedPage(t)
    const rounds = [t.sendRound(page.id, "one").id, t.sendRound(page.id, "two").id]
    const other = await t.startSession(6000, "meadow-session")
    const attached = await t.post("/attach", {
      page: page.id,
      identities: other.identities,
      owner: null,
    })
    expect(attached.status).toBe(200)
    expect(await prompt(t, 6000)).toEqual(rounds)
    expect(await prompt(t, 6000)).toEqual([])
    expect((await start(t)).told).toEqual([])
    expect(rounds.map((id) => t.inbox.round(id)?.owner)).toEqual([other.ownerId, other.ownerId])
  })

  test("show on the command line prints its notes and does not mark it delivered", async () => {
    const t = setup()
    const { page } = await endedPage(t)
    const round = t.sendRound(page.id, "Tighten the card padding")
    const messages = t.socket(page.id)

    const response = await t.post("/show", { round: round.id, identities: [], owner: null })

    const shown = ShowResult.parse(await response.json())
    expect(shown.round.stage).toBe("orphaned")
    expect(shown.notes.map((note) => note.authored.body)).toEqual(["Tighten the card padding"])
    expect(t.inbox.round(round.id)?.state).toEqual(round.state)
    expect(messages).toEqual([{ type: "round", round }])
    t.starts.delete(pid)
    expect((await start(t, { pid: 5000, source: "resume" })).told).toEqual([round.id])
  })

  test("property: no round is lost, each process is told of each once and in order, and only then is it delivered", async () => {
    const step = fc.constantFrom("send", "end", "back", "take-over", "attach", "prompt", "show")
    await fc.assert(
      fc.asyncProperty(fc.array(step, { maxLength: 25 }), async (steps) => {
        const t = setup()
        const session = await t.startSession(pid, label)
        const { page } = await t.openServer(session)
        const sent: RoundId[] = []
        const told = new Map<string, RoundId[]>()
        let current = pid
        let currentLabel = label
        let nextPid = 5000
        let ended = false
        const waiting = new Set<RoundId>()
        const tell = (pointers: RoundPointer[]) => {
          const context = `${current}:${currentLabel}`
          told.set(context, [
            ...(told.get(context) ?? []),
            ...pointers.map(({ roundId }) => roundId),
          ])
        }
        const begin = async (from: number, source: string) => {
          if (!t.starts.has(from)) t.starts.set(from, `linux:1:${from}`)
          ended = false
          const response = await t.post("/hook/start", {
            pid: from,
            label: currentLabel,
            source,
            agent: "claude",
            cwd: projectRoot,
          })
          expect(response.status).toBe(200)
          const body = (await response.json()) as { pointers: RoundPointer[] }
          tell(body.pointers)
        }
        for (const next of steps) {
          if (next === "send") {
            const { id } = t.sendRound(page.id, `note ${sent.length}`)
            sent.push(id)
            if (ended) waiting.add(id)
          } else if (next === "end") {
            await t.post("/hook/end", { pid: current, label: currentLabel, reason: "other" })
            ended = true
            for (const id of sent) waiting.add(id)
          } else if (next === "back") await begin(current, "startup")
          else if (next === "take-over") {
            await t.post("/hook/end", { pid: current, label: currentLabel, reason: "other" })
            t.starts.delete(current)
            current = nextPid++
            waiting.clear()
            await begin(current, "resume")
          } else if (next === "attach") {
            current = nextPid++
            currentLabel = `session-${current}`
            const other = await t.startSession(current, currentLabel)
            const request = { page: page.id, identities: other.identities, owner: null }
            expect((await t.post("/attach", request)).status).toBe(200)
            ended = false
            waiting.clear()
          } else if (next === "prompt") {
            const response = await t.post("/hook/prompt", { pid: current })
            const body = (await response.json()) as { pointers: RoundPointer[] }
            tell(body.pointers)
          } else {
            const last = sent.at(-1)
            if (last && t.inbox.round(last)?.state.stage === "orphaned")
              await t.post("/show", { round: last, identities: [], owner: null })
          }

          const owner = t.pages.get(page.id)?.page.pairing?.owner
          if (!owner) throw new Error("The page lost its owner")
          expect(t.owners.state(owner).status === "gone").toBe(ended)
          expect(t.inbox.summaries({ pageId: page.id }).map(({ id }) => id)).toEqual(sent)
          for (const [index, id] of sent.entries()) {
            const round = t.inbox.round(id)
            expect(round?.notes.map((note) => note.body)).toEqual([`note ${index}`])
            expect(round?.owner).toBe(owner)
            const here = told.get(`${current}:${currentLabel}`)?.includes(id) ?? false
            expect(round?.state.stage).toBe(
              waiting.has(id) ? "orphaned" : here ? "announced" : "queued",
            )
          }
          for (const ids of told.values()) {
            expect(ids).toEqual(sent.filter((id) => ids.includes(id)))
          }
        }
      }),
      { numRuns: 60 },
    )
  })
})

describe("hook routes", () => {
  test("agent claude from hook start reaches its pairing, status, live sessions and note author", async () => {
    const t = setup()
    const session = await t.startSession(4821, "larkspur-session", "claude")
    const started = await t.post("/hook/start", {
      pid: session.pid,
      label: session.label,
      source: "resume",
      agent: "claude",
      cwd: projectRoot,
    })
    expect(PairResult.parse(await started.json()).pairing.agent).toBe("claude")

    const status = await t.post("/status", { identities: session.identities, owner: null })
    expect(ServiceStatus.parse(await status.json()).owner?.agent).toBe("claude")

    expect(t.owners.liveSessions()).toEqual([
      expect.objectContaining({ owner: session.ownerId, agent: "claude" }),
    ])

    const { page } = await t.openServer(session)
    const posted = await t.post("/note", {
      page: page.id,
      intent: "question",
      body: "Should this card keep its shadow?",
      at: ["main", "[data-source-target=card]"],
      identities: session.identities,
      owner: null,
    })
    expect(posted.status).toBe(200)
    expect(AgentNoteResult.parse(await posted.json()).note.author).toEqual({
      kind: "agent",
      owner: session.ownerId,
      name: "larkspur-session",
      agent: "claude",
    })
  })

  test("a wait armed before a round arrives answers woken with its pointer, announced under the current label", async () => {
    const t = setup()
    await t.startSession(4821, "first-context")
    const session = await t.startSession(4821, "after-clear")
    const { page } = await t.openServer(session)
    const messages = t.socket(page.id)

    const waiting = t.app.request(`/hook/wait?pid=${session.pid}&timeoutSeconds=30`)
    await until("the wait to arm", () => t.waiters.isArmed(session.ownerId))
    const round = t.sendRound(page.id, "Tighten the card padding")
    t.waiters.wake(session.ownerId)

    const response = await waiting
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({
      outcome: "woken",
      pointers: [{ roundId: round.id, pageId: page.id, noteCount: 1 }],
    })
    expect(t.inbox.round(round.id)?.state.stage).toBe("announced")
    expect(
      t.db.query("SELECT owner_id, label FROM announcements WHERE round_id = ?").all(round.id),
    ).toEqual([{ owner_id: session.ownerId, label: "after-clear" }])
    expect(
      messages.flatMap((message) =>
        message.type === "pairing" ? [message.pairing?.listener] : [],
      ),
    ).toEqual(["armed", "none"])
    expect(messages).toContainEqual(
      expect.objectContaining({
        type: "round",
        round: expect.objectContaining({ id: round.id }),
      }),
    )
  })

  test("a second wait for the same pid answers the first with replaced", async () => {
    const t = setup()
    const session = await t.startSession(4821, "larkspur-session")
    const first = t.app.request(`/hook/wait?pid=${session.pid}&timeoutSeconds=30`)
    await until("the first wait to arm", () => t.waiters.isArmed(session.ownerId))
    const second = t.app.request(`/hook/wait?pid=${session.pid}&timeoutSeconds=30`)

    expect(await (await first).json()).toEqual({ outcome: "replaced" })
    expect(t.waiters.isArmed(session.ownerId)).toBe(true)
    t.waiters.cancelAll()
    expect(await (await second).json()).toEqual({ outcome: "cancelled" })
  })

  test("cancelling every waiter answers a pending wait with cancelled and no pointers", async () => {
    const t = setup()
    const session = await t.startSession(4821, "larkspur-session")
    const waiting = t.app.request(`/hook/wait?pid=${session.pid}&timeoutSeconds=30`)
    await until("the wait to arm", () => t.waiters.isArmed(session.ownerId))
    t.waiters.cancelAll()

    const response = await waiting
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ outcome: "cancelled" })
  })

  test("a wait that finds a pending round answers at once without arming", async () => {
    const t = setup()
    const session = await t.startSession(4821, "larkspur-session")
    const { page } = await t.openServer(session)
    const round = t.sendRound(page.id, "Fix the header wrap")
    const messages = t.socket(page.id)

    const response = await t.app.request(`/hook/wait?pid=${session.pid}&timeoutSeconds=600`)
    expect(await response.json()).toEqual({
      outcome: "woken",
      pointers: [{ roundId: round.id, pageId: page.id, noteCount: 1 }],
    })
    expect(t.waiters.isArmed(session.ownerId)).toBe(false)
    expect(messages.filter((message) => message.type === "pairing")).toEqual([])
    expect(t.inbox.round(round.id)?.state.stage).toBe("announced")
  })

  test("a wait that times out answers timeout", async () => {
    const t = setup()
    const session = await t.startSession(4821, "larkspur-session")
    const response = await t.app.request(`/hook/wait?pid=${session.pid}&timeoutSeconds=0`)
    expect(await response.json()).toEqual({ outcome: "timeout" })
  })

  test("hook prompt marks the owner busy and points only at unclaimed rounds not yet announced", async () => {
    const t = setup()
    const session = await t.startSession(4821, "larkspur-session")
    const { page } = await t.openServer(session)
    const announced = t.sendRound(page.id, "Announced already")
    await t.app.request(`/hook/wait?pid=${session.pid}&timeoutSeconds=0`)
    const claimed = t.sendRound(page.id, "Claimed already")
    await t.post("/show", { round: claimed.id, identities: session.identities, owner: null })
    const fresh = t.sendRound(page.id, "Not seen yet")

    const response = await t.post("/hook/prompt", { pid: session.pid })
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({
      pointers: [{ roundId: fresh.id, pageId: page.id, noteCount: 1 }],
    })
    expect(t.owners.state(session.ownerId)).toEqual({ status: "busy" })
    expect(t.inbox.round(announced.id)?.state.stage).toBe("announced")

    await t.post("/hook/stop", { pid: session.pid })
    expect(t.owners.state(session.ownerId)).toEqual({ status: "live" })
  })

  test("hook start points at rounds pending for the owner and pushes its pairing to its pages", async () => {
    const t = setup()
    const session = await t.startSession(4821, "first-context")
    const { page } = await t.openServer(session)
    const round = t.sendRound(page.id, "Queued before the clear")
    const messages = t.socket(page.id)

    const response = await t.post("/hook/start", {
      pid: session.pid,
      label: "after-clear",
      source: "clear",
      agent: "claude",
      cwd: projectRoot,
    })
    const body = await response.json()
    expect(body.pointers).toEqual([{ roundId: round.id, pageId: page.id, noteCount: 1 }])
    expect(PairResult.parse(body).pairing.generation).toBe(PairingGeneration.parse(1))
    expect(messages).toContainEqual({
      type: "pairing",
      pairing: expect.objectContaining({
        owner: session.ownerId,
        process: expect.objectContaining({ label: "after-clear" }),
      }),
    })
  })

  test("hook end with logout makes the owner gone and orphans its unclaimed rounds", async () => {
    const t = setup()
    const session = await t.startSession(4821, "larkspur-session")
    const { page } = await t.openServer(session)
    const round = t.sendRound(page.id, "Left behind")
    const messages = t.socket(page.id)

    const response = await t.post("/hook/end", {
      pid: session.pid,
      label: session.label,
      reason: "logout",
    })
    expect(response.status).toBe(200)
    expect(t.owners.state(session.ownerId)).toEqual({ status: "gone", reason: "ended" })
    expect(t.inbox.round(round.id)?.state.stage).toBe("orphaned")
    expect(messages).toContainEqual({
      type: "pairing",
      pairing: expect.objectContaining({ state: { status: "gone", reason: "ended" } }),
    })
  })

  test("an unregistered pid is 404 on prompt, stop, wait and end", async () => {
    const t = setup()
    const pid = 7777
    expect((await t.post("/hook/prompt", { pid })).status).toBe(404)
    expect((await t.post("/hook/stop", { pid })).status).toBe(404)
    expect((await t.app.request(`/hook/wait?pid=${pid}&timeoutSeconds=1`)).status).toBe(404)
    expect((await t.post("/hook/end", { pid, label: "nobody", reason: "logout" })).status).toBe(404)
  })

  test("a malformed hook body is 400", async () => {
    const t = setup()
    expect((await t.post("/hook/start", { pid: 4821, label: "x", source: "boot" })).status).toBe(
      400,
    )
    expect((await t.app.request("/hook/wait?pid=abc&timeoutSeconds=1")).status).toBe(400)
  })

  test("hook routes never carry note content", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.stringMatching(/^[A-Za-z0-9]{12,24}$/),
        fc.string(),
        fc.integer({ min: 1, max: 3 }),
        async (token, noise, roundCount) => {
          const sentinel = `sentinel-${token}`
          const t = setup()
          const session = await t.startSession(4821, "larkspur-session")
          const { page } = await t.openServer(session)
          const send = () => t.sendRound(page.id, `${noise}${sentinel}`, captureWith(sentinel))
          for (let index = 0; index < roundCount; index++) send()

          const responses: Response[] = []
          responses.push(
            await t.post("/hook/start", {
              pid: session.pid,
              label: "after-clear",
              source: "clear",
              agent: "claude",
              cwd: projectRoot,
            }),
          )
          send()
          responses.push(await t.post("/hook/prompt", { pid: session.pid }))
          send()
          responses.push(await t.app.request(waitUrl(session.pid, 0)))
          responses.push(await t.post("/hook/stop", { pid: session.pid }))
          responses.push(await t.app.request(waitUrl(session.pid, 0)))

          const replaced = t.app.request(waitUrl(session.pid, 30))
          await until("the first wait to arm", () => t.waiters.isArmed(session.ownerId))
          const woken = t.app.request(waitUrl(session.pid, 30))
          responses.push(await replaced)
          send()
          t.waiters.wake(session.ownerId)
          responses.push(await woken)
          const cancelled = t.app.request(waitUrl(session.pid, 30))
          await until("the last wait to arm", () => t.waiters.isArmed(session.ownerId))
          t.waiters.cancelAll()
          responses.push(await cancelled)

          responses.push(await t.post("/hook/prompt", { pid: 7777 }))
          responses.push(await t.post("/hook/start", { pid: 4821, label: sentinel }))
          responses.push(await t.app.request(waitUrl(session.pid, -1)))
          responses.push(
            await t.post("/hook/end", { pid: session.pid, label: "after-clear", reason: "clear" }),
          )

          const texts = await Promise.all(responses.map((response) => response.text()))
          expect(responses.map((response) => response.status)).toEqual([
            200, 200, 200, 200, 200, 200, 200, 200, 404, 400, 400, 200,
          ])
          expect(texts[0]).toContain('"pointers":[{')
          expect(texts[6]).toContain('"outcome":"woken"')
          const captureOnly = [
            "viewport",
            "devicePixelRatio",
            "theme",
            "computedStyles",
            "surroundingText",
            "landmark",
            "consoleErrors",
            "completeness",
            "omittedParts",
            "capture",
          ]
          for (const text of texts) {
            expect(text).not.toContain(sentinel)
            for (const field of captureOnly) expect(text).not.toContain(field)
          }
          for (const [index, text] of texts.entries()) {
            if (responses[index]?.status !== 200) continue
            const { pointers = [] } = JSON.parse(text) as { pointers?: object[] }
            for (const pointer of pointers) {
              expect(Object.keys(pointer).sort()).toEqual(["noteCount", "pageId", "roundId"])
            }
          }
        },
      ),
      { numRuns: 30 },
    )
  })
})

describe("agent routes", () => {
  test("show claims the round, pushes it and fences the capture under untrustedCapture", async () => {
    const t = setup()
    const session = await t.startSession(4821, "larkspur-session")
    const { page } = await t.openServer(session)
    const capture = captureWith("captured")
    const round = t.sendRound(page.id, "Card padding is cramped", capture)
    const messages = t.socket(page.id)

    const response = await t.post("/show", {
      round: round.id,
      identities: session.identities,
      owner: null,
    })
    expect(response.status).toBe(200)
    const show = ShowResult.parse(await response.json())
    expect(show.round).toEqual({
      id: round.id,
      pageId: page.id,
      stage: "claimed",
      url: `${page.origin}/`,
    })
    const [shown] = show.notes
    expect(shown?.untrustedCapture).toEqual(capture)
    expect(shown?.authored.body).toBe("Card padding is cramped")
    expect(Object.keys(shown?.authored ?? {})).not.toContain("capture")
    expect(t.inbox.round(round.id)?.state.stage).toBe("claimed")
    expect(messages).toContainEqual({
      type: "round",
      round: expect.objectContaining({
        id: round.id,
        state: expect.objectContaining({ stage: "claimed" }),
      }),
    })
  })

  test("show of an unknown round is 404", async () => {
    const t = setup()
    const response = await t.post("/show", { round: "R404", identities: [], owner: null })
    expect(response.status).toBe(404)
  })

  test("show and done by an owner that does not own the round are refused with 409", async () => {
    const t = setup()
    const owner = await t.startSession(4821, "owner-session")
    const other = await t.startSession(5133, "other-session")
    const { page } = await t.openServer(owner)
    const round = t.sendRound(page.id, "Owner's note")
    const noteId = round.notes[0]?.id

    const show = await t.post("/show", {
      round: round.id,
      identities: other.identities,
      owner: null,
    })
    expect(show.status).toBe(409)
    const done = await t.post("/done", {
      note: noteId,
      reply: null,
      identities: other.identities,
      owner: null,
    })
    expect(done.status).toBe(409)
    const viaFlag = await t.post("/show", { round: round.id, identities: [], owner: other.ownerId })
    expect(viaFlag.status).toBe(409)
    expect(t.inbox.round(round.id)?.state.stage).toBe("queued")
    expect(t.inbox.round(round.id)?.notes[0]?.resolution).toEqual({ status: "open" })

    const person = await t.post("/show", { round: round.id, identities: [], owner: null })
    expect(person.status).toBe(200)
  })

  test("an explicit owner that names no known owner is refused with 409", async () => {
    const t = setup()
    const response = await t.post("/rounds", {
      identities: [],
      owner: OwnerId.parse("o_missing"),
    })
    expect(response.status).toBe(409)
  })

  test("done with a reply marks the note answered and pushes the round", async () => {
    const t = setup()
    const session = await t.startSession(4821, "larkspur-session")
    const { page } = await t.openServer(session)
    const round = t.sendRound(page.id, "Why is this grey?")
    const noteId = round.notes[0]?.id
    const messages = t.socket(page.id)

    const response = await t.post("/done", {
      note: noteId,
      reply: "It inherits the muted token",
      identities: session.identities,
      owner: null,
    })
    expect(response.status).toBe(200)
    const done = DoneResult.parse(await response.json())
    expect<unknown>(done).toEqual({
      roundId: round.id,
      noteId,
      resolution: {
        status: "answered",
        reply: "It inherits the muted token",
        at: "2026-10-09T18:00:00.000Z",
      },
    })
    expect(t.inbox.round(round.id)?.notes[0]?.resolution.status).toBe("answered")
    expect(messages).toContainEqual({
      type: "round",
      round: expect.objectContaining({
        notes: [expect.objectContaining({ resolution: done.resolution })],
      }),
    })
  })

  test("a second /done answers 409 with the first closing and preserves it", async () => {
    const t = setup()
    const session = await t.startSession(4821, "owner-session")
    const { page } = await t.openServer(session)
    const round = t.sendRound(page.id, "Fix the title.")
    const [note] = round.notes
    if (!note) throw new Error("Expected a note")
    const body = { note: note.id, identities: session.identities, owner: null }
    const proof = "/tmp/shot.png"
    const first = await t.post("/done", { ...body, reply: null, proof })
    expect(first.status).toBe(200)

    const response = await t.post("/done", { ...body, reply: "New reply" })
    expect(response.status).toBe(409)
    expect(await response.text()).toBe(
      `${note.id} is already done since 2026-10-09T18:00:00.000Z, proof: /tmp/shot.png. Nothing was changed.`,
    )
    expect(t.inbox.round(round.id)?.notes[0]?.resolution).toEqual({
      status: "done",
      at: "2026-10-09T18:00:00.000Z",
      proof,
    })
  })

  test("rounds check returns only the requested round without claiming it or changing focus", async () => {
    const t = setup()
    const session = await t.startSession(4821, "owner-session")
    const { page } = await t.openServer(session)
    const older = t.sendRound(page.id, "Fix the footer.")
    t.inbox.claim(older.id)
    const round = t.sendRound(page.id, "Fix the title.")
    const response = await t.post("/rounds", {
      check: round.id,
      identities: session.identities,
      owner: null,
    })
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({
      rounds: [
        {
          id: round.id,
          pageId: page.id,
          owner: session.ownerId,
          stage: "queued",
          noteCount: 1,
          doneCount: 0,
          answeredCount: 0,
        },
      ],
      check: {
        roundId: round.id,
        open: [{ noteId: round.notes[0]?.id, part: null }],
        withoutProof: [],
        neverSplit: [],
      },
    })
    expect(t.inbox.round(round.id)).toEqual(round)
    expect(t.inbox.conversation.focus(session.ownerId)).toEqual({
      pageId: page.id,
      roundId: older.id,
    })
  })

  test("rounds check refuses another owner's round", async () => {
    const t = setup()
    const session = await t.startSession(4821, "owner-session")
    const other = await t.startSession(5133, "other-session")
    const { page } = await t.openServer(session)
    const round = t.sendRound(page.id, "Fix the title.")
    const response = await t.post("/rounds", {
      check: round.id,
      identities: [],
      owner: other.ownerId,
    })
    expect(response.status).toBe(409)
    expect(await response.text()).toBe(`Round ${round.id} belongs to another owner`)
    expect(t.inbox.round(round.id)).toEqual(round)
  })

  test("rounds check returns 404 for an unknown round", async () => {
    const t = setup()
    const response = await t.post("/rounds", { check: "R404", identities: [], owner: null })
    expect(response.status).toBe(404)
    expect(await response.text()).toBe("Unknown round R404")
  })

  test.each([
    ["one request", "sent", ["Fix the title."], 400],
    ["blank text", "sent", ["Fix the title.", " "], 400],
    ["multiline text", "sent", ["Fix the title.", "Fix\nthe footer."], 400],
    ["overlong text", "sent", ["Fix the title.", "x".repeat(501)], 400],
    ["another owner's note", "sent", ["Fix the title.", "Fix the footer."], 409],
    ["draft note", "draft", ["Fix the title.", "Fix the footer."], 404],
    ["unknown note", "unknown", ["Fix the title.", "Fix the footer."], 404],
  ] as const)("split refuses %s", async (name, kind, requests, status) => {
    const t = setup()
    const session = await t.startSession(4821, "owner-session")
    const other = await t.startSession(5133, "other-session")
    const { page } = await t.openServer(session)
    const round = t.sendRound(page.id, "Fix the title.")
    const [sent] = round.notes
    if (!sent) throw new Error("Expected a note")
    const note =
      kind === "draft"
        ? t.inbox.createDraft(page.id, DraftBody.parse(sent)).id
        : kind === "unknown"
          ? "N404"
          : sent.id
    const owner = name === "another owner's note" ? other.ownerId : session.ownerId
    const response = await t.post("/split", { note, requests, identities: [], owner })
    expect(response.status).toBe(status)
    if (status === 409)
      expect(await response.text()).toBe(`Note ${note} belongs to another owner's round`)
    if (status === 404) expect(await response.text()).toBe(`Unknown note ${note}`)
    expect(t.inbox.round(round.id)).toEqual(round)
  })

  test("split pushes the updated round with every open part to its page", async () => {
    const t = setup()
    const session = await t.startSession(4821, "owner-session")
    const { page } = await t.openServer(session)
    const round = t.sendRound(page.id, "Fix the title and footer.")
    const [note] = round.notes
    if (!note) throw new Error("Expected a note")
    const messages = t.socket(page.id)
    const response = await t.post("/split", {
      note: note.id,
      requests: ["Fix the title.", "Fix the footer."],
      identities: [],
      owner: session.ownerId,
    })
    expect(response.status).toBe(200)
    const parts = [
      { text: "Fix the title.", resolution: { status: "open" as const } },
      { text: "Fix the footer.", resolution: { status: "open" as const } },
    ]
    expect(await response.json()).toEqual({ roundId: round.id, noteId: note.id, parts })
    expect(messages).toEqual([
      {
        type: "round",
        round: { ...round, notes: [{ ...note, resolution: { status: "open", parts } }] },
      },
    ])
  })

  test("done on an unknown note is 404", async () => {
    const t = setup()
    const response = await t.post("/done", {
      note: "N404",
      reply: null,
      identities: [],
      owner: null,
    })
    expect(response.status).toBe(404)
  })

  test("note pushes an agent-note to every live socket of the page", async () => {
    const t = setup()
    const session = await t.startSession(4821, "larkspur-session")
    const { page } = await t.openServer(session)
    const first = t.socket(page.id)
    const second = t.socket(page.id)

    const response = await t.post("/note", {
      page: page.id,
      intent: "change",
      body: "Moved the button into the card footer",
      at: ["[data-source-target=card]"],
      role: "button",
      name: "Save",
      identities: session.identities,
      owner: null,
    })
    expect(response.status).toBe(200)
    const { note, anchorStatus } = AgentNoteResult.parse(await response.json())
    expect(anchorStatus).toBe("unanchored")
    expect(note.target).toEqual({
      kind: "element",
      anchor: expect.objectContaining({
        selector: ["[data-source-target=card]"],
        role: "button",
        name: "Save",
      }),
    })
    expect(first).toEqual([{ type: "agent-note", note }])
    expect(second).toEqual([{ type: "agent-note", note }])
  })

  test("note refuses with no owner resolved and is 404 for an unknown page", async () => {
    const t = setup()
    const session = await t.startSession(4821, "larkspur-session")
    const { page } = await t.openServer(session)
    const note = { intent: "fix", body: "x", at: ["main"] }
    const unowned = await t.post("/note", { ...note, page: page.id, identities: [], owner: null })
    expect(unowned.status).toBe(409)
    const unknown = await t.post("/note", {
      ...note,
      page: "nowhere",
      identities: session.identities,
      owner: null,
    })
    expect(unknown.status).toBe(404)
  })

  test("open of a folder calls onPageOpened and keeps the file name in the url", async () => {
    const t = setup()
    const folder = await mkdtemp(join(tmpdir(), "iter8-"))
    directories.push(folder)
    const response = await t.post("/open", {
      target: { kind: "folder", root: folder, file: "index.html" },
      upstreams: [],
      identities: [],
      owner: null,
      cwd: projectRoot,
    })
    expect(response.status).toBe(200)
    const open = OpenResult.parse(await response.json())
    expect(open.page.target).toEqual({ kind: "folder", root: realpathSync(folder) })
    expect(open.url).toBe(`${open.page.origin}/index.html`)
    expect(open.poolPorts).toEqual([3990, 3991, 3992, 3993])
    expect(t.opened.map((record) => record.page)).toEqual([open.page])
  })

  test("open returns each requested path on the same page origin and retains the token", async () => {
    const t = setup()
    const first = await t.openServer(null)
    const second = await t.openServer(null, `${devServer}/checkout?step=2#pay`)
    const third = await t.openServer(null, `${devServer}/account`)
    expect(first.url).toBe(`${first.page.origin}/`)
    expect(second.url).toBe(`${first.page.origin}/checkout?step=2#pay`)
    expect(third.url).toBe(`${first.page.origin}/account`)
    expect([second.page.id, third.page.id]).toEqual([first.page.id, first.page.id])
    expect([second.landingUrl, third.landingUrl]).toEqual([first.landingUrl, first.landingUrl])
    expect(t.opened).toHaveLength(3)
    expect(new Set(t.opened.map(({ token }) => token)).size).toBe(1)
    const other = await t.openServer(null, "http://localhost:4000")
    expect(other.page.id).not.toBe(first.page.id)
  })

  test.each([
    ["/a%20file/%23", "/a%20file/%23"],
    ["?step=2", "/?step=2"],
    ["#pay", "/#pay"],
    ["/?#", "/"],
  ])("open with server URL suffix %s returns %s", async (requested, expected) => {
    const t = setup()
    const { page, url } = await t.openServer(null, `${devServer}${requested}`)
    expect(url).toBe(`${page.origin}${expected}`)
  })

  test("concurrent opens of different paths and a duplicate share one page and token", async () => {
    const t = setup()
    const [first, second, duplicate] = await Promise.all([
      t.openServer(null, `${devServer}/account`),
      t.openServer(null, `${devServer}/checkout?step=2#pay`),
      t.openServer(null, `${devServer}/account`),
    ])
    expect(t.pages.list().map(({ page }) => page.id)).toEqual([first.page.id])
    expect(second.page.id).toBe(first.page.id)
    expect(second.landingUrl).toBe(first.landingUrl)
    expect(duplicate).toEqual(first)
  })

  test("open by a resolved owner pairs the page and returns a landing fragment LandingFragment parses", async () => {
    const t = setup()
    const session = await t.startSession(4821, "larkspur-session")
    const open = await t.openServer(session)
    expect(open.page.pairing).toEqual({
      owner: session.ownerId,
      generation: PairingGeneration.parse(1),
    })
    const landing = new URL(open.landingUrl)
    expect(landing.origin + landing.pathname).toBe(`${open.page.origin}${LANDING_PATH}`)
    const fragment = LandingFragment.parse(
      Object.fromEntries(new URLSearchParams(landing.hash.slice(1))),
    )
    expect<unknown>(fragment).toEqual({
      m: t.machineId,
      p: open.page.id,
      t: t.pages.get(open.page.id)?.token,
    })
  })

  test.each(["live", "busy", "background", "unknown"] as const)(
    "open refuses to take over a page whose owner is %s before adding upstreams or changing delivery",
    async (status) => {
      const t = setup()
      const previousOwner =
        status === "unknown"
          ? OwnerId.parse(
              t.owners.register({
                pid: 4821,
                label: "first-session",
                source: "startup",
                agent: "claude",
                cwd: projectRoot,
              })?.owner,
            )
          : (await t.startSession(4821, "first-session")).ownerId
      const second = await t.startSession(5133, "second-session")
      const initial = await t.post("/open", {
        target: { kind: "server", upstream: devServer },
        upstreams: [],
        identities: [],
        owner: previousOwner,
        cwd: projectRoot,
      })
      expect(initial.status).toBe(200)
      const { page } = OpenResult.parse(await initial.json())
      if (status === "busy") t.owners.setBusy(previousOwner, true)
      if (status === "background") t.owners.setStopped(previousOwner, { agents: 1, tasks: 0 })
      expect(t.owners.state(previousOwner).status).toBe(status)
      const round = t.sendRound(page.id, "Sent to the first session")
      const messages = t.socket(page.id)

      const request = {
        target: { kind: "server", upstream: `${devServer}/checkout?step=2#pay` },
        upstreams: ["http://localhost:5174"],
        identities: second.identities,
        owner: null,
        cwd: projectRoot,
      }
      for (const response of await Promise.all([
        t.post("/open", request),
        t.post("/open", request),
      ])) {
        expect(response.status).toBe(409)
        expect(await response.text()).toContain(`iter8 attach ${page.id}`)
      }
      expect(t.pages.get(page.id)?.page).toEqual(page)
      expect(t.inbox.round(round.id)).toEqual(round)
      expect(t.opened).toHaveLength(1)
      expect(messages).toEqual([])
    },
  )

  test("a different owner cannot take over a folder page by opening another file", async () => {
    const t = setup()
    const root = await mkdtemp(join(tmpdir(), "iter8-"))
    directories.push(root)
    const first = await t.startSession(4821, "first-session")
    const second = await t.startSession(5133, "second-session")
    const open = (owner: OwnerId, file: string) =>
      t.post("/open", {
        target: { kind: "folder", root, file },
        upstreams: [],
        identities: [],
        owner,
        cwd: projectRoot,
      })
    const initial = await open(first.ownerId, "index.html")
    expect(initial.status).toBe(200)
    const { page } = OpenResult.parse(await initial.json())

    const refused = await open(second.ownerId, "about.html")
    expect(refused.status).toBe(409)
    expect(await refused.text()).toContain(`iter8 attach ${page.id}`)
    expect(t.pages.get(page.id)?.page.pairing).toEqual(page.pairing)
  })

  test("open after the previous owner is gone re-pairs the page and requeues its rounds", async () => {
    const t = setup()
    const first = await t.startSession(4821, "first-session")
    const second = await t.startSession(5133, "second-session")
    const { page } = await t.openServer(first)
    const round = t.sendRound(page.id, "Sent to the first session")
    const ended = await t.post("/hook/end", { pid: first.pid, label: first.label, reason: "other" })
    expect(ended.status).toBe(200)
    expect(t.inbox.round(round.id)?.state.stage).toBe("orphaned")

    const reopened = await t.openServer(second)
    expect(reopened.page.id).toBe(page.id)
    expect(reopened.page.pairing).toEqual({
      owner: second.ownerId,
      generation: PairingGeneration.parse(2),
    })
    expect(t.inbox.round(round.id)).toMatchObject({
      owner: second.ownerId,
      state: { stage: "queued" },
    })
    const waited = await t.app.request(`/hook/wait?pid=${second.pid}&timeoutSeconds=0`)
    expect(await waited.json()).toEqual({
      outcome: "woken",
      pointers: [{ roundId: round.id, pageId: page.id, noteCount: 1 }],
    })
  })

  test("open pairs a previously unowned page when a caller resolves", async () => {
    const t = setup()
    const unowned = await t.openServer(null)
    expect(unowned.page.pairing).toBeNull()
    const session = await t.startSession(4821, "larkspur-session")

    const paired = await t.openServer(session, `${devServer}/checkout`)
    expect(paired.page.id).toBe(unowned.page.id)
    expect(paired.page.pairing).toEqual({
      owner: session.ownerId,
      generation: PairingGeneration.parse(1),
    })
  })

  test("concurrent opens by different owners pair an unowned page only once", async () => {
    const t = setup()
    const { page } = await t.openServer(null)
    const first = await t.startSession(4821, "first-session")
    const second = await t.startSession(5133, "second-session")
    const contenders = await Promise.all(
      [first, second].map(async ({ ownerId }) => ({
        ownerId,
        response: await t.post("/open", {
          target: { kind: "server", upstream: devServer },
          upstreams: [],
          identities: [],
          owner: ownerId,
          cwd: projectRoot,
        }),
      })),
    )
    expect(contenders.map(({ response }) => response.status).sort()).toEqual([200, 409])
    const winner = contenders.find(({ response }) => response.status === 200)
    if (!winner) throw new Error("No open request succeeded")
    expect(t.pages.get(page.id)?.page.pairing).toEqual({
      owner: winner.ownerId,
      generation: PairingGeneration.parse(1),
    })
  })

  test.each(["the same owner", "an ownerless caller"])(
    "open by %s retains the original pairing and queued round",
    async (caller) => {
      const t = setup()
      const owner = await t.startSession(4821, "larkspur-session")
      const { page } = await t.openServer(owner)
      const round = t.sendRound(page.id, "Keep this round queued")

      const reopened = await t.openServer(caller === "the same owner" ? owner : null)
      expect(reopened.page.id).toBe(page.id)
      expect(reopened.page.pairing).toEqual({
        owner: owner.ownerId,
        generation: PairingGeneration.parse(1),
      })
      expect(t.inbox.round(round.id)).toEqual(round)
    },
  )

  test("attach pairs a page with the resolved owner and refuses without one", async () => {
    const t = setup()
    const first = await t.startSession(4821, "first-session")
    const second = await t.startSession(5133, "second-session")
    const { page } = await t.openServer(first)
    const messages = t.socket(page.id)

    expect((await t.post("/attach", { page: page.id, identities: [], owner: null })).status).toBe(
      409,
    )
    const unknown = await t.post("/attach", {
      page: "nowhere",
      identities: second.identities,
      owner: null,
    })
    expect(unknown.status).toBe(404)

    const response = await t.post("/attach", {
      page: page.id,
      identities: second.identities,
      owner: null,
    })
    expect(response.status).toBe(200)
    const { pairing } = PairResult.parse(await response.json())
    expect(pairing.owner).toBe(second.ownerId)
    expect(pairing.generation).toBe(PairingGeneration.parse(2))
    expect(messages).toContainEqual({ type: "pairing", pairing })
  })

  test("rounds lists the resolved owner's rounds, and every round with no owner", async () => {
    const t = setup()
    const first = await t.startSession(4821, "first-session")
    const second = await t.startSession(5133, "second-session")
    const firstPage = (await t.openServer(first)).page
    const secondPage = (await t.openServer(second, "http://localhost:4000")).page
    const firstRound = t.sendRound(firstPage.id, "First")
    const secondRound = t.sendRound(secondPage.id, "Second")

    const ids = async (body: unknown) =>
      RoundsResult.parse(await (await t.post("/rounds", body)).json()).rounds.map(
        (round) => round.id,
      )
    expect(await ids({ identities: first.identities, owner: null })).toEqual([firstRound.id])
    expect(await ids({ identities: first.identities, owner: second.ownerId })).toEqual([
      secondRound.id,
    ])
    expect(await ids({ identities: [], owner: null })).toEqual([firstRound.id, secondRound.id])
  })

  test("screenshots answer PNG bytes by ref and 404 for an unknown ref", async () => {
    const t = setup()
    const { page } = await t.openServer(null)
    const png = pngBytes(64, 32)
    const stored = t.screenshots.store(page.id, png)
    if (!stored) throw new Error("The PNG was not stored")

    const response = await t.app.request(`/screenshots/${stored.ref}`)
    expect(response.status).toBe(200)
    expect(response.headers.get("content-type")).toBe("image/png")
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(png)
    expect((await t.app.request("/screenshots/missing")).status).toBe(404)
  })

  test("status reports the resolved owner, or none", async () => {
    const t = setup()
    const session = await t.startSession(4821, "larkspur-session")
    const resolved = await t.post("/status", { identities: session.identities, owner: null })
    expect(ServiceStatus.parse(await resolved.json()).owner?.owner).toBe(session.ownerId)
    const none = await t.post("/status", { identities: [], owner: null })
    expect(ServiceStatus.parse(await none.json()).owner).toBeNull()
  })

  test("drain answers 202 and then drains", async () => {
    const t = setup()
    const response = await t.post("/drain", {})
    expect(response.status).toBe(202)
    await until("drain to run", () => t.drains.length === 1)
  })
})

const waitUrl = (pid: number, seconds: number) => `/hook/wait?pid=${pid}&timeoutSeconds=${seconds}`

describe("hook waits and prompts, in depth", () => {
  const capCases = (["start", "prompt", "wait"] as const).flatMap((route) =>
    ([0, 5, 6] as const).map((count) => [route, count] as const),
  )

  test.each(capCases)(
    "%s announces at most the five oldest of %i pending rounds",
    async (route, count) => {
      const t = setup()
      const session = await t.startSession(4821, "review-session")
      const { page } = await t.openServer(session)
      const pointers = Array.from({ length: count }, (_, i) => {
        const round = t.sendRound(page.id, `Review ${i + 1}`)
        return { roundId: round.id, pageId: page.id, noteCount: 1 }
      })
      const announcements = () =>
        t.db.query("SELECT round_id FROM announcements ORDER BY round_id").all()
      const events = t.socket(page.id)
      const call = () => {
        if (route === "wait") return t.app.request(waitUrl(session.pid, 0))
        if (route === "prompt") return t.post("/hook/prompt", { pid: session.pid })
        return t.post("/hook/start", {
          pid: session.pid,
          label: session.label,
          source: "resume",
          agent: "claude",
          cwd: projectRoot,
        })
      }
      const first = await call()
      expect(first.status).toBe(200)
      const firstBody = await first.json()
      if (route === "wait" && count === 0) {
        expect(firstBody).toEqual({ outcome: "timeout" })
      } else {
        expect(firstBody.pointers).toEqual(pointers.slice(0, 5))
        if (route === "wait") expect(firstBody.outcome).toBe("woken")
      }
      expect(announcements()).toEqual(pointers.slice(0, 5).map((p) => ({ round_id: p.roundId })))
      expect(events.flatMap((event) => (event.type === "round" ? [event.round.id] : []))).toEqual(
        pointers.slice(0, 5).map((p) => p.roundId),
      )
      if (count === 6) {
        expect(t.inbox.pending(session.ownerId, session.label)).toEqual(pointers.slice(5))
        const next = await call()
        expect(next.status).toBe(200)
        expect((await next.json()).pointers).toEqual([pointers[5]])
        expect(announcements()).toEqual(pointers.map((p) => ({ round_id: p.roundId })))
      }
    },
  )

  test("a hook wake announces five rounds and leaves the sixth for the next hook", async () => {
    const t = setup()
    const session = await t.startSession(4821, "review-session")
    const { page } = await t.openServer(session)
    const waiting = t.app.request(waitUrl(session.pid, 30))
    await until("the hook wait to arm", () => t.waiters.isArmed(session.ownerId))
    for (let i = 0; i < 6; i++) t.sendRound(page.id, `Review ${i + 1}`)
    t.waiters.wake(session.ownerId)

    expect(await (await waiting).json()).toEqual({
      outcome: "woken",
      pointers: ["R1", "R2", "R3", "R4", "R5"].map((roundId) => ({
        roundId,
        pageId: page.id,
        noteCount: 1,
      })),
    })
    expect(t.db.query("SELECT round_id FROM announcements ORDER BY round_id").all()).toEqual([
      { round_id: "R1" },
      { round_id: "R2" },
      { round_id: "R3" },
      { round_id: "R4" },
      { round_id: "R5" },
    ])
    expect(await (await t.post("/hook/prompt", { pid: session.pid })).json()).toEqual({
      pointers: [{ roundId: "R6", pageId: page.id, noteCount: 1 }],
    })
  })

  test("a wait pending across a label change announces under the label current when it wakes", async () => {
    const t = setup()
    const session = await t.startSession(4821, "first-context")
    const { page } = await t.openServer(session)
    const waiting = t.app.request(waitUrl(session.pid, 30))
    await until("the wait to arm", () => t.waiters.isArmed(session.ownerId))

    await t.startSession(4821, "after-clear")
    const round = t.sendRound(page.id, "Tighten the card padding")
    t.waiters.wake(session.ownerId)

    expect(await (await waiting).json()).toEqual({
      outcome: "woken",
      pointers: [{ roundId: round.id, pageId: page.id, noteCount: 1 }],
    })
    expect(
      t.db.query("SELECT owner_id, label FROM announcements WHERE round_id = ?").all(round.id),
    ).toEqual([{ owner_id: session.ownerId, label: "after-clear" }])
  })

  test("waits for different owners are replaced, woken and answered independently", async () => {
    const t = setup()
    const a = await t.startSession(4821, "session-a")
    const b = await t.startSession(5133, "session-b")
    const pageA = (await t.openServer(a)).page
    const pageB = (await t.openServer(b, "http://localhost:4000")).page

    const firstA = t.app.request(waitUrl(a.pid, 30))
    const waitB = t.app.request(waitUrl(b.pid, 30))
    await until(
      "both waits to arm",
      () => t.waiters.isArmed(a.ownerId) && t.waiters.isArmed(b.ownerId),
    )
    const secondA = t.app.request(waitUrl(a.pid, 30))
    expect(await (await firstA).json()).toEqual({ outcome: "replaced" })
    expect(t.waiters.isArmed(b.ownerId)).toBe(true)

    const roundB = t.sendRound(pageB.id, "For session b")
    t.waiters.wake(b.ownerId)
    expect(await (await waitB).json()).toEqual({
      outcome: "woken",
      pointers: [{ roundId: roundB.id, pageId: pageB.id, noteCount: 1 }],
    })
    expect(t.waiters.isArmed(a.ownerId)).toBe(true)

    const roundA = t.sendRound(pageA.id, "For session a")
    t.waiters.wake(a.ownerId)
    expect(await (await secondA).json()).toEqual({
      outcome: "woken",
      pointers: [{ roundId: roundA.id, pageId: pageA.id, noteCount: 1 }],
    })
    expect(
      t.db.query("SELECT owner_id, round_id FROM announcements ORDER BY round_id").all(),
    ).toEqual([
      { owner_id: b.ownerId, round_id: roundB.id },
      { owner_id: a.ownerId, round_id: roundA.id },
    ])
  })

  test("a wait answers every eligible round of its owner, each with its own note count", async () => {
    const t = setup()
    const a = await t.startSession(4821, "session-a")
    const b = await t.startSession(5133, "session-b")
    const pageA = (await t.openServer(a)).page
    const pageB = (await t.openServer(b, "http://localhost:4000")).page
    const wide = t.sendNotes(pageA.id, ["one", "two", "three"])
    const narrow = t.sendRound(pageA.id, "solo")
    t.sendRound(pageB.id, "belongs to session b")

    const response = await t.app.request(waitUrl(a.pid, 600))
    expect(await response.json()).toEqual({
      outcome: "woken",
      pointers: [
        { roundId: wide.id, pageId: pageA.id, noteCount: 3 },
        { roundId: narrow.id, pageId: pageA.id, noteCount: 1 },
      ],
    })
  })

  test("a wait times out after timeoutSeconds, counted in seconds", async () => {
    const t = setup()
    const session = await t.startSession(4821, "larkspur-session")
    const started = performance.now()
    const waiting = t.app.request(waitUrl(session.pid, 1))
    await until("the wait to arm", () => t.waiters.isArmed(session.ownerId))
    expect(await (await waiting).json()).toEqual({ outcome: "timeout" })
    const elapsed = performance.now() - started
    expect(elapsed).toBeGreaterThanOrEqual(900)
    expect(elapsed).toBeLessThan(3000)
  })

  test("a prompt announces what it points at, then points at nothing until the label changes", async () => {
    const t = setup()
    const session = await t.startSession(4821, "first-context")
    const { page } = await t.openServer(session)
    const round = t.sendRound(page.id, "Look at the footer")
    const pointer = { roundId: round.id, pageId: page.id, noteCount: 1 }
    const announced = () =>
      t.db.query("SELECT label FROM announcements WHERE round_id = ? ORDER BY label").all(round.id)

    const first = await t.post("/hook/prompt", { pid: session.pid })
    expect(await first.json()).toEqual({ pointers: [pointer] })
    expect(t.inbox.round(round.id)?.state.stage).toBe("announced")
    expect(announced()).toEqual([{ label: "first-context" }])

    const again = await t.post("/hook/prompt", { pid: session.pid })
    expect(await again.json()).toEqual({ pointers: [] })

    const relabelled = await t.post("/hook/start", {
      pid: session.pid,
      label: "after-clear",
      source: "clear",
      agent: "claude",
      cwd: projectRoot,
    })
    expect((await relabelled.json()).pointers).toEqual([pointer])
    expect(announced()).toEqual([{ label: "after-clear" }, { label: "first-context" }])
    const afterwards = await t.post("/hook/prompt", { pid: session.pid })
    expect(await afterwards.json()).toEqual({ pointers: [] })
  })

  test("a prompt points at and announces only its own owner's rounds, leaving another owner's eligible", async () => {
    const t = setup()
    const a = await t.startSession(4821, "session-a")
    const b = await t.startSession(5133, "session-b")
    const pageA = (await t.openServer(a)).page
    const pageB = (await t.openServer(b, "http://localhost:4000")).page
    const roundA = t.sendRound(pageA.id, "For session a")
    const roundB = t.sendRound(pageB.id, "For session b")
    const announced = () =>
      t.db.query("SELECT owner_id, round_id FROM announcements ORDER BY round_id").all()

    const promptA = await t.post("/hook/prompt", { pid: a.pid })
    expect(await promptA.json()).toEqual({
      pointers: [{ roundId: roundA.id, pageId: pageA.id, noteCount: 1 }],
    })
    expect(announced()).toEqual([{ owner_id: a.ownerId, round_id: roundA.id }])
    expect(t.inbox.round(roundA.id)?.state.stage).toBe("announced")
    expect(t.inbox.round(roundB.id)?.state.stage).toBe("queued")

    const promptB = await t.post("/hook/prompt", { pid: b.pid })
    expect(await promptB.json()).toEqual({
      pointers: [{ roundId: roundB.id, pageId: pageB.id, noteCount: 1 }],
    })
    expect(announced()).toEqual([
      { owner_id: a.ownerId, round_id: roundA.id },
      { owner_id: b.ownerId, round_id: roundB.id },
    ])
  })

  test("hook stop records the background counts it is given, and none as live", async () => {
    const t = setup()
    const session = await t.startSession(4821, "larkspur-session")
    await t.post("/hook/prompt", { pid: session.pid })
    expect((await t.post("/hook/stop", { pid: session.pid, agents: 2, tasks: 1 })).status).toBe(200)
    expect(t.owners.state(session.ownerId)).toEqual({ status: "background", agents: 2, tasks: 1 })
    await t.post("/hook/prompt", { pid: session.pid })
    expect(t.owners.state(session.ownerId)).toEqual({ status: "busy" })
    await t.post("/hook/stop", { pid: session.pid, agents: 0, tasks: 3 })
    expect(t.owners.state(session.ownerId)).toEqual({ status: "background", agents: 0, tasks: 3 })
    await t.post("/hook/stop", { pid: session.pid })
    expect(t.owners.state(session.ownerId)).toEqual({ status: "live" })
  })

  test("hook stop refuses counts that are negative or not whole", async () => {
    const t = setup()
    const session = await t.startSession(4821, "larkspur-session")
    expect((await t.post("/hook/stop", { pid: session.pid, agents: -1 })).status).toBe(400)
    expect((await t.post("/hook/stop", { pid: session.pid, tasks: 1.5 })).status).toBe(400)
  })

  test("a round queued behind a busy turn is delivered when the turn ends with background work running", async () => {
    const t = setup()
    const session = await t.startSession(4821, "larkspur-session")
    const { page } = await t.openServer(session)
    await t.post("/hook/prompt", { pid: session.pid })
    const round = t.sendRound(page.id, "Mid-turn round")
    const waiting = t.client.hook.wait.$get({
      query: { pid: String(session.pid), timeoutSeconds: "25" },
    })
    await t.post("/hook/stop", { pid: session.pid, agents: 1, tasks: 0 })
    const pointer = { roundId: round.id, pageId: page.id, noteCount: 1 }
    expect(await (await waiting).json()).toEqual({ outcome: "woken", pointers: [pointer] })
  })

  test("hook stop and end answer ok", async () => {
    const t = setup()
    const session = await t.startSession(4821, "larkspur-session")
    const stop = await t.post("/hook/stop", { pid: session.pid })
    expect(await stop.json()).toEqual({ ok: true })
    const end = await t.post("/hook/end", {
      pid: session.pid,
      label: session.label,
      reason: "clear",
    })
    expect(await end.json()).toEqual({ ok: true })
  })
})

describe("agent routes, in depth", () => {
  test("show lists every note with its authored fields apart from a capture that is null when absent", async () => {
    const t = setup()
    const session = await t.startSession(4821, "larkspur-session")
    const { page } = await t.openServer(session)
    const capture = captureWith("second")
    const round = t.sendDrafts(page.id, [
      draftBody("first, no capture"),
      draftBody("second, captured", capture),
      draftBody("third, no capture"),
    ])

    const response = await t.post("/show", {
      round: round.id,
      identities: session.identities,
      owner: null,
    })
    const raw = await response.json()
    expect(Object.keys(raw).sort()).toEqual(["notes", "round"])
    expect(Object.keys(raw.round).sort()).toEqual(["id", "pageId", "stage", "url"])
    const stored = t.inbox.round(round.id)?.notes ?? []
    expect(stored).toHaveLength(3)
    expect(raw.notes).toEqual(
      stored.map((note) => ({
        authored: {
          id: note.id,
          author: note.author,
          intent: note.intent,
          body: note.body,
          target: note.target,
          anchorStatus: note.anchorStatus,
          resolution: note.resolution,
        },
        untrustedCapture: note.capture ?? null,
      })),
    )
    expect(raw.notes.map((note: { untrustedCapture: unknown }) => note.untrustedCapture)).toEqual([
      null,
      capture,
      null,
    ])
    expect(raw.notes.map((note: { authored: { body: string } }) => note.authored.body)).toEqual([
      "first, no capture",
      "second, captured",
      "third, no capture",
    ])
    for (const note of raw.notes) {
      expect(Object.keys(note).sort()).toEqual(["authored", "untrustedCapture"])
      expect(Object.keys(note.authored)).not.toContain("capture")
      expect(Object.keys(note.authored).sort()).toEqual([
        "anchorStatus",
        "author",
        "body",
        "id",
        "intent",
        "resolution",
        "target",
      ])
    }
  })

  test("show pushes the claimed round to every live socket of its page and to no other page", async () => {
    const t = setup()
    const session = await t.startSession(4821, "larkspur-session")
    const { page } = await t.openServer(session)
    const { page: other } = await t.openServer(session, "http://localhost:4000")
    const round = t.sendRound(page.id, "Show me")
    const sockets = [t.socket(page.id), t.socket(page.id), t.socket(page.id)]
    const bystander = t.socket(other.id)

    await t.post("/show", { round: round.id, identities: session.identities, owner: null })
    for (const messages of sockets) {
      expect(messages).toEqual([
        {
          type: "round",
          round: expect.objectContaining({
            id: round.id,
            state: expect.objectContaining({ stage: "claimed" }),
          }),
        },
      ])
    }
    expect(bystander).toEqual([])
  })

  test("the nearest registered owner among a caller's identities is the one that acts", async () => {
    const t = setup()
    const outer = await t.startSession(4821, "outer-session")
    const inner = await t.startSession(5133, "inner-session")
    const { page } = await t.openServer(outer)
    const round = t.sendRound(page.id, "Outer's round")
    const [cli, outerIdentity] = outer.identities
    const innerIdentity = inner.identities[1]

    const nearestInner = await t.post("/show", {
      round: round.id,
      identities: [cli, innerIdentity, outerIdentity],
      owner: null,
    })
    expect(nearestInner.status).toBe(409)
    expect(t.inbox.round(round.id)?.state.stage).toBe("queued")

    const nearestOuter = await t.post("/show", {
      round: round.id,
      identities: [cli, outerIdentity, innerIdentity],
      owner: null,
    })
    expect(nearestOuter.status).toBe(200)
    const status = await t.post("/status", {
      identities: [cli, innerIdentity, outerIdentity],
      owner: null,
    })
    expect(ServiceStatus.parse(await status.json()).owner?.owner).toBe(inner.ownerId)
  })

  test("done without an owner resolved acts, closes only the named note and may carry no reply", async () => {
    const t = setup()
    const session = await t.startSession(4821, "larkspur-session")
    const { page } = await t.openServer(session)
    const round = t.sendNotes(page.id, ["first", "second", "third"])
    const [first, second, third] = round.notes
    const messages = t.socket(page.id)

    const closed = await t.post("/done", {
      note: second?.id,
      reply: null,
      identities: [],
      owner: null,
    })
    expect(closed.status).toBe(200)
    const done = DoneResult.parse(await closed.json())
    expect<unknown>(done).toEqual({
      roundId: round.id,
      noteId: second?.id,
      resolution: { status: "done", at: "2026-10-09T18:00:00.000Z" },
    })
    expect(t.inbox.round(round.id)?.notes.map((note) => note.resolution.status)).toEqual([
      "open",
      "done",
      "open",
    ])
    expect(messages).toContainEqual({
      type: "round",
      round: expect.objectContaining({ id: round.id }),
    })

    const answered = await t.post("/done", {
      note: third?.id,
      reply: "Left as is",
      identities: [],
      owner: null,
    })
    expect<unknown>(DoneResult.parse(await answered.json()).noteId).toBe(third?.id)
    expect<unknown>(t.inbox.round(round.id)?.notes.map((note) => note.id)).toEqual([
      first?.id,
      second?.id,
      third?.id,
    ])
    expect(t.inbox.round(round.id)?.notes.map((note) => note.resolution.status)).toEqual([
      "open",
      "done",
      "answered",
    ])
  })

  test("note posts the given words and anchor, names the author by the current label and reaches only its page", async () => {
    const t = setup()
    const session = await t.startSession(4821, "first-context")
    const { page } = await t.openServer(session)
    const { page: other } = await t.openServer(session, "http://localhost:4000")
    await t.startSession(4821, "after-clear")
    const sockets = [t.socket(page.id), t.socket(page.id)]
    const bystander = t.socket(other.id)

    const response = await t.post("/note", {
      page: page.id,
      intent: "question",
      body: "Is this the final copy?",
      at: ["main", "[data-source-target=card] h2"],
      role: "heading",
      name: "Pricing",
      text: "Pricing that scales",
      identities: session.identities,
      owner: null,
    })
    expect(response.status).toBe(200)
    const { note } = AgentNoteResult.parse(await response.json())
    expect(note.body).toBe("Is this the final copy?")
    expect(note.intent).toBe("question")
    expect(note.author).toEqual({
      kind: "agent",
      owner: session.ownerId,
      name: "after-clear",
      agent: "claude",
    })
    expect(note.target).toEqual({
      kind: "element",
      anchor: expect.objectContaining({
        selector: ["main", "[data-source-target=card] h2"],
        role: "heading",
        name: "Pricing",
        text: "Pricing that scales",
      }),
    })
    expect(t.agentNotes.forPage(page.id)).toEqual([note])
    expect(t.agentNotes.forPage(other.id)).toEqual([])
    for (const messages of sockets) expect(messages).toEqual([{ type: "agent-note", note }])
    expect(bystander).toEqual([])

    const bare = await t.post("/note", {
      page: page.id,
      intent: "fix",
      body: "Bare",
      at: ["main"],
      identities: session.identities,
      owner: null,
    })
    const anchor = AgentNoteResult.parse(await bare.json()).note.target
    expect(anchor.kind === "element" && anchor.anchor.text).toBeUndefined()
    expect(anchor.kind === "element" && anchor.anchor.role).toBeUndefined()
  })

  test("note by an owner the page is not paired with, or whose session is gone, is refused with 409", async () => {
    const t = setup()
    const owner = await t.startSession(4821, "owner-session")
    const other = await t.startSession(5133, "other-session")
    const { page } = await t.openServer(owner)
    const note = { page: page.id, intent: "fix", body: "x", at: ["main"] }

    const stranger = await t.post("/note", { ...note, identities: other.identities, owner: null })
    expect(stranger.status).toBe(409)
    await t.post("/hook/end", { pid: owner.pid, label: owner.label, reason: "logout" })
    const gone = await t.post("/note", { ...note, identities: owner.identities, owner: null })
    expect(gone.status).toBe(409)
    expect(t.agentNotes.forPage(page.id)).toEqual([])
  })

  test("open of a folder without a file, or with a name that needs escaping, builds its url", async () => {
    const t = setup()
    const folder = await mkdtemp(join(tmpdir(), "iter8-"))
    directories.push(folder)
    const open = async (file: string | null) => {
      const response = await t.post("/open", {
        target: { kind: "folder", root: folder, file },
        upstreams: [],
        identities: [],
        owner: null,
        cwd: projectRoot,
      })
      expect(response.status).toBe(200)
      return OpenResult.parse(await response.json())
    }
    const bare = await open(null)
    expect(bare.url).toBe(`${bare.page.origin}/`)
    const escaped = await open("my file #1?.html")
    expect(escaped.url).toBe(`${bare.page.origin}/my%20file%20%231%3F.html`)
    expect(new URL(escaped.url).pathname).toBe("/my%20file%20%231%3F.html")
    expect(new URL(escaped.url).hash).toBe("")
  })

  test("open of a dev server records its extra upstreams on distinct pool ports", async () => {
    const t = setup()
    const response = await t.post("/open", {
      target: { kind: "server", upstream: devServer },
      upstreams: ["http://localhost:5174", "http://localhost:5175"],
      identities: [],
      owner: null,
      cwd: projectRoot,
    })
    expect(response.status).toBe(200)
    const open = OpenResult.parse(await response.json())
    expect(open.url).toBe(`${open.page.origin}/`)
    expect(open.poolPorts).toEqual([3990, 3991, 3992, 3993])
    const primaryPort = Number(new URL(open.page.origin).port)
    if (open.page.target.kind !== "server") throw new Error("Expected a server target")
    expect(open.page.target.upstream).toBe(devServer)
    const extras = open.page.target.extraUpstreams
    expect(extras.map((extra) => extra.upstream)).toEqual([
      "http://localhost:5174",
      "http://localhost:5175",
    ])
    const ports = extras.map((extra) => extra.port)
    expect(new Set([primaryPort, ...ports]).size).toBe(3)
    for (const port of ports) expect(open.poolPorts).toContain(port)
  })

  test("open refuses an upstream on a folder target with 400", async () => {
    const t = setup()
    const response = await t.post("/open", {
      target: { kind: "folder", root: "/tmp", file: null },
      upstreams: [devServer],
      identities: [],
      owner: null,
      cwd: projectRoot,
    })
    expect(response.status).toBe(400)
    expect(t.opened).toEqual([])
  })

  test("open of a folder that does not exist is 404, and of more upstreams than the pool holds is 409, opening nothing", async () => {
    const t = setup()
    const root = await mkdtemp(join(tmpdir(), "iter8-"))
    directories.push(root)
    const missing = await t.post("/open", {
      target: { kind: "folder", root: join(root, "typo-dir"), file: null },
      upstreams: [],
      identities: [],
      owner: null,
      cwd: projectRoot,
    })
    expect(missing.status).toBe(404)

    const crowded = await t.post("/open", {
      target: { kind: "server", upstream: devServer },
      upstreams: [5174, 5175, 5176, 5177].map((port) => `http://localhost:${port}`),
      identities: [],
      owner: null,
      cwd: projectRoot,
    })
    expect(crowded.status).toBe(409)
    expect(t.opened).toEqual([])
    expect(t.db.query("SELECT COUNT(*) AS count FROM pages").get()).toEqual({ count: 0 })
  })

  test("a malformed agent route body is 400", async () => {
    const t = setup()
    const session = await t.startSession(4821, "larkspur-session")
    const { page } = await t.openServer(session)
    const caller = { identities: session.identities, owner: null }
    const bodies: Array<[string, unknown]> = [
      ["/open", {}],
      [
        "/open",
        {
          ...caller,
          target: { kind: "folder", root: "/tmp", file: "a/b" },
          upstreams: [],
          cwd: projectRoot,
        },
      ],
      [
        "/open",
        {
          ...caller,
          target: { kind: "server", upstream: "ftp://x" },
          upstreams: [],
          cwd: projectRoot,
        },
      ],
      ["/attach", {}],
      ["/attach", { ...caller }],
      ["/rounds", {}],
      ["/rounds", { identities: "nope", owner: null }],
      ["/rounds", { ...caller, check: "N1" }],
      ["/show", {}],
      ["/show", { ...caller }],
      ["/done", {}],
      ["/done", { ...caller, note: "N1", reply: "" }],
      ["/done", { ...caller, note: "N1", reply: null, part: 1.5 }],
      ["/done", { ...caller, note: "N1", reply: null, proof: "javascript:void(0)" }],
      ["/done", { ...caller, note: "N1", reply: null, proof: "shot.png" }],
      ["/done", { ...caller, note: "N1" }],
      ["/note", {}],
      ["/note", { ...caller, page: page.id, intent: "fix", body: "x", at: [] }],
      ["/note", { ...caller, page: page.id, intent: "shout", body: "x", at: ["main"] }],
      ["/status", {}],
    ]
    for (const [path, body] of bodies) {
      const response = await t.post(path, body)
      expect({ path, status: response.status }).toEqual({ path, status: 400 })
    }
  })
})

describe("agent round delivery confirmation", () => {
  async function deliverySetup() {
    let time = 0
    const t = setup(() => time)
    const session = await t.startSession(4821, "offer-context")
    const { page } = await t.openServer(session)
    const events = t.socket(page.id)
    const waitUrl = `/agent/wait?owner=${session.ownerId}&timeoutSeconds=1`
    const poll = async (delivery = "&delivery=confirm") => {
      const abort = new AbortController()
      const request = t.app.request(waitUrl + delivery, { signal: abort.signal })
      // Keep empty polls from waiting for the request deadline.
      abort.abort()
      const response = await request
      expect(response.status).toBe(200)
      return response.json()
    }
    return {
      ...t,
      session,
      page,
      waitUrl,
      poll,
      advance(ms: number) {
        time += ms
      },
      confirm: (rounds: string[]) => t.post("/agent/delivered", { owner: session.ownerId, rounds }),
      announcements: () =>
        t.db.query("SELECT round_id, label FROM announcements ORDER BY round_id, label").all(),
      roundEvents: () => events.filter((event) => event.type === "round"),
      events,
    }
  }

  const cancelled = { outcome: "cancelled" }
  const deliveryFor = (round: Round, label: string | null = "offer-context") => ({
    kind: "round",
    ...(label && { label }),
    pointer: { roundId: round.id, pageId: round.pageId, noteCount: 1 },
    text: `Review round ${round.id} from ${round.pageId} · 1 note — run \`iter8 show ${round.id}\``,
  })

  test("concurrent confirm waits offer a round once, then re-offer at exactly 60 seconds", async () => {
    const t = await deliverySetup()
    const round = t.sendRound(t.page.id, "Review this")
    const offer = { outcome: "deliver", deliveries: [deliveryFor(round)] }
    const polls = await Promise.all([t.poll(), t.poll()])
    expect(polls.filter((poll) => poll.outcome === "deliver")).toEqual([offer])
    expect(polls.filter((poll) => poll.outcome !== "deliver")).toEqual([cancelled])
    expect(t.announcements()).toEqual([])
    expect(t.roundEvents()).toEqual([])
    expect(t.inbox.round(round.id)?.state.stage).toBe("queued")

    t.advance(59_999)
    expect(await t.poll()).toEqual(cancelled)
    t.advance(1)
    expect(await t.poll()).toEqual(offer)
    expect(await t.poll()).toEqual(cancelled)
    expect(t.announcements()).toEqual([])
    expect(t.roundEvents()).toEqual([])

    const confirmation = await t.confirm([round.id])
    expect(confirmation.status).toBe(200)
    expect(await confirmation.json()).toEqual({ ok: true })
    expect(t.announcements()).toEqual([{ round_id: round.id, label: "offer-context" }])
    expect(t.roundEvents()).toEqual([
      {
        type: "round",
        round: expect.objectContaining({
          id: round.id,
          state: expect.objectContaining({ stage: "announced" }),
        }),
      },
    ])
    t.advance(60_001)
    expect(await t.poll()).toEqual(cancelled)
  })

  test("confirm wait holds a busy round and wakes to offer it after the owner turns idle", async () => {
    const t = await deliverySetup()
    expect(await t.poll()).toEqual(cancelled)
    const owner = t.session.ownerId
    await t.post("/agent/turn", { owner, state: "busy" })
    const round = t.sendRound(t.page.id, "Review when idle")
    expect(await t.poll()).toEqual(cancelled)
    t.advance(5_001)
    const wait = t.app.request(t.waitUrl + "&delivery=confirm")
    await until("the busy mod wait to arm", () => t.waiters.isArmed(owner))
    await t.post("/agent/turn", { owner, state: "idle" })
    expect(await (await wait).json()).toEqual({
      outcome: "deliver",
      deliveries: [deliveryFor(round)],
    })
    expect(t.announcements()).toEqual([])
    expect(t.roundEvents()).toEqual([])
  })

  test("confirm waits offer other pending rounds and still deliver page messages", async () => {
    const t = await deliverySetup()
    const first = t.sendRound(t.page.id, "Already offered")
    expect(await t.poll()).toEqual({ outcome: "deliver", deliveries: [deliveryFor(first)] })
    const next = t.sendRound(t.page.id, "Still pending")
    const key = IdempotencyKey.parse("confirm-message-key")
    const message = t.inbox.conversation.post(t.page.id, t.session.ownerId, {
      generation: t.page.pairing?.generation ?? PairingGeneration.parse(0),
      idempotencyKey: key,
      text: "Check mobile spacing",
    })
    expect(await t.poll()).toEqual({
      outcome: "deliver",
      deliveries: [
        deliveryFor(next),
        {
          kind: "page-message",
          messageId: message.id,
          pageId: t.page.id,
          text: formatPageMessage(message),
        },
      ],
    })
    expect(t.events.filter((event) => event.type === "message")).toEqual([
      {
        type: "message",
        message: {
          ...message,
          author: {
            kind: "page",
            idempotencyKey: key,
            delivery: { status: "delivered", at: "2026-10-09T18:00:00.000Z" },
          },
        },
      },
    ])
    expect(t.announcements()).toEqual([])
    expect(t.roundEvents()).toEqual([])
  })

  test.each([1, 60_001])(
    "confirmation at %i ms records the offered label across a relabel",
    async (elapsed) => {
      const t = await deliverySetup()
      const round = t.sendRound(t.page.id, "Review across contexts")
      const offer = { outcome: "deliver", deliveries: [deliveryFor(round)] }
      expect(await t.poll()).toEqual(offer)
      t.advance(elapsed)
      t.owners.register({
        pid: t.session.pid,
        label: "new-context",
        source: "clear",
        agent: "claude",
        cwd: projectRoot,
      })
      if (elapsed === 1) expect(await t.poll()).toEqual(cancelled)
      expect((await t.confirm([round.id])).status).toBe(200)
      expect(t.announcements()).toEqual([{ round_id: round.id, label: "offer-context" }])
      expect(await t.poll()).toEqual({
        outcome: "deliver",
        deliveries: [deliveryFor(round, "new-context")],
      })
      expect((await t.confirm([round.id])).status).toBe(200)
      expect(t.announcements()).toEqual([
        { round_id: round.id, label: "new-context" },
        { round_id: round.id, label: "offer-context" },
      ])
    },
  )

  test("confirmation processes the batch once and ignores missing and other owners' rounds", async () => {
    const t = await deliverySetup()
    const round = t.sendRound(t.page.id, "Offered")
    expect(await t.poll()).toEqual({ outcome: "deliver", deliveries: [deliveryFor(round)] })
    const fallback = t.sendRound(t.page.id, "No offer yet")
    const other = await t.startSession(5133, "other-session")
    const otherPage = (await t.openServer(other, "http://localhost:4000")).page
    const foreign = t.sendRound(otherPage.id, "Review for the other owner")
    const otherEvents = t.socket(otherPage.id)
    await t.post("/show", { round: round.id, identities: t.session.identities, owner: null })
    t.events.length = 0

    const ids = [round.id, fallback.id, round.id, foreign.id, "R404"]
    for (const response of await Promise.all([t.confirm(ids), t.confirm(ids)])) {
      expect(response.status).toBe(200)
      expect(await response.json()).toEqual({ ok: true })
    }
    expect(t.announcements()).toEqual([
      { round_id: round.id, label: t.session.label },
      { round_id: fallback.id, label: t.session.label },
    ])
    expect(t.roundEvents().map((event) => [event.round.id, event.round.state.stage])).toEqual([
      [round.id, "claimed"],
      [fallback.id, "announced"],
    ])
    expect(otherEvents).toEqual([])
    expect(t.inbox.round(foreign.id)?.state.stage).toBe("queued")
  })

  test("legacy waits announce at hand-out even when a confirm lease exists", async () => {
    const t = await deliverySetup()
    const round = t.sendRound(t.page.id, "Review using either mode")
    expect(await t.poll()).toEqual({ outcome: "deliver", deliveries: [deliveryFor(round)] })
    expect(await t.poll("")).toEqual({
      outcome: "deliver",
      deliveries: [deliveryFor(round, null)],
    })
    expect(t.announcements()).toEqual([{ round_id: round.id, label: "offer-context" }])
    expect(t.roundEvents().map((event) => [event.round.id, event.round.state.stage])).toEqual([
      [round.id, "announced"],
    ])
    expect((await t.confirm([round.id])).status).toBe(200)
    expect(t.roundEvents()).toHaveLength(1)
    expect(await t.poll("")).toEqual(cancelled)
  })

  test("hook routes leave a leased round to the confirm wait, and take it again once the lease lapses", async () => {
    const t = await deliverySetup()
    const first = t.sendRound(t.page.id, "Ordinary")
    const second = t.sendRound(t.page.id, "Urgent")
    t.inbox.sendNow(t.page.id, second.id)
    expect(await t.poll()).toEqual({
      outcome: "deliver",
      deliveries: [deliveryFor(first), deliveryFor(second)],
    })
    const { pid } = t.session
    const tool = async () => (await (await t.post("/hook/tool", { pid })).json()).pointers
    const prompt = async () => (await (await t.post("/hook/prompt", { pid })).json()).pointers
    expect(await tool()).toEqual([])
    expect(await prompt()).toEqual([])
    expect(t.announcements()).toEqual([])
    expect(t.roundEvents()).toEqual([])

    expect((await t.confirm([first.id])).status).toBe(200)
    expect(await tool()).toEqual([])
    expect(t.announcements()).toEqual([{ round_id: first.id, label: "offer-context" }])

    t.advance(60_001)
    expect(await tool()).toEqual([{ roundId: second.id, pageId: t.page.id, noteCount: 1 }])
    expect(t.announcements()).toEqual([
      { round_id: first.id, label: "offer-context" },
      { round_id: second.id, label: "offer-context" },
    ])
  })

  test("unknown and gone owners get the same refusal from confirmation and wait", async () => {
    const t = await deliverySetup()
    const round = t.sendRound(t.page.id, "Keep this round")
    expect(await t.poll()).toEqual({ outcome: "deliver", deliveries: [deliveryFor(round)] })
    await t.post("/hook/end", { pid: t.session.pid, label: t.session.label, reason: "logout" })
    for (const [owner, status, message] of [
      ["unknown-owner", 404, "Unknown owner unknown-owner"],
      [t.session.ownerId, 409, `Owner ${t.session.ownerId} is gone`],
    ] as const) {
      const wait = await t.app.request(
        `/agent/wait?owner=${owner}&timeoutSeconds=1&delivery=confirm`,
      )
      const ack = await t.post("/agent/delivered", { owner, rounds: [round.id] })
      expect([wait.status, ack.status]).toEqual([status, status])
      expect([await wait.text(), await ack.text()]).toEqual([message, message])
    }
    expect(t.announcements()).toEqual([])
    expect(t.roundEvents().map((event) => event.round.state.stage)).toEqual(["orphaned"])
  })

  test.each(["", "legacy", "CONFIRM"])("wait rejects delivery=%j", async (value) => {
    const t = await deliverySetup()
    t.sendRound(t.page.id, "Still waiting")
    expect((await t.app.request(`${t.waitUrl}&delivery=${value}`)).status).toBe(400)
    expect(t.announcements()).toEqual([])
  })

  test.each([
    {},
    { rounds: ["R1"] },
    { owner: "", rounds: ["R1"] },
    { owner: "owner-test" },
    { owner: "owner-test", rounds: null },
    { owner: "owner-test", rounds: [] },
    { owner: "owner-test", rounds: "R1" },
    { owner: "owner-test", rounds: ["R1", "R0"] },
    { owner: "owner-test", rounds: ["R-1"] },
  ])("confirmation rejects malformed body %j", async (body) => {
    const t = setup()
    expect((await t.post("/agent/delivered", body)).status).toBe(400)
    expect(t.db.query("SELECT round_id FROM announcements").all()).toEqual([])
  })

  test("property: any interleaving of waits, confirmations and expiries announces only after confirmation and never loses a round", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.constantFrom("wait", "confirm", "expire"), { maxLength: 20 }),
        async (operations) => {
          const t = await deliverySetup()
          const round = t.sendRound(t.page.id, "Review under retry")
          const offer = { outcome: "deliver", deliveries: [deliveryFor(round)] }
          let confirmed = false
          for (const operation of operations) {
            if (operation === "wait") {
              const result = await t.poll()
              if (confirmed || result.outcome === "cancelled") expect(result).toEqual(cancelled)
              else expect(result).toEqual(offer)
            } else if (operation === "confirm") {
              const response = await t.confirm([round.id])
              expect(response.status).toBe(200)
              expect(await response.json()).toEqual({ ok: true })
              confirmed = true
            } else {
              t.advance(60_000)
            }
            expect(t.announcements()).toEqual(
              confirmed ? [{ round_id: round.id, label: "offer-context" }] : [],
            )
            expect(t.roundEvents()).toHaveLength(confirmed ? 1 : 0)
          }
          t.advance(60_001)
          expect(await t.poll()).toEqual(confirmed ? cancelled : offer)
        },
      ),
      { numRuns: 40 },
    )
  })
})

describe("done across owners", () => {
  async function twoOwners() {
    const t = setup()
    const a = await t.startSession(4821, "session-a")
    const b = await t.startSession(5133, "session-b")
    const pageA = (await t.openServer(a)).page
    const pageB = (await t.openServer(b, "http://localhost:4000")).page
    const firstRound = t.sendRound(pageB.id, "B's earlier round")
    const secondRound = t.sendNotes(pageA.id, ["A's first note", "A's second note"])
    const target = secondRound.notes[1]
    if (!target) throw new Error("The seeded round has no second note")
    const resolutions = () => t.inbox.round(secondRound.id)?.notes.map((note) => note.resolution)
    return { t, a, b, firstRound, secondRound, target, resolutions }
  }

  test("done on a note in another owner's later round is refused and changes nothing, while its owner succeeds", async () => {
    const { t, a, b, firstRound, secondRound, target, resolutions } = await twoOwners()
    const open = [{ status: "open" }, { status: "open" }]

    const refused = await t.post("/done", {
      note: target.id,
      reply: null,
      identities: b.identities,
      owner: null,
    })
    expect(refused.status).toBe(409)
    expect<unknown>(resolutions()).toEqual(open)
    const viaFlag = await t.post("/done", {
      note: target.id,
      reply: null,
      identities: [],
      owner: b.ownerId,
    })
    expect(viaFlag.status).toBe(409)
    expect<unknown>(resolutions()).toEqual(open)

    const accepted = await t.post("/done", {
      note: target.id,
      reply: null,
      identities: a.identities,
      owner: null,
    })
    expect(accepted.status).toBe(200)
    expect<unknown>(DoneResult.parse(await accepted.json()).roundId).toBe(secondRound.id)
    expect(resolutions()?.map((resolution) => resolution.status)).toEqual(["open", "done"])
    expect(t.inbox.round(firstRound.id)?.notes[0]?.resolution).toEqual({ status: "open" })
  })

  test("done with a reply by the wrong owner is refused exactly like one without, and stores no reply", async () => {
    const { t, b, target, resolutions } = await twoOwners()
    const attempt = (reply: string | null) =>
      t.post("/done", { note: target.id, reply, identities: b.identities, owner: null })

    const withoutReply = await attempt(null)
    const withReply = await attempt("B answering for A")
    expect(withReply.status).toBe(409)
    expect(withReply.status).toBe(withoutReply.status)
    expect(await withReply.text()).toBe(await withoutReply.text())
    expect<unknown>(resolutions()).toEqual([{ status: "open" }, { status: "open" }])
    expect(
      t.db
        .query("SELECT COUNT(*) AS count FROM notes WHERE resolution_json LIKE '%B answering%'")
        .get(),
    ).toEqual({ count: 0 })
  })
})
