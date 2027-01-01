import { zValidator } from "@hono/zod-validator"
import {
  AGENT_ROUTES,
  type AgentDelivery,
  AgentNoteResult,
  AgentState,
  AgentWaitResult,
  BackgroundWork,
  DoneResult,
  ElementAnchor,
  formatPageMessage,
  formatPointer,
  HookEndReason,
  HookPointers,
  HookSource,
  HttpUrl,
  Intent,
  LANDING_PATH,
  LandingFragment,
  type MachineId,
  Note,
  NoteId,
  Ok,
  OpenResult,
  OwnerId,
  Page,
  PageId,
  Pairing,
  PairingGeneration,
  PairResult,
  PartText,
  ProcessIdentity,
  Proof,
  type Round,
  RoundId,
  RoundPointer,
  RoundsResult,
  ScreenshotRef,
  ServiceStatus,
  ShowResult,
  SplitResult,
  TranscriptResult,
} from "@iter8/protocol"
import { Hono } from "hono"
import { z } from "zod"
import type { AgentNotes } from "../pages/agent-notes"
import type { PageRecord, Pages } from "../pages/pages"
import type { Screenshots } from "../pages/screenshots"
import type { Owners } from "../pairing/owners"
import { type Inbox, summarizeRound } from "../rounds/inbox"
import { checkRound } from "../rounds/round-check"
import type { LiveHub } from "./live"
import type { Waiters } from "./waiters"

export type ControlApiDeps = {
  pages: Pages
  owners: Owners
  inbox: Inbox
  agentNotes: AgentNotes
  screenshots: Screenshots
  live: LiveHub
  waiters: Waiters
  now?: () => number
  status: (owner: OwnerId | null) => ServiceStatus
  drain: () => void
  onPageOpened: (record: PageRecord) => void
  poolPorts: () => number[]
  machineId: MachineId
}

const Caller = z.object({
  identities: z.array(ProcessIdentity.pick({ pid: true, startedAt: true })),
  owner: OwnerId.nullable(),
})
type Caller = z.infer<typeof Caller>

const HookPid = AGENT_ROUTES.hookTool.request

const HookStop = HookPid.extend(BackgroundWork.partial().shape)

const HookStart = z.object({
  pid: ProcessIdentity.shape.pid,
  startedAt: HookPid.shape.startedAt,
  label: ProcessIdentity.shape.label,
  source: HookSource,
  agent: Pairing.shape.agent,
  cwd: Pairing.shape.cwd,
})

const HookEnd = z.object({
  pid: ProcessIdentity.shape.pid,
  startedAt: HookPid.shape.startedAt,
  label: ProcessIdentity.shape.label,
  reason: HookEndReason,
})

const HookWaitQuery = z.object({
  pid: z
    .string()
    .regex(/^[1-9][0-9]*$/)
    .transform(Number),
  startedAt: z.string().optional(),
  // setTimeout fires at once for a delay past a signed 32-bit millisecond count.
  timeoutSeconds: z
    .string()
    .regex(/^[0-9]{1,7}$/)
    .transform(Number)
    .pipe(z.number().max(2_147_483)),
})

const HookStartResult = PairResult.extend({ pointers: z.array(RoundPointer) })
const HookWaitResult = z.discriminatedUnion("outcome", [
  z.object({ outcome: z.literal("woken"), pointers: z.array(RoundPointer).min(1) }),
  z.object({ outcome: z.enum(["replaced", "timeout", "cancelled"]) }),
])
const A = AGENT_ROUTES

// Match the plugin's filter_pointers cap so the service never announces a pointer the hook drops.
const HOOK_POINTER_CAP = 5
const OFFER_LEASE_MS = 60_000
type RoundOffer = { label: string; expiresAt: number }

const [ServerTarget, FolderTarget] = Page.shape.target.options
const OpenBody = Caller.extend({
  target: z.discriminatedUnion("kind", [
    ServerTarget.pick({ kind: true, upstream: true }),
    FolderTarget.extend({
      file: z
        .string()
        .regex(/^[^/]+$/)
        .nullable(),
    }),
  ]),
  upstreams: z.array(HttpUrl),
  cwd: Pairing.shape.cwd,
})

const AttachBody = Caller.extend({ page: PageId })
const RoundsBody = Caller.extend({ check: RoundId.optional() })
const ShowBody = Caller.extend({ round: RoundId })
const SplitBody = Caller.extend({ note: NoteId, requests: z.array(PartText).min(2) })
const DoneBody = Caller.extend({
  note: NoteId,
  reply: z.string().min(1).nullable(),
  part: DoneResult.shape.part,
  proof: Proof.optional(),
})
const NoteBody = Caller.extend({
  page: PageId,
  intent: Intent,
  body: Note.shape.body,
  at: ElementAnchor.shape.selector,
  role: ElementAnchor.shape.role,
  name: ElementAnchor.shape.name,
  text: ElementAnchor.shape.text,
})

const noOwner = "No paired owner resolved; run this from the agent session or pass --owner"

export function createControlApi(deps: ControlApiDeps) {
  const listenerOf = (ownerId: OwnerId) => (deps.waiters.isArmed(ownerId) ? "armed" : "none")
  const now = deps.now ?? Date.now
  const offers = new Map<OwnerId, Map<RoundId, RoundOffer>>()

  // An explicit --owner naming no known owner refuses rather than acting as an ownerless person.
  function resolveCaller(caller: Caller): { owner: OwnerId | null } | null {
    const owner = deps.owners.resolve(caller.identities, caller.owner)
    return caller.owner !== null && owner === null ? null : { owner }
  }

  function labelOf(ownerId: OwnerId): string {
    return deps.owners.pairing(ownerId, PairingGeneration.parse(0), "none").process.label
  }

  function pagePairing(record: PageRecord): Pairing | null {
    const link = record.page.pairing
    return link && deps.owners.pairing(link.owner, link.generation, listenerOf(link.owner))
  }

  function requirePage(pageId: PageId): PageRecord {
    const record = deps.pages.get(pageId)
    if (!record) throw new Error(`Unknown page ${pageId}`)
    return record
  }

  function pushRound(round: Round): void {
    deps.live.push(round.pageId, { type: "round", round })
  }

  function pushChat(ownerId: OwnerId): void {
    for (const pageId of deps.owners.pagesOf(ownerId)) {
      const record = deps.pages.get(pageId)
      if (!record) continue
      const pairing = pagePairing(record)
      const reachable =
        pairing !== null && pairing.state.status !== "gone" && deps.waiters.modAttached(ownerId)
      deps.live.push(pageId, {
        type: "chat",
        chat: deps.inbox.conversation.chatSetting(record.page, reachable),
      })
    }
  }

  function pushPairing(ownerId: OwnerId): void {
    for (const pageId of deps.owners.pagesOf(ownerId)) {
      const record = deps.pages.get(pageId)
      if (record) deps.live.push(pageId, { type: "pairing", pairing: pagePairing(record) })
    }
    pushChat(ownerId)
  }

  function announceRounds(ownerId: OwnerId, label: string, roundIds: RoundId[]): void {
    deps.inbox.announce(ownerId, label, roundIds)
    const ownerOffers = offers.get(ownerId)
    for (const roundId of roundIds) {
      if (ownerOffers?.get(roundId)?.label === label) ownerOffers.delete(roundId)
      const round = deps.inbox.round(roundId)
      if (round) pushRound(round)
    }
    if (ownerOffers?.size === 0) offers.delete(ownerId)
  }

  function deliver(
    ownerId: OwnerId,
    label: string,
    {
      limit,
      only,
      skipLeased = false,
    }: { limit?: number; only?: "send-now"; skipLeased?: boolean } = {},
  ): RoundPointer[] {
    const leasedUntil = offers.get(ownerId)
    const pointers = deps.inbox
      .pending(ownerId, label, only)
      .filter(
        (pointer) => !skipLeased || (leasedUntil?.get(pointer.roundId)?.expiresAt ?? 0) <= now(),
      )
      .slice(0, limit)
    announceRounds(
      ownerId,
      label,
      pointers.map((pointer) => pointer.roundId),
    )
    return pointers
  }

  function offerRounds(ownerId: OwnerId, label: string): RoundPointer[] {
    const ownerOffers = offers.get(ownerId) ?? new Map<RoundId, RoundOffer>()
    const offeredAt = now()
    const pointers = deps.inbox.pending(ownerId, label).filter((pointer) => {
      const prior = ownerOffers.get(pointer.roundId)
      return prior === undefined || prior.expiresAt <= offeredAt
    })
    if (pointers.length) {
      for (const { roundId } of pointers) {
        ownerOffers.set(roundId, { label, expiresAt: offeredAt + OFFER_LEASE_MS })
      }
      offers.set(ownerId, ownerOffers)
    }
    return pointers
  }

  function pair(pageId: PageId, ownerId: OwnerId): PageRecord {
    deps.owners.pairPage(pageId, ownerId)
    deps.inbox.conversation.setFocus(ownerId, pageId, null)
    const requeued = deps.inbox.requeuePage(pageId, ownerId)
    const record = requirePage(pageId)
    deps.live.push(pageId, { type: "pairing", pairing: pagePairing(record) })
    pushChat(ownerId)
    for (const round of requeued) pushRound(round)
    if (requeued.length) deps.waiters.wake(ownerId)
    return record
  }

  function roundOfNote(noteId: NoteId): Round | null {
    for (const summary of deps.inbox.summaries({})) {
      const round = deps.inbox.round(summary.id)
      if (round?.notes.some((note) => note.id === noteId)) return round
    }
    return null
  }

  return new Hono()
    .post("/hook/start", zValidator("json", HookStart), (c) => {
      const start = c.req.valid("json")
      let moved: Round[] = []
      const registered = deps.owners.register(start, (from, to) => {
        moved = deps.inbox.takeOver(from, to)
      })
      if (!registered) return c.text(`Pid ${start.pid} now belongs to another process`, 404)
      const ownerId = registered.owner
      for (const round of moved) pushRound(round)
      const pointers = deliver(ownerId, registered.process.label, {
        limit: HOOK_POINTER_CAP,
        skipLeased: true,
      })
      pushPairing(ownerId)
      const pairing = deps.owners.pairing(ownerId, registered.generation, listenerOf(ownerId))
      return c.json(HookStartResult.parse({ pairing, pointers }), 200)
    })
    .post("/hook/prompt", zValidator("json", HookPid), (c) => {
      const { pid, startedAt } = c.req.valid("json")
      const ownerId = deps.owners.byPid(pid, startedAt)
      if (!ownerId) return c.text(`No owner registered for pid ${pid}`, 404)
      deps.owners.setBusy(ownerId, true)
      const pointers = deliver(ownerId, labelOf(ownerId), {
        limit: HOOK_POINTER_CAP,
        skipLeased: true,
      })
      pushPairing(ownerId)
      return c.json(HookPointers.parse({ pointers }), 200)
    })
    .post("/hook/stop", zValidator("json", HookStop), (c) => {
      const { pid, startedAt, agents = 0, tasks = 0 } = c.req.valid("json")
      const ownerId = deps.owners.byPid(pid, startedAt)
      if (!ownerId) return c.text(`No owner registered for pid ${pid}`, 404)
      deps.owners.setStopped(ownerId, { agents, tasks })
      deps.waiters.wake(ownerId)
      pushPairing(ownerId)
      return c.json(Ok.parse({ ok: true }), 200)
    })
    .get("/hook/wait", zValidator("query", HookWaitQuery), async (c) => {
      const { pid, startedAt, timeoutSeconds } = c.req.valid("query")
      const ownerId = deps.owners.byPid(pid, startedAt)
      if (!ownerId) return c.text(`No owner registered for pid ${pid}`, 404)
      if (deps.waiters.modAttached(ownerId)) {
        return c.json(HookWaitResult.parse({ outcome: "replaced" }), 200)
      }
      const ready =
        deps.owners.state(ownerId).status === "busy"
          ? []
          : deliver(ownerId, labelOf(ownerId), { limit: HOOK_POINTER_CAP, skipLeased: true })
      if (ready.length) {
        return c.json(HookWaitResult.parse({ outcome: "woken", pointers: ready }), 200)
      }
      const deadline = Date.now() + timeoutSeconds * 1000
      // A wake whose rounds another hook already announced under this label leaves nothing to
      // deliver; the wait re-arms rather than waking the session with no pointer.
      for (;;) {
        const armed = deps.waiters.arm(ownerId, Math.max(0, deadline - Date.now()))
        pushPairing(ownerId)
        const outcome = await armed
        pushPairing(ownerId)
        if (outcome !== "woken") return c.json(HookWaitResult.parse({ outcome }), 200)
        const pointers =
          deps.owners.state(ownerId).status === "busy"
            ? []
            : deliver(ownerId, labelOf(ownerId), { limit: HOOK_POINTER_CAP, skipLeased: true })
        if (pointers.length) return c.json(HookWaitResult.parse({ outcome, pointers }), 200)
      }
    })
    .post("/hook/end", zValidator("json", HookEnd), (c) => {
      const { pid, startedAt, label, reason } = c.req.valid("json")
      const pairing = deps.owners.end(pid, label, reason, startedAt)
      if (!pairing) return c.text(`No owner registered for pid ${pid}`, 404)
      if (pairing.state.status === "gone") {
        for (const round of deps.inbox.orphanFor(pairing.owner)) pushRound(round)
        for (const message of deps.inbox.conversation.failQueued(pairing.owner)) {
          deps.live.push(message.pageId, { type: "message", message })
        }
      }
      pushPairing(pairing.owner)
      return c.json(Ok.parse({ ok: true }), 200)
    })
    .post(A.hookTool.path, zValidator("json", A.hookTool.request), (c) => {
      const { pid, startedAt } = c.req.valid("json")
      const owner = deps.owners.byPid(pid, startedAt)
      if (!owner) return c.text(`No owner registered for pid ${pid}`, 404)
      const pointers = deliver(owner, labelOf(owner), { only: "send-now", skipLeased: true })
      return c.json(HookPointers.parse({ pointers }), 200)
    })
    .get(A.wait.path, zValidator("query", A.wait.request), async (c) => {
      const { owner, timeoutSeconds, delivery } = c.req.valid("query")
      if (!deps.owners.resolve([], owner)) return c.text(`Unknown owner ${owner}`, 404)
      if (deps.owners.state(owner).status === "gone") return c.text(`Owner ${owner} is gone`, 409)

      const deadline = Date.now() + Number(timeoutSeconds) * 1000
      for (;;) {
        const deliveries: AgentDelivery[] = []
        if (deps.owners.state(owner).status !== "busy") {
          const label = labelOf(owner)
          const confirm = delivery === "confirm"
          const pointers = confirm ? offerRounds(owner, label) : deliver(owner, label)
          for (const pointer of pointers) {
            deliveries.push({
              kind: "round",
              pointer,
              text: formatPointer(pointer),
              ...(confirm && { label }),
            })
          }
        }
        for (const message of deps.inbox.conversation.takeQueued(owner)) {
          deps.live.push(message.pageId, { type: "message", message })
          deliveries.push({
            kind: "page-message",
            messageId: message.id,
            pageId: message.pageId,
            text: formatPageMessage(message),
          })
        }
        if (deliveries.length) {
          return c.json(AgentWaitResult.parse({ outcome: "deliver", deliveries }), 200)
        }
        const armed = deps.waiters.armMod(
          owner,
          Math.max(0, deadline - Date.now()),
          c.req.raw.signal,
        )
        pushPairing(owner)
        const outcome = await armed
        pushPairing(owner)
        if (outcome !== "woken") return c.json(AgentWaitResult.parse({ outcome }), 200)
      }
    })
    .post(A.delivered.path, zValidator("json", A.delivered.request), (c) => {
      const { owner, rounds } = c.req.valid("json")
      if (!deps.owners.resolve([], owner)) return c.text(`Unknown owner ${owner}`, 404)
      if (deps.owners.state(owner).status === "gone") return c.text(`Owner ${owner} is gone`, 409)

      const currentLabel = labelOf(owner)
      const ownerOffers = offers.get(owner)
      const pendingByLabel = new Map<string, Set<RoundId>>()
      for (const roundId of new Set(rounds)) {
        // A late confirmation still belongs to the offered context until a new offer replaces it.
        const offer = ownerOffers?.get(roundId)
        const label = offer?.label ?? currentLabel
        let pending = pendingByLabel.get(label)
        if (!pending) {
          pending = new Set(deps.inbox.pending(owner, label).map((pointer) => pointer.roundId))
          pendingByLabel.set(label, pending)
        }
        if (pending.has(roundId)) {
          announceRounds(owner, label, [roundId])
        } else if (offer) {
          // The submitted turn can claim the round before the mod acknowledges its offer.
          const round = deps.inbox.round(roundId)
          if (round?.owner === owner && round.state.stage === "claimed") {
            announceRounds(owner, label, [roundId])
          } else {
            ownerOffers?.delete(roundId)
          }
        }
      }
      if (ownerOffers?.size === 0) offers.delete(owner)
      return c.json(Ok.parse({ ok: true }), 200)
    })
    .get(A.state.path, zValidator("query", A.state.request), (c) => {
      const { owner } = c.req.valid("query")
      if (!deps.owners.resolve([], owner)) return c.text(`Unknown owner ${owner}`, 404)
      const session =
        deps.owners.liveSessions().find((session) => session.owner === owner) ??
        deps.owners.pairing(owner, PairingGeneration.parse(0), listenerOf(owner))
      const pages = deps.owners.pagesOf(owner).map((pageId) => {
        const record = requirePage(pageId)
        const { page } = record
        const pairing = pagePairing(record)
        const reachable =
          pairing !== null && pairing.state.status !== "gone" && deps.waiters.modAttached(owner)
        return {
          pageId,
          origin: page.origin,
          chat: deps.inbox.conversation.chatSetting(page, reachable),
        }
      })
      const rounds = deps.inbox.summaries({ ownerId: owner }).flatMap((summary) => {
        const round = deps.inbox.round(summary.id)
        if (!round) return []
        return round.state.stage === "queued" ||
          round.state.stage === "announced" ||
          round.state.stage === "orphaned" ||
          (round.state.stage === "claimed" &&
            round.notes.some((note) => note.resolution.status === "open"))
          ? [round]
          : []
      })
      return c.json(
        AgentState.parse({ session, focus: deps.inbox.conversation.focus(owner), pages, rounds }),
        200,
      )
    })
    .post(A.transcript.path, zValidator("json", A.transcript.request), (c) => {
      const { owner, rows } = c.req.valid("json")
      if (!deps.owners.resolve([], owner)) return c.text(`Unknown owner ${owner}`, 404)
      if (deps.owners.state(owner).status === "gone") return c.text(`Owner ${owner} is gone`, 409)
      const { pageId, stored } = deps.inbox.conversation.appendTranscript(owner, rows)
      for (const message of stored) deps.live.push(message.pageId, { type: "message", message })
      return c.json(
        TranscriptResult.parse({ pageId, stored: stored.map((message) => message.id) }),
        200,
      )
    })
    .post(A.turn.path, zValidator("json", A.turn.request), (c) => {
      const { owner, state } = c.req.valid("json")
      if (!deps.owners.resolve([], owner)) return c.text(`Unknown owner ${owner}`, 404)
      if (deps.owners.state(owner).status === "gone") return c.text(`Owner ${owner} is gone`, 409)
      deps.owners.setBusy(owner, state === "busy")
      if (state === "idle") deps.waiters.wake(owner)
      pushPairing(owner)
      return c.json(Ok.parse({ ok: true }), 200)
    })
    .post("/open", zValidator("json", OpenBody), (c) => {
      const body = c.req.valid("json")
      const caller = resolveCaller(body)
      if (!caller) return c.text(`Unknown owner ${body.owner}`, 409)
      if (caller.owner && deps.owners.state(caller.owner).status === "gone") {
        return c.text(`Owner ${caller.owner} is gone`, 409)
      }
      if (body.target.kind === "folder" && body.upstreams.length) {
        return c.text("--upstream applies only to a dev server target", 400)
      }
      const poolPorts = deps.poolPorts()
      const input = {
        target:
          body.target.kind === "server" ? { ...body.target, extras: body.upstreams } : body.target,
        projectRoot: body.cwd,
        poolPorts,
      }
      let record: PageRecord
      try {
        if (caller.owner) {
          const page = deps.pages.getByTarget(input)?.page
          if (
            page?.pairing &&
            page.pairing.owner !== caller.owner &&
            deps.owners.state(page.pairing.owner).status !== "gone"
          ) {
            return c.text(
              `Page ${page.id} is paired with another session. Run iter8 attach ${page.id} to move it.`,
              409,
            )
          }
        }
        record = deps.pages.open(input)
      } catch (error) {
        if (error instanceof Error) {
          const code = "code" in error ? error.code : null
          if (code === "ENOENT" || code === "ENOTDIR") return c.text(error.message, 404)
          if (error.message.startsWith("Not enough ports")) return c.text(error.message, 409)
        }
        throw error
      }
      if (caller.owner && record.page.pairing?.owner !== caller.owner) {
        record = pair(record.page.id, caller.owner)
      }
      deps.onPageOpened(record)
      const { page, token } = record
      const fragment = new URLSearchParams(
        LandingFragment.parse({ m: deps.machineId, p: page.id, t: token }),
      )
      let path: string
      if (body.target.kind === "server") {
        const { pathname, search, hash } = new URL(body.target.upstream)
        path = `${pathname}${search}${hash}`
      } else {
        path = body.target.file === null ? "/" : `/${encodeURIComponent(body.target.file)}`
      }
      return c.json(
        OpenResult.parse({
          page,
          url: `${page.origin}${path}`,
          landingUrl: `${page.origin}${LANDING_PATH}#${fragment}`,
          poolPorts,
        }),
        200,
      )
    })
    .post("/attach", zValidator("json", AttachBody), (c) => {
      const body = c.req.valid("json")
      const owner = resolveCaller(body)?.owner
      if (!owner) return c.text(noOwner, 409)
      if (!deps.pages.get(body.page)) return c.text(`Unknown page ${body.page}`, 404)
      if (deps.owners.state(owner).status === "gone") return c.text(`Owner ${owner} is gone`, 409)
      return c.json(PairResult.parse({ pairing: pagePairing(pair(body.page, owner)) }), 200)
    })
    .post("/rounds", zValidator("json", RoundsBody), (c) => {
      const body = c.req.valid("json")
      const caller = resolveCaller(body)
      if (!caller) return c.text(`Unknown owner ${body.owner}`, 409)
      if (body.check !== undefined) {
        const round = deps.inbox.round(body.check)
        if (!round) return c.text(`Unknown round ${body.check}`, 404)
        if (caller.owner && round.owner !== caller.owner) {
          return c.text(`Round ${round.id} belongs to another owner`, 409)
        }
        return c.json(
          RoundsResult.parse({ rounds: [summarizeRound(round)], check: checkRound(round) }),
          200,
        )
      }
      const filter = caller.owner ? { ownerId: caller.owner } : {}
      return c.json(RoundsResult.parse({ rounds: deps.inbox.summaries(filter) }), 200)
    })
    .post("/show", zValidator("json", ShowBody), (c) => {
      const body = c.req.valid("json")
      const caller = resolveCaller(body)
      if (!caller) return c.text(`Unknown owner ${body.owner}`, 409)
      const round = deps.inbox.round(body.round)
      if (!round) return c.text(`Unknown round ${body.round}`, 404)
      if (caller.owner && round.owner !== caller.owner) {
        return c.text(`Round ${round.id} belongs to another owner`, 409)
      }
      const claimed = deps.inbox.claim(round.id) ?? round
      if (claimed.owner) {
        deps.inbox.conversation.setFocus(claimed.owner, claimed.pageId, claimed.id)
      }
      pushRound(claimed)
      return c.json(
        ShowResult.parse({
          round: {
            id: claimed.id,
            pageId: claimed.pageId,
            stage: claimed.state.stage,
            url: `${requirePage(claimed.pageId).page.origin}/`,
          },
          notes: claimed.notes.map(({ capture = null, ...authored }) => ({
            authored,
            untrustedCapture: capture,
          })),
        }),
        200,
      )
    })
    .get("/screenshots/:ref", zValidator("param", z.object({ ref: ScreenshotRef })), (c) => {
      const { ref } = c.req.valid("param")
      const png = deps.screenshots.read(null, ref)
      if (!png) return c.text(`Unknown screenshot ${ref}`, 404)
      return c.body(new Uint8Array(png), 200, { "content-type": "image/png" })
    })
    .post("/split", zValidator("json", SplitBody), (c) => {
      const body = c.req.valid("json")
      const caller = resolveCaller(body)
      if (!caller) return c.text(`Unknown owner ${body.owner}`, 409)
      const round = roundOfNote(body.note)
      if (!round) return c.text(`Unknown note ${body.note}`, 404)
      if (caller.owner && round.owner !== caller.owner) {
        return c.text(`Note ${body.note} belongs to another owner's round`, 409)
      }
      try {
        const split = deps.inbox.splitNote(body.note, body.requests)
        if (!split) return c.text(`Unknown note ${body.note}`, 404)
        pushRound(split.round)
        return c.json(
          SplitResult.parse({ roundId: split.round.id, noteId: body.note, parts: split.parts }),
          200,
        )
      } catch (error) {
        if (error instanceof Error && error.cause === "refused") return c.text(error.message, 409)
        throw error
      }
    })
    .post("/done", zValidator("json", DoneBody), (c) => {
      const body = c.req.valid("json")
      const caller = resolveCaller(body)
      if (!caller) return c.text(`Unknown owner ${body.owner}`, 409)
      const round = roundOfNote(body.note)
      if (!round) return c.text(`Unknown note ${body.note}`, 404)
      if (caller.owner && round.owner !== caller.owner) {
        return c.text(`Note ${body.note} belongs to another owner's round`, 409)
      }
      try {
        const { part, proof } = body
        const resolved = deps.inbox.resolveNote(body.note, body.reply, { part, proof })
        if (!resolved) return c.text(`Unknown note ${body.note}`, 404)
        pushRound(resolved.round)
        return c.json(
          DoneResult.parse({
            roundId: resolved.round.id,
            noteId: body.note,
            part,
            resolution: resolved.resolution,
          }),
          200,
        )
      } catch (error) {
        if (error instanceof Error && error.cause === "refused") return c.text(error.message, 409)
        throw error
      }
    })
    .post("/note", zValidator("json", NoteBody), (c) => {
      const body = c.req.valid("json")
      const owner = resolveCaller(body)?.owner
      if (!owner) return c.text(noOwner, 409)
      const record = deps.pages.get(body.page)
      if (!record) return c.text(`Unknown page ${body.page}`, 404)
      const pairing = pagePairing(record)
      if (pairing?.owner !== owner) return c.text(`Page ${body.page} is not paired with you`, 409)
      if (pairing.state.status === "gone") return c.text(`Owner ${owner} is gone`, 409)
      const note = deps.agentNotes.add(record.page.id, {
        author: {
          kind: "agent",
          owner: pairing.owner,
          name: pairing.process.label,
          agent: pairing.agent,
        },
        intent: body.intent,
        body: body.body,
        at: body.at,
        ...(body.role === undefined ? {} : { role: body.role }),
        ...(body.name === undefined ? {} : { name: body.name }),
        ...(body.text === undefined ? {} : { text: body.text }),
      })
      deps.live.push(record.page.id, { type: "agent-note", note })
      return c.json(AgentNoteResult.parse({ note, anchorStatus: note.anchorStatus }), 200)
    })
    .post("/status", zValidator("json", Caller), (c) => {
      const body = c.req.valid("json")
      const caller = resolveCaller(body)
      if (!caller) return c.text(`Unknown owner ${body.owner}`, 409)
      return c.json(ServiceStatus.parse(deps.status(caller.owner)), 200)
    })
    .post("/drain", (c) => {
      setTimeout(deps.drain, 0)
      return c.body(null, 202)
    })
}

export type ControlApp = ReturnType<typeof createControlApi>
