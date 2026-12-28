import { describe, expect, test } from "bun:test"
import {
  AttachResult,
  Capture,
  type ConversationMessage,
  HelloResult,
  IdempotencyKey,
  type LiveSession,
  MESSAGE_MAX_CHARS,
  MessageId,
  Note,
  NoteId,
  type NoteTarget,
  OwnerId,
  PageId,
  Pairing,
  PairingGeneration,
  PostMessageRequest,
  type PostMessageResult,
  ROUND_TRANSITIONS,
  Round,
  RoundId,
  type RoundStage,
  type SendNowResult,
  SendResult,
  ServerMessage,
} from "@iter8/protocol"
import fc from "fast-check"
import attachJson from "../../../packages/protocol/fixtures/AttachResult.json"
import attachRefusedJson from "../../../packages/protocol/fixtures/AttachResult.refused.json"
import captureJson from "../../../packages/protocol/fixtures/Capture.json"
import helloJson from "../../../packages/protocol/fixtures/HelloResult.json"
import noteJson from "../../../packages/protocol/fixtures/Note.json"
import pairingGoneJson from "../../../packages/protocol/fixtures/Pairing.gone.json"
import pairingJson from "../../../packages/protocol/fixtures/Pairing.json"
import roundJson from "../../../packages/protocol/fixtures/Round.json"
import roundOrphanedJson from "../../../packages/protocol/fixtures/Round.orphaned.json"
import roundQueuedJson from "../../../packages/protocol/fixtures/Round.queued.json"
import sendJson from "../../../packages/protocol/fixtures/SendResult.json"
import sendRefusedJson from "../../../packages/protocol/fixtures/SendResult.refused.json"
import agentNoteMessageJson from "../../../packages/protocol/fixtures/ServerMessage.agent-note.json"
import agentNoteRemovedJson from "../../../packages/protocol/fixtures/ServerMessage.agent-note-removed.json"
import draftMessageJson from "../../../packages/protocol/fixtures/ServerMessage.draft.json"
import draftRemovedJson from "../../../packages/protocol/fixtures/ServerMessage.draft-removed.json"
import drainingJson from "../../../packages/protocol/fixtures/ServerMessage.draining.json"
import reloadJson from "../../../packages/protocol/fixtures/ServerMessage.reload.json"
import roundMessageJson from "../../../packages/protocol/fixtures/ServerMessage.round.json"
import upstreamJson from "../../../packages/protocol/fixtures/ServerMessage.upstream-failure.json"
import {
  applyReply,
  applyRound,
  attachableSessions,
  backgroundWords,
  buildSendRequest,
  canSendNow,
  createOverlayModel,
  displayNoteState,
  dockState,
  isBeingWorked,
  roundOutcome,
  sendBlockedReason,
  sessionName,
  toDraftBody,
} from "./model"

const parsedHello = HelloResult.parse(helloJson)
if (parsedHello.outcome !== "accepted") throw new Error("HelloResult.json must be accepted")
const hello = parsedHello
const pairing = Pairing.parse(pairingJson)
const gonePairing = Pairing.parse(pairingGoneJson)
const note = Note.parse(noteJson)
const capture = Capture.parse(captureJson)
const round = Round.parse(roundJson)
const orphanedRound = Round.parse(roundOrphanedJson)
const queuedRound = Round.parse(roundQueuedJson)
const elementTarget = note.target
const regionTarget: NoteTarget = {
  kind: "region",
  box: { x: 10, y: 20, width: 300, height: 200 },
  viewport: { width: 1440, height: 900, devicePixelRatio: 2 },
}
const T0 = Date.parse("2026-10-09T18:40:00.000Z")

function model(at: { now: number } = { now: T0 }) {
  return createOverlayModel({ hello, now: () => at.now })
}

function draft(n: number, overrides: Partial<Note> = {}): Note {
  return { ...note, id: NoteId.parse(`N${n}`), ...overrides }
}

function withNotes(base: Round, notes: Note[]): Round {
  return { ...base, notes }
}

const open = { status: "open" } as const
const done = { status: "done", at: "2026-10-09T18:50:00.000Z" } as const
const answered = {
  status: "answered",
  reply: "It is on purpose.",
  at: "2026-10-09T18:50:00.000Z",
} as const

const announcedState = {
  stage: "announced",
  queuedAt: "2026-10-09T18:34:00.000Z",
  idempotencyKey: IdempotencyKey.parse("send-7c1e9b2a40d3"),
  announcedAt: "2026-10-09T18:35:00.000Z",
  generation: pairing.generation,
} as const satisfies Round["state"]

describe("displayNoteState", () => {
  test("each round stage maps to its displayed state while the note is open", () => {
    const openNote = draft(1, { resolution: open })
    expect(displayNoteState(queuedRound, openNote)).toBe("queued")
    expect(displayNoteState({ ...round, state: announcedState }, openNote)).toBe("delivered")
    expect(displayNoteState(round, openNote)).toBe("working")
    expect(displayNoteState(orphanedRound, openNote)).toBe("queued")
  })

  test("a note's resolution beats the round stage", () => {
    expect(displayNoteState(orphanedRound, draft(1, { resolution: answered }))).toBe("answered")
    expect(displayNoteState(queuedRound, draft(1, { resolution: done }))).toBe("done")
    expect(displayNoteState(round, draft(1, { resolution: answered }))).toBe("answered")
  })
})

describe("isBeingWorked", () => {
  const busy = { ...pairing, state: { status: "busy" } } as const satisfies Pairing
  const states: Record<RoundStage, Round["state"]> = {
    draft: { stage: "draft" },
    queued: queuedRound.state,
    announced: announcedState,
    claimed: round.state,
    orphaned: orphanedRound.state,
  }
  const roundAt = (stage: RoundStage, owner: Round["owner"] = round.owner): Round => ({
    ...round,
    owner,
    state: states[stage],
  })
  const openNote = draft(1, { resolution: open })
  const otherOwner = OwnerId.parse("own_9zz9zz9z")

  const table: [string, Round, Note, Pairing | null, boolean][] = [
    ["claimed, open, same owner, busy", roundAt("claimed"), openNote, busy, true],
    ["announced, open, same owner, busy", roundAt("announced"), openNote, busy, true],
    ["announced, open, same owner, idle", roundAt("announced"), openNote, pairing, false],
    ["claimed, open, same owner, idle", roundAt("claimed"), openNote, pairing, false],
    [
      "claimed, open, same owner, unknown",
      roundAt("claimed"),
      openNote,
      { ...pairing, state: { status: "unknown" } },
      false,
    ],
    ["claimed, open, same owner, gone", roundAt("claimed"), openNote, gonePairing, false],
    ["claimed, open, no pairing", roundAt("claimed"), openNote, null, false],
    ["claimed, done, busy", roundAt("claimed"), draft(1, { resolution: done }), busy, false],
    [
      "claimed, answered, busy",
      roundAt("claimed"),
      draft(1, { resolution: answered }),
      busy,
      false,
    ],
    ["claimed, open, owner differs", roundAt("claimed", otherOwner), openNote, busy, false],
    ["claimed, open, round has no owner", roundAt("claimed", null), openNote, busy, false],
    ["draft, open, busy", roundAt("draft"), openNote, busy, false],
    ["queued, open, busy", roundAt("queued"), openNote, busy, false],
    ["orphaned, open, busy", roundAt("orphaned"), openNote, busy, false],
  ]
  for (const [name, subject, subjectNote, subjectPairing, expected] of table)
    test(name, () => {
      expect(isBeingWorked(subject, subjectNote, subjectPairing)).toBe(expected)
    })

  const stages = fc.constantFrom<RoundStage>("draft", "queued", "announced", "claimed", "orphaned")
  const resolutions = fc.constantFrom(open, done, answered)
  const pairingArb = fc.option(
    fc.record({
      owner: fc.constantFrom(round.owner ?? otherOwner, otherOwner),
      state: fc.constantFrom<Pairing["state"]>(
        { status: "live" },
        { status: "busy" },
        { status: "unknown" },
        { status: "gone", reason: "exited" },
      ),
    }),
  )
  type Case = {
    stage: RoundStage
    resolution: Note["resolution"]
    roundOwner: Round["owner"]
    pairing: { owner: Pairing["owner"]; state: Pairing["state"] } | null
  }
  const scenario = fc.record<Case>({
    stage: stages,
    resolution: resolutions,
    roundOwner: fc.constantFrom<Round["owner"]>(round.owner, otherOwner, null),
    pairing: pairingArb,
  })
  const evaluate = (c: Case) =>
    isBeingWorked(
      roundAt(c.stage, c.roundOwner),
      draft(1, { resolution: c.resolution }),
      c.pairing ? { ...pairing, ...c.pairing } : null,
    )

  test("property: a resolved note is never being worked on", () => {
    fc.assert(
      fc.property(
        scenario.filter((c) => c.resolution.status !== "open"),
        (c) => !evaluate(c),
      ),
    )
  })

  test("property: a round in draft, queued or orphaned never is", () => {
    fc.assert(
      fc.property(
        scenario.filter(
          (c) => c.stage === "draft" || c.stage === "queued" || c.stage === "orphaned",
        ),
        (c) => !evaluate(c),
      ),
    )
  })

  test("property: an owner mismatch never is", () => {
    fc.assert(
      fc.property(
        scenario.filter((c) => c.pairing === null || c.pairing.owner !== c.roundOwner),
        (c) => !evaluate(c),
      ),
    )
  })
})

describe("dockState", () => {
  test("a null pairing is unattached", () => {
    expect(dockState(null, null, T0)).toBe("unattached")
    expect(dockState(null, T0 + 1000, T0)).toBe("unattached")
  })

  test("a live pairing stays live whether or not a relabel is pending", () => {
    expect(dockState({ ...pairing, relabelPending: true }, null, T0)).toBe("live")
    expect(dockState({ ...pairing, relabelPending: false }, null, T0)).toBe("live")
  })

  test("busy, unknown and gone map to busy, checking and gone", () => {
    expect(dockState({ ...pairing, state: { status: "busy" } }, null, T0)).toBe("busy")
    expect(dockState({ ...pairing, state: { status: "unknown" } }, null, T0)).toBe("checking")
    expect(dockState(gonePairing, null, T0)).toBe("gone")
  })

  test("background work maps to background, and delivered still shows over it", () => {
    const working = { ...pairing, state: { status: "background", agents: 1, tasks: 0 } } as const
    expect(dockState(working, null, T0)).toBe("background")
    expect(dockState(working, T0 + 2500, T0)).toBe("delivered")
  })

  test("delivered holds only inside its window, and never over a gone session", () => {
    expect(dockState(pairing, T0 + 2500, T0)).toBe("delivered")
    expect(dockState(pairing, T0 + 2500, T0 + 2500)).toBe("live")
    expect(dockState(gonePairing, T0 + 2500, T0)).toBe("gone")
  })
})

describe("backgroundWords", () => {
  test.each([
    [1, 0, "1 agent running"],
    [2, 0, "2 agents running"],
    [0, 1, "1 background task running"],
    [0, 2, "2 background tasks running"],
    [1, 1, "1 agent and 1 task running"],
    [2, 1, "2 agents and 1 task running"],
    [1, 2, "1 agent and 2 tasks running"],
    [12, 30, "12 agents and 30 tasks running"],
  ])("%p agents and %p tasks read %p", (agents, tasks, words) => {
    expect(backgroundWords({ agents, tasks })).toBe(words)
  })
})

describe("attachableSessions", () => {
  const { owner, agent, process, cwd } = pairing
  const own: LiveSession = { owner, agent, process, cwd, state: { status: "live" } }
  const other: LiveSession = { ...own, owner: OwnerId.parse("o_other") }
  const ownersOf = (sessions: LiveSession[], current: Pairing | null) =>
    attachableSessions(sessions, current).map((session) => session.owner)

  test("the page's own session is offered once while it runs, even before the list has it", () => {
    expect(ownersOf([other], pairing)).toEqual([owner, other.owner])
    expect(ownersOf([own, other], pairing)).toEqual([owner, other.owner])
  })

  test("a session known to be gone is not offered, though a stale list still has it", () => {
    const ended: LiveSession = { ...other, state: { status: "gone", reason: "ended" } }
    expect(ownersOf([own, other], gonePairing)).toEqual([other.owner])
    expect(ownersOf([own, ended], null)).toEqual([owner])
  })
})

describe("sendBlockedReason", () => {
  test("absent and empty each name their reason, and a round with drafts is open even when gone", () => {
    expect(sendBlockedReason(null, 3)).toBe("no-pairing")
    expect(sendBlockedReason(gonePairing, 3)).toBeNull()
    expect(sendBlockedReason(gonePairing, 0)).toBe("empty")
    expect(sendBlockedReason(pairing, 0)).toBe("empty")
    expect(sendBlockedReason(pairing, 1)).toBeNull()
    expect(sendBlockedReason({ ...pairing, state: { status: "unknown" } }, 1)).toBeNull()
  })

  const pairingStates = fc.constantFrom<Pairing["state"]>(
    { status: "live" },
    { status: "busy" },
    { status: "unknown" },
    { status: "gone", reason: "exited" },
    { status: "gone", reason: "crashed" },
    { status: "gone", reason: "replaced" },
    { status: "gone", reason: "ended" },
  )
  const step = fc.oneof(
    fc.record({ kind: fc.constant("pairing" as const), state: fc.option(pairingStates) }),
    fc.record({ kind: fc.constant("add" as const) }),
    fc.record({ kind: fc.constant("delete" as const), at: fc.nat() }),
    fc.record({
      kind: fc.constant("refused" as const),
      state: fc.option(pairingStates),
      reason: fc.constantFrom("session-gone", "stale-generation", "no-pairing"),
    }),
  )

  test("property: Send is blocked exactly while the pairing is absent or nothing is in the round", () => {
    fc.assert(
      fc.property(fc.array(step, { maxLength: 40 }), (steps) => {
        const m = model()
        let next = 100
        for (const s of steps) {
          if (s.kind === "pairing")
            m.applyServerMessage({
              type: "pairing",
              pairing: s.state ? { ...pairing, state: s.state } : null,
            })
          else if (s.kind === "add") m.noteSaved(draft(next++))
          else if (s.kind === "delete") {
            const id = m.draftOrder.value[s.at % Math.max(m.draftOrder.value.length, 1)]
            if (id) m.noteDeleted(id)
          } else
            m.applySendResult({
              outcome: "refused",
              reason: s.reason,
              pairing: s.state ? { ...pairing, state: s.state } : null,
            })
          const current = m.pairing.value
          expect(m.sendBlocked.value).toBe(
            current === null ? "no-pairing" : m.drafts.value.length === 0 ? "empty" : null,
          )
        }
      }),
    )
  })
})

describe("roundOutcome", () => {
  test("one resolved note reads Resolved", () => {
    expect(roundOutcome(withNotes(round, [draft(1, { resolution: done })]))).toEqual({
      label: "Resolved",
      tone: "done",
    })
  })

  test("every note resolved reads All n resolved", () => {
    const message = ServerMessage.parse(roundMessageJson)
    if (message.type !== "round") throw new Error("ServerMessage.round.json must be a round")
    expect(roundOutcome(message.round)).toEqual({ label: "All 2 resolved", tone: "done" })
  })

  test("a queued round reads Queued", () => {
    expect(roundOutcome(queuedRound)).toEqual({ label: "Queued", tone: "open" })
  })

  test("an announced round with every note open reads Delivered", () => {
    const announced = withNotes({ ...round, state: announcedState }, [draft(1), draft(2)])
    expect(roundOutcome(announced)).toEqual({ label: "Delivered", tone: "sent" })
  })

  test("a claimed round with some notes resolved reads k of n resolved", () => {
    const partly = withNotes(round, [draft(1, { resolution: done }), draft(2), draft(3)])
    expect(roundOutcome(partly)).toEqual({ label: "1 of 3 resolved", tone: "open" })
  })

  test("a claimed round with nothing resolved reads n in progress", () => {
    const working = withNotes(round, [draft(1), draft(2), draft(3)])
    expect(roundOutcome(working)).toEqual({ label: "3 in progress", tone: "open" })
  })

  test("an orphaned round reads Not delivered yet, waiting rather than failed", () => {
    expect(roundOutcome(orphanedRound)).toEqual({ label: "Not delivered yet", tone: "open" })
  })
})

describe("toDraftBody", () => {
  test("without a capture the body carries no capture key", () => {
    const body = toDraftBody(
      { intent: "fix", body: "Tighten this.", target: elementTarget, anchorStatus: "anchored" },
      undefined,
    )
    expect(body).toEqual({
      intent: "fix",
      body: "Tighten this.",
      target: elementTarget,
      anchorStatus: "anchored",
    })
    expect("capture" in body).toBe(false)
  })

  const marker = "\u0001captured:"
  const captured = fc.string().map((s) => `${marker}${s}`)
  const captureArb = fc.record({
    landmark: captured,
    surroundingText: captured,
    style: captured,
    consoleMessage: captured,
  })

  test("property: a note's authored text and its captured page data never mix", () => {
    fc.assert(
      fc.property(
        fc.string().filter((s) => !s.includes("\u0001")),
        fc.constantFrom("fix", "change", "question", "keep"),
        fc.constantFrom("anchored", "moved", "unanchored"),
        captureArb,
        (text, intent, anchorStatus, page) => {
          const pageCapture = Capture.parse({
            ...capture,
            landmark: page.landmark,
            surroundingText: page.surroundingText,
            computedStyles: { color: page.style },
            consoleErrors: [{ message: page.consoleMessage, at: "2026-10-09T18:29:00.000Z" }],
          })
          const authored = { intent, body: text, target: elementTarget, anchorStatus }
          const body = toDraftBody(authored, pageCapture)
          expect(body.body).toBe(text)
          expect(body.capture).toEqual(pageCapture)
          const { capture: _, ...authoredFields } = body
          expect(authoredFields).toEqual(authored)
          expect(JSON.stringify(authoredFields)).not.toContain("\\u0001captured:")
        },
      ),
    )
  })
})

describe("applyRound", () => {
  test("an unknown round is appended and a known one is replaced by id", () => {
    expect(applyRound([], queuedRound)).toEqual([queuedRound])
    const announced = { ...queuedRound, state: announcedState }
    expect(applyRound([orphanedRound, queuedRound], announced)).toEqual([orphanedRound, announced])
  })

  test("a stale earlier stage never replaces a later one", () => {
    const claimed = { ...queuedRound, state: { ...round.state } }
    expect(applyRound([claimed], queuedRound)).toEqual([claimed])
    expect(applyRound([claimed], { ...queuedRound, state: announcedState })).toEqual([claimed])
  })

  test("an orphaned round requeues once the update carries a requeue time", () => {
    const requeued = Round.parse({
      ...orphanedRound,
      state: {
        stage: "queued",
        queuedAt: "2026-10-09T18:20:00.000Z",
        idempotencyKey: "send-31f0aa8c5e72",
        requeuedAt: "2026-10-09T18:41:00.000Z",
      },
    })
    expect(applyRound([orphanedRound], requeued)).toEqual([requeued])
    const { requeuedAt: _, ...lateOriginal } = requeued.state as Extract<
      Round["state"],
      { stage: "queued" }
    >
    expect(applyRound([orphanedRound], { ...requeued, state: lateOriginal })).toEqual([
      orphanedRound,
    ])
  })

  test("a late reply that the round was orphaned never undoes its requeue, even in the same millisecond", () => {
    const orphanedAt = "2026-10-09T18:26:00.000Z"
    const { queuedAt, idempotencyKey } = announcedState
    const inState = (state: Round["state"]) => Round.parse({ ...orphanedRound, state })
    const reply = inState({ stage: "orphaned", queuedAt, idempotencyKey, orphanedAt })
    const requeued = { queuedAt, idempotencyKey, requeuedAt: orphanedAt }
    for (const held of [
      inState({ stage: "queued", ...requeued }),
      inState({ ...announcedState, ...requeued }),
    ]) {
      expect(applyReply([held], reply)).toEqual([held])
      expect(applyRound([held], reply)).toEqual([reply])
    }
    const before = { ...requeued, requeuedAt: "2026-10-09T18:25:59.999Z" }
    expect(applyReply([inState({ stage: "queued", ...before })], reply)).toEqual([reply])
  })

  const stages = ["draft", "queued", "announced", "claimed", "orphaned"] as const
  const update = fc.record({
    stage: fc.constantFrom(...stages),
    requeuedMinute: fc.option(fc.integer({ min: 0, max: 59 })),
  })

  function roundAt(stage: RoundStage, requeuedMinute: number | null): Round {
    const queued = {
      queuedAt: "2026-10-09T18:00:00.000Z",
      idempotencyKey: "send-7c1e9b2a40d3",
      ...(requeuedMinute === null
        ? {}
        : { requeuedAt: `2026-10-09T19:${String(requeuedMinute).padStart(2, "0")}:00.000Z` }),
    }
    const state = {
      draft: { stage: "draft" },
      queued: { stage: "queued", ...queued },
      announced: {
        stage: "announced",
        ...queued,
        announcedAt: "2026-10-09T18:01:00.000Z",
        generation: 2,
      },
      claimed: { stage: "claimed", ...queued, claimedAt: "2026-10-09T18:02:00.000Z" },
      orphaned: {
        stage: "orphaned",
        queuedAt: queued.queuedAt,
        idempotencyKey: queued.idempotencyKey,
        orphanedAt: "2026-10-09T18:03:00.000Z",
      },
    }[stage]
    return Round.parse({ ...queuedRound, state })
  }

  test("property: a round only moves along ROUND_TRANSITIONS", () => {
    fc.assert(
      fc.property(fc.array(update, { minLength: 1, maxLength: 30 }), (updates) => {
        let rounds: Round[] = []
        let held: RoundStage | null = null
        for (const u of updates) {
          rounds = applyRound(rounds, roundAt(u.stage, u.requeuedMinute))
          expect(rounds).toHaveLength(1)
          const stage = rounds[0]?.state.stage ?? null
          if (held !== null && stage !== null && stage !== held) {
            const edges: readonly RoundStage[] = ROUND_TRANSITIONS[held]
            expect(edges).toContain(stage)
          }
          held = stage
        }
      }),
    )
  })

  const legalEdges = (Object.keys(ROUND_TRANSITIONS) as RoundStage[]).flatMap((from) =>
    ROUND_TRANSITIONS[from].map((to): [RoundStage, RoundStage] => [from, to]),
  )

  test.each(legalEdges)("a legal %s to %s update replaces the held round", (from, to) => {
    const requeue = to === "queued" && (from === "announced" || from === "orphaned")
    const held = roundAt(from, null)
    const next = roundAt(to, requeue ? 30 : null)
    expect(applyRound([held], next)).toEqual([next])
  })

  test("a queued update replaces a draft round without a requeue time", () => {
    const next = roundAt("queued", null)
    expect(applyRound([roundAt("draft", null)], next)).toEqual([next])
  })

  test("an announced round requeues only on a newer requeue time", () => {
    const held = roundAt("announced", 30)
    expect(applyRound([held], roundAt("queued", 31))).toEqual([roundAt("queued", 31)])
    expect(applyRound([held], roundAt("queued", 29))).toEqual([held])
    expect(applyRound([roundAt("announced", null)], roundAt("queued", null))).toEqual([
      roundAt("announced", null),
    ])
  })

  test("property: every update along a ROUND_TRANSITIONS edge is accepted", () => {
    const edge = fc.constantFrom(...legalEdges)
    fc.assert(
      fc.property(
        edge,
        fc.integer({ min: 0, max: 29 }),
        fc.integer({ min: 30, max: 59 }),
        (pair, heldMinute, updateMinute) => {
          const [from, to] = pair
          const requeue = to === "queued" && (from === "announced" || from === "orphaned")
          const held = roundAt(from, from === "announced" ? heldMinute : null)
          const next = roundAt(to, requeue ? updateMinute : null)
          expect(applyRound([held], next)).toEqual([next])
        },
      ),
    )
  })

  test("property: an update that is neither the same stage nor an edge is rejected", () => {
    const pair = fc
      .tuple(fc.constantFrom(...stages), fc.constantFrom(...stages))
      .filter(([from, to]) => {
        const edges: readonly RoundStage[] = ROUND_TRANSITIONS[from]
        return from !== to && !edges.includes(to)
      })
    fc.assert(
      fc.property(pair, fc.integer({ min: 0, max: 59 }), ([from, to], minute) => {
        const held = roundAt(from, null)
        expect(applyRound([held], roundAt(to, minute))).toEqual([held])
      }),
    )
  })
})

describe("sessionName and buildSendRequest", () => {
  test("the name is the last segment of the session's directory, else the page id", () => {
    expect(sessionName({ cwd: "/home/ada/dev/larkspur" }, hello.page.id)).toBe("larkspur")
    expect(sessionName({ cwd: "/home/ada/dev/larkspur/" }, hello.page.id)).toBe("larkspur")
    expect(sessionName(null, PageId.parse("orchid"))).toBe("orchid")
  })

  test("a send request keeps the display order and the pairing's generation", () => {
    const ids = [NoteId.parse("N3"), NoteId.parse("N1"), NoteId.parse("N2")]
    const key = IdempotencyKey.parse("0b6f3c1e-1f6a-4c8e-9d2b-7a5e4c3b2a10")
    expect(buildSendRequest(ids, pairing, key)).toEqual({
      idempotencyKey: key,
      noteIds: ids,
      generation: pairing.generation,
    })
  })
})

describe("composer", () => {
  test("a new region note defaults to change and anything else to fix", () => {
    const m = model()
    m.openComposer({ target: regionTarget })
    expect(m.composer.value?.intent).toBe("change")
    m.openComposer({ target: elementTarget })
    expect(m.composer.value?.intent).toBe("fix")
    m.openComposer({ target: regionTarget, shot: { shapes: [] } })
    expect(m.composer.value?.intent).toBe("fix")
    expect(m.mode.value).toBe("compose")
  })

  test("an empty body blocks save for every intent but keep", () => {
    const m = model()
    for (const intent of ["fix", "change", "question"] as const) {
      m.openComposer({ target: elementTarget })
      m.setIntent(intent)
      m.setBody("   ")
      expect(m.beginSave()).toBeNull()
      expect(m.composer.value?.bodyError).toBe(true)
      expect(m.composer.value?.saving).toBe(false)
    }
  })

  test("a keep note saved with an empty body stores Leave as is.", () => {
    const m = model()
    m.openComposer({ target: elementTarget })
    m.setIntent("keep")
    expect(m.beginSave()?.body).toBe("Leave as is.")
    expect(m.composer.value?.saving).toBe(true)
  })

  test("a saved note joins the end of the round and closes the composer", () => {
    const m = model()
    m.openComposer({ target: elementTarget })
    m.setBody("Make the price fit on one line.")
    const body = m.beginSave()
    expect(body?.body).toBe("Make the price fit on one line.")
    m.noteSaved(draft(40, { body: "Make the price fit on one line." }))
    expect(m.draftOrder.value).toEqual([NoteId.parse("N14"), NoteId.parse("N40")])
    expect(m.composer.value).toBeNull()
    expect(m.mode.value).toBe("idle")
  })

  test("a capture that arrives while composing rides along with the save", () => {
    const m = model()
    m.openComposer({ target: elementTarget })
    m.setBody("Fix.")
    m.enrichmentDone(capture)
    expect(m.beginSave()?.capture).toEqual(capture)
  })
})

describe("escape", () => {
  test("closes one layer at a time in the sketch's order", () => {
    const m = model()
    m.toggleSheet()
    m.coachStep.value = 0
    m.setMode("markup")
    m.menu.value = "session"
    m.setShortcutsOpen(true)

    expect(m.escape()).toBe(true)
    expect(m.shortcutsOpen.value).toBe(false)
    expect(m.mode.value).toBe("markup")

    expect(m.escape()).toBe(true)
    expect(m.mode.value).toBe("idle")
    expect(m.menu.value).toBe("session")

    expect(m.escape()).toBe(true)
    expect(m.menu.peek()).toBe("none")
    expect(m.sheet.value.open).toBe(true)

    m.menu.value = "more"
    expect(m.escape()).toBe(true)
    expect(m.menu.peek()).toBe("none")
    expect(m.sheet.value.open).toBe(true)

    expect(m.escape()).toBe(true)
    expect(m.sheet.value.open).toBe(false)
    expect(m.coachStep.value).toBe(0)

    expect(m.escape()).toBe(true)
    expect(m.coachStep.value).toBe(-1)
    expect(m.prefs.value.coachDone).toBe(true)

    expect(m.escape()).toBe(false)
  })

  test("a composing mode closes before the sheet", () => {
    const m = model()
    m.toggleSheet()
    m.openComposer({ target: elementTarget })
    m.escape()
    expect(m.mode.value).toBe("idle")
    expect(m.composer.value).toBeNull()
    expect(m.sheet.value.open).toBe(true)
  })
})

describe("draft edits", () => {
  test("deleting a note offers one undo that restores it in place", () => {
    const m = model()
    m.noteSaved(draft(41))
    m.noteSaved(draft(42))
    m.noteDeleted(NoteId.parse("N41"))
    expect(m.draftOrder.value).toEqual([NoteId.parse("N14"), NoteId.parse("N42")])
    expect(m.toasts.value.at(-1)).toMatchObject({
      text: "Note 2 deleted",
      action: "undo",
      leavesAt: T0 + 6000,
    })
    const taken = m.takeUndo()
    expect(taken?.index).toBe(1)
    expect(m.takeUndo()).toBeNull()
    m.noteRestored(draft(43), 1)
    expect(m.draftOrder.value).toEqual(["N14", "N43", "N42"].map((id) => NoteId.parse(id)))
  })

  test("the overlay's own delete still offers its undo when the removal echo landed before the response", () => {
    const m = model()
    m.noteSaved(draft(41))
    m.noteSaved(draft(42))
    const held = m.holdForDelete(NoteId.parse("N41"))
    m.applyServerMessage({ type: "draft-removed", noteId: NoteId.parse("N41") })
    expect(m.toasts.value).toEqual([])
    m.noteDeleted(NoteId.parse("N41"), held)
    expect(m.draftOrder.value).toEqual([NoteId.parse("N14"), NoteId.parse("N42")])
    expect(m.toasts.value.at(-1)).toMatchObject({ text: "Note 2 deleted", action: "undo" })
    expect(m.takeUndo()).toMatchObject({ index: 1, note: { id: "N41" } })
  })

  test("restoring a note whose create echo already arrived keeps one copy, in its original place", () => {
    const m = model()
    m.noteSaved(draft(41))
    m.noteSaved(draft(42))
    m.noteDeleted(NoteId.parse("N41"))
    const taken = m.takeUndo()
    m.applyServerMessage({ type: "draft", note: draft(43) })
    m.noteRestored(draft(43), taken?.index ?? 0)
    expect(m.draftOrder.value).toEqual(["N14", "N43", "N42"].map((id) => NoteId.parse(id)))
    expect(m.drafts.value.filter((n) => n.id === "N43")).toHaveLength(1)
  })

  test("moving a note carries the focus with it", () => {
    const m = model()
    m.noteSaved(draft(41))
    m.noteSaved(draft(42))
    m.focusNext()
    expect(m.focus.value).toBe(0)
    m.moveNote(0, 2)
    expect(m.draftOrder.value).toEqual(["N41", "N42", "N14"].map((id) => NoteId.parse(id)))
    expect(m.focus.value).toBe(2)
    m.focusNext()
    expect(m.focus.value).toBe(2)
    m.focusPrev()
    expect(m.focus.value).toBe(1)
  })

  test("no more than three toasts show at once, newest kept", () => {
    const m = model()
    for (const text of ["one", "two", "three", "four"]) m.pushToast(text)
    expect(m.toasts.value.map((toast) => toast.text)).toEqual(["two", "three", "four"])
  })
})

describe("server messages", () => {
  test("a round that turns orphaned shows no toast", () => {
    const m = model()
    const R13 = { ...orphanedRound, id: queuedRound.id }
    m.applyServerMessage({ type: "round", round: queuedRound })
    expect(m.toasts.value).toHaveLength(0)
    m.applyServerMessage({ type: "round", round: R13 })
    expect(m.toasts.value).toEqual([])
  })

  test("a round drops its notes from the draft", () => {
    const m = model()
    m.applyServerMessage({ type: "round", round: queuedRound })
    expect(m.draftOrder.value).toEqual([])
  })

  test("agent notes are added, replaced and removed", () => {
    const m = model()
    const added = ServerMessage.parse(agentNoteMessageJson)
    if (added.type !== "agent-note") throw new Error("expected an agent-note fixture")
    m.applyServerMessage({ ...added, note: { ...added.note, body: "Replaced." } })
    expect(m.agentNotes.value.map((n) => n.body)).toEqual(["Replaced."])
    m.applyServerMessage(ServerMessage.parse(agentNoteRemovedJson))
    expect(m.agentNotes.value).toEqual([])
  })

  describe("draft events", () => {
    const N14 = NoteId.parse("N14")
    const event = (n: Note) => ({ type: "draft", note: n }) as const

    test("a draft event for a known note shows the event's note in place of the cached copy", () => {
      const m = model()
      m.noteSaved(draft(41))
      m.applyServerMessage(event({ ...draft(14), body: "Edited elsewhere." }))
      expect(m.drafts.value.map((n) => [n.id, n.body])).toEqual([
        [N14, "Edited elsewhere."],
        ["N41", draft(41).body],
      ])
      expect(m.draftOrder.value).toEqual([N14, NoteId.parse("N41")])
    })

    test("a draft event for an unknown note adds it at the end, once, with no side effects", () => {
      const m = model()
      m.coachStep.value = -1
      m.focus.value = 0
      const before = {
        coach: m.coachStep.value,
        sent: m.lastSentNoteIds.value,
        delivered: m.deliveredUntil.value,
      }
      const added = draft(50, { body: "From RuCode." })
      m.applyServerMessage(event(added))
      m.applyServerMessage(event(added))
      expect(m.draftOrder.value).toEqual([N14, NoteId.parse("N50")])
      expect(m.drafts.value.filter((n) => n.id === added.id)).toEqual([added])
      expect(m.toasts.value).toEqual([])
      expect(m.focus.value).toBe(0)
      expect({
        coach: m.coachStep.value,
        sent: m.lastSentNoteIds.value,
        delivered: m.deliveredUntil.value,
      }).toEqual(before)
    })

    test("the draft fixture replaces the hello's draft of the same id", () => {
      const m = model()
      const message = ServerMessage.parse(draftMessageJson)
      if (message.type !== "draft") throw new Error("expected a draft fixture")
      m.applyServerMessage({ ...message, note: { ...message.note, body: "Replaced." } })
      expect(m.drafts.value.map((n) => n.body)).toEqual(["Replaced."])
      expect(m.draftOrder.value).toEqual([N14])
    })

    test("draft-removed drops the note without an undo toast or an undo to take", () => {
      const m = model()
      m.noteSaved(draft(41))
      m.focus.value = 1
      m.applyServerMessage({ type: "draft-removed", noteId: NoteId.parse("N41") })
      expect(m.draftOrder.value).toEqual([N14])
      expect(m.drafts.value.map((n) => n.id)).toEqual([N14])
      expect(m.toasts.value).toEqual([])
      expect(m.takeUndo()).toBeNull()
      expect(m.focus.value).toBe(0)
      m.applyServerMessage(ServerMessage.parse(draftRemovedJson))
      expect(m.draftOrder.value).toEqual([])
      expect(m.toasts.value).toEqual([])
      expect(m.takeUndo()).toBeNull()
    })

    test("draft-removed for a note it does not hold changes nothing", () => {
      const m = model()
      m.applyServerMessage({ type: "draft-removed", noteId: NoteId.parse("N77") })
      expect(m.draftOrder.value).toEqual([N14])
      expect(m.toasts.value).toEqual([])
    })
  })

  describe("a note created while another client's draft arrives", () => {
    function composing() {
      const m = model()
      m.openComposer({ target: elementTarget })
      m.setBody("Mine.")
      m.beginSave()
      return m
    }

    test("the created id is the one the create returned, not the first new draft", () => {
      const m = composing()
      m.applyServerMessage({ type: "draft", note: draft(50) })
      m.noteSaved(draft(51))
      expect(m.draftOrder.value).toEqual(["N14", "N50", "N51"].map((id) => NoteId.parse(id)))
      expect(m.lastCreatedId()).toBe(NoteId.parse("N51"))
    })

    test("the service echo of the create landing first does not turn the create into an update", () => {
      const m = composing()
      m.applyServerMessage({ type: "draft", note: draft(51) })
      m.noteSaved(draft(51))
      expect(m.draftOrder.value).toEqual([NoteId.parse("N14"), NoteId.parse("N51")])
      expect(m.drafts.value.filter((n) => n.id === "N51")).toHaveLength(1)
      expect(m.toasts.value).toEqual([])
      expect(m.lastCreatedId()).toBe(NoteId.parse("N51"))
      expect(m.composer.value).toBeNull()
    })

    test("saving an edit, or starting a new save, forgets the previous created id", () => {
      const m = composing()
      m.noteSaved(draft(51))
      expect(m.lastCreatedId()).toBe(NoteId.parse("N51"))
      m.openComposer({ editing: NoteId.parse("N51") })
      m.beginSave()
      expect(m.lastCreatedId()).toBeNull()
      m.noteSaved(draft(51, { body: "Edited." }))
      expect(m.lastCreatedId()).toBeNull()
      expect(m.toasts.value.at(-1)?.text).toBe("Note 2 updated")
    })
  })

  test("a reload waits while the composer has text and fires once it closes", () => {
    const m = model()
    m.openComposer({ target: elementTarget })
    m.setBody("Half a thought")
    m.applyServerMessage(ServerMessage.parse(reloadJson))
    expect(m.reloadPending.value).toBe(true)
    expect(m.reloadNow.value).toBe(false)
    expect(m.notices.value).toContainEqual({ type: "reload-pending" })
    m.escape()
    expect(m.reloadPending.value).toBe(false)
    expect(m.reloadNow.value).toBe(true)
  })

  test("a reload with no unsaved text fires at once", () => {
    const m = model()
    m.applyServerMessage(ServerMessage.parse(reloadJson))
    expect(m.reloadPending.value).toBe(false)
    expect(m.reloadNow.value).toBe(true)
  })

  test("an upstream failure becomes a notice and draining marks the connection", () => {
    const m = model()
    const failure = ServerMessage.parse(upstreamJson)
    if (failure.type !== "upstream-failure") throw new Error("expected an upstream-failure fixture")
    m.applyServerMessage(failure)
    m.applyServerMessage(failure)
    expect(m.notices.value).toEqual([failure])
    m.applyServerMessage(ServerMessage.parse(drainingJson))
    expect(m.connection.value).toEqual({ status: "draining" })
  })
})

describe("send and attach results", () => {
  test("an accepted send moves its notes into the round, and shows delivered for 2.5 s once it is announced", () => {
    const at = { now: T0 }
    const m = model(at)
    m.applySendResult(SendResult.parse(sendJson))
    expect(m.dock.value).toBe("live")
    expect(m.toasts.value.map((toast) => toast.text)).toEqual(["Round 13 queued · waking larkspur"])
    m.applyServerMessage({ type: "round", round: { ...queuedRound, state: announcedState } })
    expect(m.drafts.value).toEqual([])
    expect(m.lastSentNoteIds.value).toEqual([NoteId.parse("N14")])
    expect(m.rounds.value.map((r) => r.id)).toContain(queuedRound.id)
    expect(m.dock.value).toBe("delivered")
    at.now = T0 + 2500
    m.expireDelivered()
    expect(m.dock.value).toBe("live")
  })

  test("a refused send keeps every draft and adopts the returned pairing", () => {
    const m = model()
    m.applySendResult(SendResult.parse(sendRefusedJson))
    expect(m.draftOrder.value).toEqual([NoteId.parse("N14")])
    expect(m.pairing.value?.state).toEqual({ status: "gone", reason: "crashed" })
    expect(m.toasts.value).toHaveLength(1)
  })

  test("a send whose announcement came before its reply says delivered", () => {
    const m = model({ now: T0 })
    const announced = { ...queuedRound, state: announcedState }
    m.applyServerMessage({ type: "round", round: queuedRound })
    m.applyServerMessage({ type: "round", round: announced })
    m.applySendResult(SendResult.parse(sendJson))
    expect(m.toasts.value.map((toast) => toast.text)).toEqual(["Round 13 delivered to larkspur"])
    expect(m.dock.value).toBe("delivered")
  })

  test("a queued reply that comes after the round was orphaned never says delivered", () => {
    const m = model()
    const orphaned = { ...queuedRound, state: orphanedRound.state }
    m.applyServerMessage({ type: "round", round: queuedRound })
    m.applyServerMessage({ type: "round", round: orphaned })
    m.applySendResult(SendResult.parse(sendJson))
    expect(m.toasts.value).toEqual([])
    expect(m.dock.value).not.toBe("delivered")
  })

  test.each([
    ["delivered", [announcedState], pairing],
    ["waking", [], pairing],
    ["after the turn", [], { ...pairing, state: { status: "busy" } }],
    ["until your next prompt", [], { ...pairing, listener: "none" }],
  ] as const)("a toast that says %s leaves when its round is orphaned", (_, pushed, paired) => {
    for (const from of ["push", "hello"]) {
      const m = model({ now: T0 })
      m.applyServerMessage({ type: "pairing", pairing: Pairing.parse(paired) })
      m.applyServerMessage({ type: "round", round: queuedRound })
      for (const state of pushed)
        m.applyServerMessage({ type: "round", round: { ...queuedRound, state } })
      m.applySendResult(SendResult.parse(sendJson))
      m.pushToast("Pins hidden")
      expect(m.toasts.value).toHaveLength(2)

      const orphaned = { ...queuedRound, state: orphanedRound.state }
      if (from === "push") m.applyServerMessage({ type: "round", round: orphaned })
      else m.applyHello({ ...hello, state: { ...hello.state, rounds: [orphaned] } })
      expect(m.toasts.value.map(({ text }) => text)).toEqual(["Pins hidden"])
    }
  })

  test("a toast about one round stays when another round is orphaned", () => {
    const m = model()
    m.applySendResult(SendResult.parse(sendJson))
    m.applyServerMessage({ type: "round", round: { ...orphanedRound, id: RoundId.parse("R40") } })
    expect(m.toasts.value).toHaveLength(1)
  })

  const kept = { ...orphanedRound, id: RoundId.parse("R40") }

  test.each([
    ["reply first", ["reply", "push"]],
    ["push first", ["push", "reply"]],
  ] as const)(
    "a round kept for an ended session is left to the standing notice, %s",
    (_, order) => {
      for (const state of [gonePairing.state, pairing.state, { status: "busy" } as const]) {
        const m = model()
        m.applyServerMessage({ type: "pairing", pairing: { ...pairing, state } })
        for (const from of order) {
          if (from === "reply") m.applySendResult({ outcome: "accepted", round: kept })
          else m.applyServerMessage({ type: "round", round: kept })
        }
        expect(m.toasts.value).toEqual([])
        expect(m.dock.value).not.toBe("delivered")
        expect(m.rounds.value.find((held) => held.id === kept.id)).toEqual(kept)
      }
    },
  )

  test("a round delivered before its own orphaned reply arrives only says delivered", () => {
    const m = model({ now: T0 })
    const orphanedAt = "2026-10-09T18:26:00.000Z"
    const { queuedAt, idempotencyKey } = announcedState
    const inState = (state: Round["state"]) => Round.parse({ ...orphanedRound, state })
    const orphaned = inState({ stage: "orphaned", queuedAt, idempotencyKey, orphanedAt })
    const requeued = { queuedAt, idempotencyKey, requeuedAt: orphanedAt }
    const announced = inState({ ...announcedState, ...requeued })
    for (const round of [orphaned, inState({ stage: "queued", ...requeued }), announced])
      m.applyServerMessage({ type: "round", round })
    m.applySendResult({ outcome: "accepted", round: orphaned })
    expect(m.toasts.value.map(({ text }) => text)).toEqual([
      expect.stringMatching(/^Round \d+ delivered to larkspur$/),
    ])
    expect(m.rounds.value.find(({ id }) => id === announced.id)).toEqual(announced)
  })

  test("a round queued while the page still shows the session as gone is not called delivered", () => {
    const m = model()
    m.applyServerMessage({ type: "pairing", pairing: { ...gonePairing, listener: "armed" } })
    m.applySendResult(SendResult.parse(sendJson))
    expect(m.toasts.value.map(({ text }) => text)).toEqual([
      expect.stringMatching(/^Round \d+ queued until your next prompt/),
    ])
  })

  test("an accepted attach adopts the pairing and names the requeued rounds", () => {
    const m = model()
    m.applyAttachResult(AttachResult.parse(attachJson))
    expect(m.pairing.value?.owner).toBe(OwnerId.parse("own_9pz2mr4c"))
    expect(m.toasts.value.map((toast) => toast.text)).toEqual([
      "Attached to larkspur · devhost:3990 · requeued Round 11, Round 13",
    ])
  })

  test("a refused attach replaces the session list", () => {
    const m = model()
    const refused = AttachResult.parse(attachRefusedJson)
    m.applyAttachResult(refused)
    expect(m.liveSessions.value).toEqual(refused.outcome === "refused" ? refused.sessions : [])
    expect(m.pairing.value).toEqual(pairing)
  })
})

const availableChat = { enabled: true, defaultEnabled: true, reachable: true }
function chatModel() {
  const m = model()
  m.pairing.value = pairing
  m.setChatSetting(availableChat)
  return m
}
function chatMessage(id: number, key = IdempotencyKey.parse("chat-key-0001")): ConversationMessage {
  return {
    id: MessageId.parse(`M${id}`),
    pageId: hello.page.id,
    roundId: null,
    text: "hello",
    at: new Date(T0).toISOString(),
    author: { kind: "page", idempotencyKey: key, delivery: { status: "queued" } },
  }
}

describe("conversation loading", () => {
  test("initial values and lazy newest load guard", () => {
    const m = model()
    expect(m.messages.value).toEqual([])
    expect(m.pendingMessages.value).toEqual([])
    expect(m.chat.value).toBeNull()
    expect(m.chatDraft.value).toBe("")
    expect(m.conversation.value).toEqual({ status: "unloaded" })
    expect(m.beginLoad("older")).toBeNull()
    expect(m.beginLoad("newest")).toEqual({})
    expect(m.conversation.value).toEqual({ status: "loading" })
    expect(m.beginLoad("newest")).toBeNull()
    expect(m.beginLoad("older")).toBeNull()
    m.loadFailed("newest")
    expect(m.conversation.value).toEqual({ status: "failed" })
    expect(m.beginLoad("older")).toBeNull()
    expect(m.beginLoad("newest")).toEqual({})
    m.applyMessagePage("newest", { messages: [], hasOlder: false })
    expect(m.beginLoad("newest")).toBeNull()
    expect(m.beginLoad("older")).toBeNull()
    m.toggleSheet("conversation")
    expect(m.sheet.value).toEqual({ open: true, tab: "conversation" })
  })
  for (const count of [0, 1, 3])
    for (const overlap of [false, true])
      test(`newest retains ${count} early live messages with overlap=${overlap}`, () => {
        const m = model()
        const early = Array.from({ length: count }, (_, i) => chatMessage(i + 1))
        for (const message of [...early].reverse())
          m.applyServerMessage({ type: "message", message })
        m.beginLoad("newest")
        m.loadFailed("newest")
        expect(m.messages.value).toEqual(early)
        m.beginLoad("newest")
        m.applyMessagePage("newest", { messages: overlap ? early : [], hasOlder: true })
        expect(m.messages.value).toEqual(early)
        expect(m.conversation.value).toEqual({
          status: "ready",
          hasOlder: true,
          olderLoading: false,
        })
      })
  test("a chat message can be posted where crypto.randomUUID is missing", () => {
    Object.defineProperty(crypto, "randomUUID", { value: undefined, configurable: true })
    try {
      expect(PostMessageRequest.safeParse(chatModel().beginPost("hello")).success).toBe(true)
    } finally {
      Reflect.deleteProperty(crypto, "randomUUID")
    }
  })
  test("older loads use oldest id, merge, settle, fail and retry one request at a time", () => {
    const m = chatModel()
    const request = PostMessageRequest.parse(m.beginPost("hello"))
    m.applyMessagePage("newest", { messages: [chatMessage(12), chatMessage(20)], hasOlder: true })
    expect(m.beginLoad("older")).toEqual({ before: MessageId.parse("M12") })
    expect(m.beginLoad("older")).toBeNull()
    expect(m.beginLoad("newest")).toBeNull()
    m.loadFailed("older")
    expect(m.conversation.value).toEqual({ status: "ready", hasOlder: true, olderLoading: false })
    expect(m.beginLoad("older")).toEqual({ before: MessageId.parse("M12") })
    m.applyMessagePage("older", {
      messages: [chatMessage(1, request.idempotencyKey), chatMessage(12)],
      hasOlder: false,
    })
    expect(m.messages.value.map((row) => row.id)).toEqual(
      ["M1", "M12", "M20"].map((id) => MessageId.parse(id)),
    )
    expect(m.pendingMessages.value).toEqual([])
    expect(m.conversation.value).toEqual({ status: "ready", hasOlder: false, olderLoading: false })
    expect(m.beginLoad("older")).toBeNull()
  })
  test("older load needs a held cursor and older failure leaves unloaded state alone", () => {
    const m = model()
    m.loadFailed("older")
    expect(m.conversation.value).toEqual({ status: "unloaded" })
    m.applyMessagePage("newest", { messages: [], hasOlder: true })
    expect(m.beginLoad("older")).toBeNull()
    expect(m.conversation.value).toEqual({ status: "ready", hasOlder: true, olderLoading: false })
  })
  for (const status of ["unloaded", "loading", "failed", "ready"] as const)
    test(`hello resets ${status} conversation and preserves unsent entries`, () => {
      const m = chatModel()
      const sending = PostMessageRequest.parse(m.beginPost("one"))
      const failed = PostMessageRequest.parse(m.beginPost("two"))
      m.postFailed(failed.idempotencyKey, "invalid")
      m.applyServerMessage({ type: "message", message: chatMessage(1) })
      if (status !== "unloaded") m.beginLoad("newest")
      if (status === "failed") m.loadFailed("newest")
      if (status === "ready") m.applyMessagePage("newest", { messages: [], hasOlder: true })
      const pending = m.pendingMessages.value
      m.applyHello(hello)
      expect(m.chat.value).toBeNull()
      expect(m.conversation.value).toEqual({ status: "unloaded" })
      expect(m.messages.value).toEqual(status === "unloaded" ? [chatMessage(1)] : [])
      expect(m.pendingMessages.value).toEqual(pending)
      expect(m.pendingMessages.value[0]?.key).toBe(sending.idempotencyKey)
      expect(m.beginLoad("newest")).toEqual({})
      expect(m.beginChatLoad()).not.toBeNull()
    })
})

describe("chat setting freshness", () => {
  test("one fetch at a time, failure retry and valid reply", () => {
    const m = model()
    const ticket = m.beginChatLoad()
    if (ticket === null) throw new Error("Expected a chat load ticket")
    expect(ticket).toBe(0)
    expect(m.beginChatLoad()).toBeNull()
    m.chatLoadFailed(ticket)
    expect(m.beginChatLoad()).toBe(ticket)
    m.applyFetchedChat(ticket, availableChat)
    expect(m.chat.value).toEqual(availableChat)
    expect(m.beginChatLoad()).toBeNull()
  })
  for (const source of ["event", "setting", "hello"] as const)
    test(`fetch before ${source} cannot overwrite fresh chat or clear a newer fetch`, () => {
      const m = model()
      const ticket = m.beginChatLoad()
      if (ticket === null) throw new Error("Expected a chat load ticket")
      const fresh = { ...availableChat, enabled: false }
      if (source === "event") m.applyServerMessage({ type: "chat", chat: fresh })
      if (source === "setting") m.setChatSetting(fresh)
      if (source === "hello") m.applyHello(hello)
      m.applyFetchedChat(ticket, availableChat)
      expect(m.chat.value).toEqual(source === "hello" ? null : fresh)
      if (source !== "hello") m.applyHello(hello)
      const newer = m.beginChatLoad()
      if (newer === null) throw new Error("Expected a new chat load ticket")
      expect(newer).toBeGreaterThan(ticket)
      m.chatLoadFailed(ticket)
      expect(m.beginChatLoad()).toBeNull()
      m.applyFetchedChat(ticket, availableChat)
      expect(m.chat.value).toBeNull()
      m.applyFetchedChat(newer, fresh)
      expect(m.chat.value).toEqual(fresh)
    })
})

describe("page posting", () => {
  for (const text of [
    "x",
    "  hello \n",
    "x".repeat(MESSAGE_MAX_CHARS),
    ` ${"x".repeat(MESSAGE_MAX_CHARS)} `,
  ])
    test(`valid text length ${text.length} becomes sending synchronously`, () => {
      const m = chatModel()
      m.chatDraft.value = text
      const request = PostMessageRequest.parse(m.beginPost(text))
      expect(request).toEqual({
        idempotencyKey: request.idempotencyKey,
        generation: pairing.generation,
        text: text.trim(),
      })
      expect(IdempotencyKey.safeParse(request.idempotencyKey).success).toBe(true)
      expect(m.pendingMessages.value).toEqual([
        {
          key: request.idempotencyKey,
          text: text.trim(),
          at: new Date(T0).toISOString(),
          status: "sending",
        },
      ])
      expect(m.chatDraft.value).toBe("")
      expect(m.beginPost(text)?.idempotencyKey).not.toBe(request.idempotencyKey)
    })
  for (const text of ["", " \n\t", "x".repeat(MESSAGE_MAX_CHARS + 1)])
    test(`invalid trimmed text length ${text.trim().length} leaves draft and pending alone`, () => {
      const m = chatModel()
      m.chatDraft.value = text
      expect(m.beginPost(text)).toBeNull()
      expect(m.pendingMessages.value).toEqual([])
      expect(m.chatDraft.value).toBe(text)
    })
  for (const block of ["no-pairing", "gone", "checking", "chat-off", "unreachable"] as const)
    test(`${block} prevents both post and retry`, () => {
      const m = chatModel()
      const request = PostMessageRequest.parse(m.beginPost("retry"))
      m.postFailed(request.idempotencyKey, "unreachable-service")
      if (block === "no-pairing") m.pairing.value = null
      if (block === "gone") m.pairing.value = gonePairing
      if (block === "checking") m.chat.value = null
      if (block === "chat-off") m.setChatSetting({ ...availableChat, enabled: false })
      if (block === "unreachable") m.setChatSetting({ ...availableChat, reachable: false })
      expect(m.chatBlocked.value).toBe(block)
      const pending = m.pendingMessages.value
      expect(m.beginPost("no")).toBeNull()
      expect(m.retryPost(request.idempotencyKey)).toBeNull()
      expect(m.pendingMessages.value).toEqual(pending)
    })
  for (const first of ["reply", "live"] as const)
    test(`${first} first settles once; delivery events update the same stored entry`, () => {
      const m = chatModel()
      const request = PostMessageRequest.parse(m.beginPost("hello"))
      const other = PostMessageRequest.parse(m.beginPost("other"))
      const message = chatMessage(12, request.idempotencyKey)
      const reply = () =>
        m.applyPostResult(request.idempotencyKey, { outcome: "accepted", message })
      const live = () => m.applyServerMessage({ type: "message", message })
      if (first === "reply") {
        reply()
        live()
      } else {
        live()
        reply()
      }
      reply()
      live()
      expect(m.pendingMessages.value.map((row) => row.key)).toEqual([other.idempotencyKey])
      expect(m.messages.value).toEqual([message])
      const delivered: ConversationMessage = {
        ...message,
        author: {
          kind: "page",
          idempotencyKey: request.idempotencyKey,
          delivery: { status: "delivered", at: message.at },
        },
      }
      m.applyServerMessage({ type: "message", message: delivered })
      expect(m.messages.value).toEqual([delivered])
      const failed: ConversationMessage = {
        ...message,
        author: {
          kind: "page",
          idempotencyKey: request.idempotencyKey,
          delivery: { status: "failed", reason: "session-gone" },
        },
      }
      m.applyServerMessage({ type: "message", message: failed })
      expect(m.messages.value).toEqual([failed])
    })
  for (const reason of [
    "no-pairing",
    "stale-generation",
    "session-gone",
    "chat-off",
    "unreachable",
  ] as const)
    test(`refusal ${reason} keeps text and adopts service state with appropriate toast`, () => {
      const m = chatModel()
      const request = PostMessageRequest.parse(m.beginPost("hello"))
      const adopted =
        reason === "no-pairing"
          ? null
          : reason === "session-gone"
            ? gonePairing
            : { ...pairing, generation: PairingGeneration.parse(0) }
      const chat = { enabled: false, defaultEnabled: false, reachable: false }
      const refusal: PostMessageResult = { outcome: "refused", reason, chat, pairing: adopted }
      m.applyPostResult(request.idempotencyKey, refusal)
      expect(m.pendingMessages.value).toEqual([
        {
          key: request.idempotencyKey,
          text: "hello",
          at: new Date(T0).toISOString(),
          status: "failed",
          reason,
        },
      ])
      expect(m.pairing.value).toEqual(adopted)
      expect(m.chat.value).toEqual(chat)
      const expectedToast = {
        "no-pairing": "This page isn't attached to a session — attach it to send",
        "stale-generation":
          "This page is now attached to another session — check it and send again",
        "session-gone": `${m.name.value} ended — attach this page to a session to send`,
      }
      if (reason === "chat-off" || reason === "unreachable") expect(m.toasts.value).toEqual([])
      else
        expect(m.toasts.value.at(-1)).toMatchObject({ tone: "failed", text: expectedToast[reason] })
      m.pairing.value = pairing
      m.setChatSetting(availableChat)
      expect(m.retryPost(request.idempotencyKey)).toEqual(request)
    })
  for (const reason of ["unreachable-service", "invalid"] as const)
    test(`${reason} retry keeps key/text/time and uses current generation; duplicates and missing keys do nothing`, () => {
      const m = chatModel()
      const request = PostMessageRequest.parse(m.beginPost("hello"))
      expect(m.retryPost(request.idempotencyKey)).toBeNull()
      const unknown = IdempotencyKey.parse("missing-key")
      expect(m.retryPost(unknown)).toBeNull()
      m.postFailed(unknown, reason)
      m.discardPending(unknown)
      expect(m.pendingMessages.value).toHaveLength(1)
      m.postFailed(request.idempotencyKey, reason)
      expect(m.pendingMessages.value[0]).toMatchObject({ status: "failed", reason })
      m.pairing.value = { ...pairing, generation: PairingGeneration.parse(9) }
      expect(m.retryPost(request.idempotencyKey)).toEqual({
        ...request,
        generation: PairingGeneration.parse(9),
      })
      expect(m.pendingMessages.value[0]).toEqual({
        key: request.idempotencyKey,
        text: "hello",
        at: new Date(T0).toISOString(),
        status: "sending",
      })
      expect(m.retryPost(request.idempotencyKey)).toBeNull()
      m.discardPending(request.idempotencyKey)
      m.discardPending(request.idempotencyKey)
      expect(m.pendingMessages.value).toEqual([])
    })
})

describe("Send now", () => {
  const states: Round["state"][] = [
    { stage: "draft" },
    queuedRound.state,
    announcedState,
    round.state,
    orphanedRound.state,
  ]
  const pairings: (Pairing | null)[] = [
    null,
    pairing,
    gonePairing,
    { ...pairing, state: { status: "busy" } },
    { ...pairing, state: { status: "unknown" } },
  ]
  for (const state of states)
    for (const paired of pairings)
      for (const nudged of [false, true])
        test(`availability stage=${state.stage} pairing=${paired?.state.status ?? "absent"} sendNowAt=${nudged}`, () => {
          const candidate: Round = {
            ...queuedRound,
            state: Round.shape.state.parse({
              ...state,
              ...(nudged ? { sendNowAt: new Date(T0).toISOString() } : {}),
            }),
          }
          expect(canSendNow(candidate, paired)).toBe(
            state.stage === "queued" && paired?.state.status === "busy" && !nudged,
          )
        })
  for (const outcome of ["accepted", "not-waiting", "session-gone", "no-pairing"] as const)
    test(`${outcome} adopts round and toasts`, () => {
      const m = model()
      const updated = {
        ...queuedRound,
        state: { ...queuedRound.state, sendNowAt: new Date(T0).toISOString() },
      }
      const result: SendNowResult =
        outcome === "accepted"
          ? { outcome, round: updated }
          : { outcome: "refused", reason: outcome, round: updated }
      m.applySendNowResult(result)
      expect(m.rounds.value.find((row) => row.id === updated.id)).toEqual(updated)
      const expected = {
        accepted: `Round ${updated.id.slice(1)} sent now · reaches ${m.name.value} after its current step`,
        "not-waiting": `Round ${updated.id.slice(1)} was already handed to the session`,
        "session-gone": `${m.name.value} ended — attach this page to a session to send`,
        "no-pairing": "This page isn't attached to a session — attach it to send",
      }
      expect(m.toasts.value.at(-1)).toMatchObject({
        tone: outcome === "accepted" ? "ok" : "failed",
        text: expected[outcome],
      })
    })
  test.each(["reply first", "orphaned first"])(
    "Send now never says a round reaches the session once it is orphaned, %s",
    (order) => {
      const m = model()
      const orphaned = { ...queuedRound, state: orphanedRound.state }
      const reply = () => m.applySendNowResult({ outcome: "accepted", round: queuedRound })
      const push = () => m.applyServerMessage({ type: "round", round: orphaned })
      m.applyServerMessage({ type: "round", round: queuedRound })
      for (const step of order === "reply first" ? [reply, push] : [push, reply]) step()
      expect(m.toasts.value).toEqual([])
    },
  )
  test("late Send now replies cannot regress a claimed round", () => {
    const m = model()
    m.applyServerMessage({ type: "round", round })
    m.applySendNowResult({ outcome: "accepted", round: { ...round, state: queuedRound.state } })
    expect(m.rounds.value.find((row) => row.id === round.id)).toEqual(round)
  })
})
