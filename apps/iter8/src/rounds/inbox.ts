import type { Database } from "bun:sqlite"
import {
  ClosedResolution,
  type CreateDraftRequest,
  type DraftBody,
  type DraftUpdate,
  Note,
  type NoteId,
  type NotePart,
  NoteResolution,
  type OwnerId,
  type PageId,
  type Pairing,
  PairingGeneration,
  type PairingState,
  Round,
  type RoundId,
  RoundPointer,
  type RoundStage,
  RoundState,
  RoundSummary,
  type SendNowResult,
  type SendRequest,
  type SendResult,
} from "@iter8/protocol"
import { nextSequence } from "../store/db"
import { type Conversation, createConversation } from "./conversation"
import { nextRoundState, type RoundEvent } from "./round-state"

export type InboxDeps = {
  now: () => Date
  ownerState: (ownerId: OwnerId) => PairingState
  pairing: (pageId: PageId) => Pairing | null
}

type CreateDraftOptions = Pick<CreateDraftRequest, "idempotencyKey">
type DraftCreation = { note: Note; created: boolean }

export type Inbox = {
  drafts(pageId: PageId): Note[]
  createDraft(pageId: PageId, body: DraftBody): Note
  createDraft(pageId: PageId, body: DraftBody, options: CreateDraftOptions): DraftCreation
  putDraft(pageId: PageId, noteId: NoteId, body: DraftUpdate): Note | null
  deleteDraft(pageId: PageId, noteId: NoteId): boolean
  /** Throws an error whose `cause` is `"not-found"` when a note id is not a draft of the page. */
  send(pageId: PageId, request: SendRequest): SendResult
  conversation: Conversation
  pending(ownerId: OwnerId, label: string, only?: "send-now"): RoundPointer[]
  sendNow(pageId: PageId, roundId: RoundId): SendNowResult | null
  announce(ownerId: OwnerId, label: string, roundIds: RoundId[]): void
  /** Null only for an unknown round; a round that cannot be claimed comes back unchanged. */
  claim(roundId: RoundId): Round | null
  splitNote(noteId: NoteId, texts: string[]): { round: Round; parts: NotePart[] } | null
  resolveNote(
    noteId: NoteId,
    reply: string | null,
    options?: ResolutionOptions,
  ): { round: Round; resolution: ClosedResolution } | null
  round(roundId: RoundId): Round | null
  summaries(filter: { ownerId?: OwnerId; pageId?: PageId }): RoundSummary[]
  orphanFor(ownerId: OwnerId): Round[]
  requeuePage(pageId: PageId, ownerId: OwnerId): Round[]
  /** Moves every round and the conversation to a new owner; unclaimed rounds are queued again. */
  takeOver(from: OwnerId[], to: OwnerId): Round[]
  /** Rounds still waiting for their owner to take them: queued or announced. */
  unclaimedCount(): number
}

type NoteRow = {
  id: string
  page_id: string
  author_json: string
  intent: string
  body: string
  target_json: string
  anchor_status: string
  capture_json: string | null
  resolution_json: string
  created_at: string
}

type RoundRow = { id: string; page_id: string; owner_id: string | null; state_json: string }

const NOTE_COLUMNS =
  "id, page_id, author_json, intent, body, target_json, anchor_status, capture_json, resolution_json, created_at"
const ROUND_ORDER = "CAST(substr(id, 2) AS INTEGER)"

function noteFromRow(row: NoteRow): Note {
  return Note.parse({
    id: row.id,
    pageId: row.page_id,
    author: JSON.parse(row.author_json),
    intent: row.intent,
    body: row.body,
    target: JSON.parse(row.target_json),
    anchorStatus: row.anchor_status,
    createdAt: row.created_at,
    ...(row.capture_json === null ? {} : { capture: JSON.parse(row.capture_json) }),
    resolution: JSON.parse(row.resolution_json),
  })
}

export function summarizeRound(round: Round): RoundSummary {
  const count = (status: string) =>
    round.notes.filter((note) => note.resolution.status === status).length
  return RoundSummary.parse({
    id: round.id,
    pageId: round.pageId,
    owner: round.owner,
    stage: round.state.stage,
    noteCount: round.notes.length,
    doneCount: count("done"),
    answeredCount: count("answered"),
  })
}

type ResolutionOptions = { part?: number | undefined; proof?: string | undefined }

function refused(message: string): never {
  throw new Error(message, { cause: "refused" })
}

function closeResolution(
  label: string,
  current: NotePart["resolution"],
  reply: string | null,
  proof: string | undefined,
  at: () => string,
): ClosedResolution {
  const evidence = proof === undefined ? {} : { proof }
  if (current.status === "open") {
    return ClosedResolution.parse(
      reply === null
        ? { status: "done", at: at(), ...evidence }
        : { status: "answered", at: at(), reply, ...evidence },
    )
  }
  if (proof !== undefined && reply === null && current.proof === undefined) {
    return ClosedResolution.parse({ ...current, proof })
  }
  const firstProof = current.proof === undefined ? "no proof" : `proof: ${current.proof}`
  return refused(
    `${label} is already ${current.status} since ${current.at}, ${firstProof}. Nothing was changed.`,
  )
}

export function createInbox(db: Database, deps: InboxDeps): Inbox {
  const at = () => deps.now().toISOString()
  const conversation = createConversation(db, deps)

  const draftRows = db.query<NoteRow, [string]>(
    `SELECT ${NOTE_COLUMNS} FROM notes WHERE page_id = ? AND kind = 'draft' ORDER BY ordinal`,
  )
  const draftRow = db.query<NoteRow, [string, string]>(
    `SELECT ${NOTE_COLUMNS} FROM notes WHERE id = ? AND page_id = ? AND kind = 'draft'`,
  )
  const noteByKey = db.query<NoteRow, [string, string]>(
    `SELECT ${NOTE_COLUMNS} FROM notes WHERE page_id = ? AND idempotency_key = ?`,
  )
  const roundNoteRows = db.query<NoteRow, [string]>(
    `SELECT ${NOTE_COLUMNS} FROM notes WHERE round_id = ? ORDER BY ordinal`,
  )
  const sentNoteRow = db.query<{ round_id: string; resolution_json: string }, [string]>(
    "SELECT round_id, resolution_json FROM notes WHERE id = ? AND kind = 'sent'",
  )
  const writeResolution = db.query("UPDATE notes SET resolution_json = ? WHERE id = ?")
  const roundRow = db.query<RoundRow, [string]>(
    "SELECT id, page_id, owner_id, state_json FROM rounds WHERE id = ?",
  )
  const writeState = db.query<null, [string, string | null, string]>(
    "UPDATE rounds SET state_json = ?, owner_id = ? WHERE id = ?",
  )

  function roundFromRow(row: RoundRow): Round {
    return Round.parse({
      id: row.id,
      pageId: row.page_id,
      owner: row.owner_id,
      state: JSON.parse(row.state_json),
      notes: roundNoteRows.all(row.id).map(noteFromRow),
    })
  }

  function readRound(roundId: string): Round | null {
    const row = roundRow.get(roundId)
    return row ? roundFromRow(row) : null
  }

  function stateOf(row: RoundRow): RoundState {
    return RoundState.parse(JSON.parse(row.state_json))
  }

  function move(row: RoundRow, event: RoundEvent, ownerId: string | null): Round | null {
    const next = nextRoundState(stateOf(row), event, at())
    if ("refused" in next) return null
    writeState.run(JSON.stringify(next), ownerId, row.id)
    return readRound(row.id)
  }

  function roundsWhere(where: string, ...params: string[]): RoundRow[] {
    return db
      .query<RoundRow, string[]>(
        `SELECT id, page_id, owner_id, state_json FROM rounds WHERE ${where} ORDER BY ${ROUND_ORDER}`,
      )
      .all(...params)
  }

  // A requeued round is delivered afresh, so an earlier announcement must not hide it from pending,
  // even when the new owner is the old one under the same label.
  function requeue(column: "page_id" | "owner_id", value: string, ownerId: OwnerId): Round[] {
    const forget = db.query("DELETE FROM announcements WHERE round_id = ?")
    return roundsWhere(
      `${column} = ? AND ${stageIn("queued", "announced", "orphaned")}`,
      value,
    ).flatMap((row) => {
      forget.run(row.id)
      const state = stateOf(row)
      // Queued to queued is not an edge: a round still queued only changes hands.
      if (state.stage === "queued") {
        writeState.run(
          JSON.stringify({
            stage: "queued",
            queuedAt: state.queuedAt,
            idempotencyKey: state.idempotencyKey,
            requeuedAt: at(),
          }),
          ownerId,
          row.id,
        )
        return readRound(row.id) ?? []
      }
      return move(row, { to: "queued" }, ownerId) ?? []
    })
  }

  const captureJson = (note: Note) =>
    note.capture === undefined ? null : JSON.stringify(note.capture)

  const stageIn = (...stages: RoundStage[]) =>
    `json_extract(state_json, '$.stage') IN (${stages.map((stage) => `'${stage}'`).join(", ")})`

  const createOrReplayDraft = db.transaction(
    (pageId: PageId, body: DraftBody, { idempotencyKey }: CreateDraftOptions): DraftCreation => {
      const existing = idempotencyKey === undefined ? null : noteByKey.get(pageId, idempotencyKey)
      if (existing) return { note: noteFromRow(existing), created: false }
      const note = Note.parse({
        ...body,
        id: `N${nextSequence(db, "note_seq")}`,
        pageId,
        author: { kind: "user" },
        resolution: { status: "open" },
        createdAt: at(),
      })
      db.query(
        `INSERT INTO notes (id, page_id, round_id, kind, ordinal, author_json, intent, body,
           target_json, anchor_status, capture_json, resolution_json, created_at, idempotency_key)
         VALUES (?1, ?2, NULL, 'draft',
           (SELECT COALESCE(MAX(ordinal), 0) + 1 FROM notes WHERE page_id = ?2 AND kind = 'draft'),
           ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)`,
      ).run(
        note.id,
        pageId,
        JSON.stringify(note.author),
        note.intent,
        note.body,
        JSON.stringify(note.target),
        note.anchorStatus,
        captureJson(note),
        JSON.stringify(note.resolution),
        note.createdAt,
        idempotencyKey ?? null,
      )
      return { note, created: true }
    },
  )

  function createDraft(pageId: PageId, body: DraftBody): Note
  function createDraft(pageId: PageId, body: DraftBody, options: CreateDraftOptions): DraftCreation
  function createDraft(pageId: PageId, body: DraftBody, options?: CreateDraftOptions) {
    // Reserve the write before reading the key so concurrent connections see the winner's note.
    const result = createOrReplayDraft.immediate(pageId, body, options ?? {})
    return options ? result : result.note
  }

  return {
    conversation,
    drafts(pageId) {
      return draftRows.all(pageId).map(noteFromRow)
    },
    createDraft,

    putDraft: db.transaction((pageId: PageId, noteId: NoteId, body: DraftUpdate): Note | null => {
      if (body.anchorOnly === true) {
        const row = db
          .query<NoteRow, [string, string, string]>(
            `UPDATE notes SET anchor_status = ? WHERE id = ? AND page_id = ? AND kind = 'draft'
             RETURNING ${NOTE_COLUMNS}`,
          )
          .get(body.anchorStatus, noteId, pageId)
        return row ? noteFromRow(row) : null
      }
      const existing = draftRow.get(noteId, pageId)
      if (!existing) return null
      const { id, pageId: page, author, resolution, createdAt } = noteFromRow(existing)
      const note = Note.parse({ ...body, id, pageId: page, author, resolution, createdAt })
      db.query(
        `UPDATE notes SET intent = ?, body = ?, target_json = ?, anchor_status = ?, capture_json = ?
         WHERE id = ?`,
      ).run(
        note.intent,
        note.body,
        JSON.stringify(note.target),
        note.anchorStatus,
        captureJson(note),
        note.id,
      )
      return note
    }),

    deleteDraft(pageId, noteId) {
      return (
        db
          .query("DELETE FROM notes WHERE id = ? AND page_id = ? AND kind = 'draft'")
          .run(noteId, pageId).changes > 0
      )
    },

    send: db.transaction((pageId: PageId, request: SendRequest): SendResult => {
      const scopedKey = `${pageId}:${request.idempotencyKey}`
      const known = db
        .query<{ round_id: string }, [string]>(
          "SELECT round_id FROM round_keys WHERE idempotency_key = ?",
        )
        .get(scopedKey)
      const existing = known ? readRound(known.round_id) : null
      if (existing) return { outcome: "accepted", round: existing }

      const pairing = deps.pairing(pageId)
      if (!pairing) return { outcome: "refused", reason: "no-pairing", pairing: null }
      if (request.generation !== pairing.generation) {
        return { outcome: "refused", reason: "stale-generation", pairing }
      }
      const gone = deps.ownerState(pairing.owner).status === "gone"

      const noteIds = [...new Set(request.noteIds)]
      for (const noteId of noteIds) {
        if (!draftRow.get(noteId, pageId)) {
          throw new Error(`Note ${noteId} is not a draft of page ${pageId}`, { cause: "not-found" })
        }
      }

      const roundId = `R${nextSequence(db, "round_seq")}`
      const queuedAt = at()
      const state = RoundState.parse({
        stage: gone ? "orphaned" : "queued",
        queuedAt,
        idempotencyKey: request.idempotencyKey,
        ...(gone && { orphanedAt: queuedAt }),
      })
      db.query(
        "INSERT INTO rounds (id, page_id, owner_id, state_json, created_at) VALUES (?, ?, ?, ?, ?)",
      ).run(roundId, pageId, pairing.owner, JSON.stringify(state), queuedAt)
      db.query("INSERT INTO round_keys (idempotency_key, round_id) VALUES (?, ?)").run(
        scopedKey,
        roundId,
      )
      const toSent = db.query(
        "UPDATE notes SET kind = 'sent', round_id = ?, ordinal = ? WHERE id = ?",
      )
      for (const [index, noteId] of noteIds.entries()) toSent.run(roundId, index + 1, noteId)

      const round = readRound(roundId)
      if (!round) throw new Error(`Round ${roundId} vanished inside its own transaction`)
      return { outcome: "accepted", round }
    }),

    sendNow: db.transaction((pageId: PageId, roundId: RoundId): SendNowResult | null => {
      const round = readRound(roundId)
      if (!round || round.pageId !== pageId) return null
      if (!deps.pairing(pageId)) return { outcome: "refused", reason: "no-pairing", round }
      if (
        round.state.stage === "orphaned" ||
        (round.owner !== null && deps.ownerState(round.owner).status === "gone")
      ) {
        return { outcome: "refused", reason: "session-gone", round }
      }
      if (round.state.stage !== "queued")
        return { outcome: "refused", reason: "not-waiting", round }
      const state = { ...round.state, sendNowAt: round.state.sendNowAt ?? at() }
      writeState.run(JSON.stringify(state), round.owner, round.id)
      return { outcome: "accepted", round: Round.parse({ ...round, state }) }
    }),

    pending(ownerId, label, only) {
      return db
        .query<{ id: string; page_id: string; note_count: number }, [string, string, string]>(
          `SELECT rounds.id, rounds.page_id,
             (SELECT COUNT(*) FROM notes WHERE notes.round_id = rounds.id) AS note_count
           FROM rounds
           WHERE owner_id = ? AND ${stageIn("queued", "announced")}
             ${only === "send-now" ? "AND json_extract(state_json, '$.sendNowAt') IS NOT NULL" : ""}
             AND NOT EXISTS (
               SELECT 1 FROM announcements
               WHERE announcements.owner_id = ? AND announcements.label = ?
                 AND announcements.round_id = rounds.id
             )
           ORDER BY CAST(substr(rounds.id, 2) AS INTEGER)`,
        )
        .all(ownerId, ownerId, label)
        .map((row) =>
          RoundPointer.parse({ roundId: row.id, pageId: row.page_id, noteCount: row.note_count }),
        )
    },

    announce: db.transaction((ownerId: OwnerId, label: string, roundIds: RoundId[]): void => {
      const record = db.query(
        `INSERT INTO announcements (owner_id, label, round_id, at) VALUES (?, ?, ?, ?)
         ON CONFLICT DO NOTHING`,
      )
      const pageGeneration = db.query<{ generation: number }, [string]>(
        "SELECT generation FROM pages WHERE id = ?",
      )
      for (const roundId of roundIds) {
        const row = roundRow.get(roundId)
        if (!row || row.owner_id !== ownerId) continue
        record.run(ownerId, label, roundId, at())
        const page = pageGeneration.get(row.page_id)
        if (stateOf(row).stage !== "queued" || !page) continue
        move(
          row,
          { to: "announced", generation: PairingGeneration.parse(page.generation) },
          ownerId,
        )
      }
    }),

    claim: db.transaction((roundId: RoundId): Round | null => {
      const row = roundRow.get(roundId)
      if (!row) return null
      const round = move(row, { to: "claimed" }, row.owner_id) ?? roundFromRow(row)
      if (round.state.stage === "claimed" && round.owner !== null) {
        conversation.setFocus(round.owner, round.pageId, round.id)
      }
      return round
    }),

    splitNote: db.transaction((noteId: NoteId, texts: string[]) => {
      const row = sentNoteRow.get(noteId)
      if (!row) return null
      const current = NoteResolution.parse(JSON.parse(row.resolution_json))
      if (current.status !== "open") refused(`${noteId} is already closed and cannot be split.`)
      if (current.parts?.some((part) => part.resolution.status !== "open")) {
        refused(`${noteId} already has a closed part and cannot be split again.`)
      }
      const parts = texts.map((text) => ({ text, resolution: { status: "open" as const } }))
      const next = NoteResolution.parse({ status: "open", parts })
      writeResolution.run(JSON.stringify(next), noteId)
      const round = readRound(row.round_id)
      return round ? { round, parts } : null
    }),

    resolveNote: db.transaction(
      (noteId: NoteId, reply: string | null, { part, proof }: ResolutionOptions = {}) => {
        const row = sentNoteRow.get(noteId)
        if (!row) return null
        const current = NoteResolution.parse(JSON.parse(row.resolution_json))
        const parts = "parts" in current ? current.parts : undefined
        let resolution: ClosedResolution
        let next: NoteResolution
        if (part === undefined) {
          if (parts !== undefined) {
            const open = parts.flatMap((entry, index) =>
              entry.resolution.status === "open" ? [index + 1] : [],
            )
            refused(
              `${noteId} is split into ${parts.length} parts; close one with --part. Open: ${open.join(", ") || "none"}.`,
            )
          }
          resolution = closeResolution(noteId, current, reply, proof, at)
          next = resolution
        } else {
          const entry = parts?.[part - 1]
          if (!parts || !entry) refused(`${noteId} has no part ${part}.`)
          resolution = closeResolution(`${noteId} part ${part}`, entry.resolution, reply, proof, at)
          parts[part - 1] = { ...entry, resolution }
          if (current.status === "done") next = { ...current, parts }
          else if (parts.some((entry) => entry.resolution.status === "open")) {
            next = { status: "open", parts }
          } else {
            next = { status: "done", at: resolution.at, parts }
          }
        }
        writeResolution.run(JSON.stringify(next), noteId)
        const round = readRound(row.round_id)
        return round ? { round, resolution } : null
      },
    ),

    round(roundId) {
      return readRound(roundId)
    },

    summaries(filter) {
      const conditions = ["1 = 1"]
      const params: string[] = []
      if (filter.ownerId !== undefined) {
        conditions.push("owner_id = ?")
        params.push(filter.ownerId)
      }
      if (filter.pageId !== undefined) {
        conditions.push("page_id = ?")
        params.push(filter.pageId)
      }
      return roundsWhere(conditions.join(" AND "), ...params).map((row) =>
        summarizeRound(roundFromRow(row)),
      )
    },

    orphanFor: db.transaction((ownerId: OwnerId): Round[] =>
      roundsWhere(`owner_id = ? AND ${stageIn("queued", "announced")}`, ownerId).flatMap(
        (row) => move(row, { to: "orphaned" }, ownerId) ?? [],
      ),
    ),

    requeuePage: db.transaction((pageId: PageId, ownerId: OwnerId): Round[] => {
      conversation.setFocus(ownerId, pageId, null)
      return requeue("page_id", pageId, ownerId)
    }),

    takeOver: db.transaction((from: OwnerId[], to: OwnerId): Round[] => {
      conversation.takeOver(from, to)
      return from.flatMap((ownerId) => {
        const requeued = requeue("owner_id", ownerId, to)
        const claimed = roundsWhere("owner_id = ?", ownerId).flatMap((row) => {
          writeState.run(row.state_json, to, row.id)
          return readRound(row.id) ?? []
        })
        db.query("UPDATE announcements SET owner_id = ? WHERE owner_id = ?").run(to, ownerId)
        return [...requeued, ...claimed]
      })
    }),

    unclaimedCount() {
      return (
        db
          .query<{ count: number }, []>(
            `SELECT COUNT(*) AS count FROM rounds WHERE ${stageIn("queued", "announced")}`,
          )
          .get()?.count ?? 0
      )
    },
  }
}
