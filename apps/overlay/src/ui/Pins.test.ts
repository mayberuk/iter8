import { describe, expect, test } from "bun:test"
import { type AnchorStatus, HelloResult, type Note, type NoteId } from "@iter8/protocol"
import helloJson from "../../../../packages/protocol/fixtures/HelloResult.json"
import type { Connection } from "../connection"
import { type AnchorResolution, createOverlayModel } from "../model"
import { createDraftStatusSync } from "./Pins"

const parsed = HelloResult.parse(helloJson)
if (parsed.outcome !== "accepted") throw new Error("HelloResult.json must be accepted")
const hello = parsed

const PATH = "/pricing"
const lost: AnchorResolution = { status: "unanchored", reason: "missing" }
const found: AnchorResolution = { status: "anchored", el: new WeakRef({} as Element) }

function setup() {
  const model = createOverlayModel({ hello, now: () => 0 })
  const calls: { note: Note; status: AnchorStatus }[] = []
  const settle: { resolve(): void; reject(): void }[] = []
  const connection = {
    setDraftAnchor(note: Note, status: AnchorStatus) {
      calls.push({ note, status })
      return new Promise<void>((resolve, reject) =>
        settle.push({ resolve, reject: () => reject(new Error("failed")) }),
      )
    },
  } as unknown as Connection
  const sync = createDraftStatusSync(model, connection, () => PATH)
  const draft = model.drafts.value[0]
  if (!draft) throw new Error("hello must carry a draft")
  const run = (resolution: AnchorResolution) =>
    sync(
      [{ note: model.drafts.value[0] ?? draft, kind: "draft" }],
      new Map<NoteId, AnchorResolution>([[draft.id, resolution]]),
    )
  return { model, calls, settle, run, draft }
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0))

describe("draft anchor status sync", () => {
  test("a status change is sent anchor-only for the cached note, which keeps its comment", async () => {
    const { model, calls, settle, run, draft } = setup()
    run(lost)
    expect(calls).toEqual([{ note: draft, status: "moved" }])
    settle[0]?.resolve()
    await flush()
    const held = model.drafts.value[0]
    expect(held?.anchorStatus).toBe("moved")
    expect({ ...held, anchorStatus: draft.anchorStatus }).toEqual(draft)
  })

  test("an anchor that comes back after a successful update is sent again as anchored", async () => {
    const { calls, settle, run } = setup()
    run(lost)
    settle[0]?.resolve()
    await flush()
    run(found)
    expect(calls.map((call) => call.status)).toEqual(["moved", "anchored"])
  })

  test("a remote edit that lands while the update is in flight survives the update's success", async () => {
    const { model, settle, run, draft } = setup()
    run(lost)
    model.noteUpdated({ ...draft, body: "Edited from another tab." })
    settle[0]?.resolve()
    await flush()
    expect(model.drafts.value[0]).toMatchObject({
      body: "Edited from another tab.",
      anchorStatus: "moved",
    })
  })

  test("an unchanged status sends nothing", () => {
    const { calls, run } = setup()
    run(found)
    expect(calls).toEqual([])
  })

  test("a failure leaves the cached note as it was and the next resolution sends the status again", async () => {
    const { model, calls, settle, run, draft } = setup()
    run(lost)
    settle[0]?.reject()
    await flush()
    expect(model.drafts.value[0]).toEqual(draft)
    run(lost)
    expect(calls.map((call) => call.status)).toEqual(["moved", "moved"])
  })

  test("a resolution while the update is still in flight does not send a second one", () => {
    const { calls, run } = setup()
    run(lost)
    run(lost)
    expect(calls).toHaveLength(1)
  })

  test("a draft open in the composer is left alone", () => {
    const { model, calls, run, draft } = setup()
    model.openComposer({ editing: draft.id })
    run(lost)
    expect(calls).toEqual([])
  })

  test("only drafts are synced", () => {
    const { model, calls, draft } = setup()
    const sync = createDraftStatusSync(
      model,
      {
        setDraftAnchor: (note: Note, status: AnchorStatus) => {
          calls.push({ note, status })
          return Promise.resolve()
        },
      } as unknown as Connection,
      () => PATH,
    )
    sync([{ note: draft, kind: "sent" }], new Map([[draft.id, lost]]))
    expect(calls).toEqual([])
  })
})

describe("draft anchor sync across overlays on different paths", () => {
  const onOtherPath = (note: Note): Note => ({
    ...note,
    capture: note.capture && { ...note.capture, url: "http://larkspur.localhost:3990/checkout" },
  })

  test("a draft captured on another path is not re-anchored", () => {
    const { model, calls, draft } = setup()
    const sync = createDraftStatusSync(
      model,
      {
        setDraftAnchor: (note: Note, status: AnchorStatus) => {
          calls.push({ note, status })
          return Promise.resolve()
        },
      } as unknown as Connection,
      () => "/",
    )
    sync([{ note: draft, kind: "draft" }], new Map([[draft.id, lost]]))
    expect(calls).toEqual([])
  })

  test("two overlays that receive each other's anchor-only updates settle", async () => {
    const stored: Note = { ...onOtherPath(setup().draft), anchorStatus: "moved" }
    const writes: { path: string; status: AnchorStatus }[] = []
    const side = (path: string, found: boolean) => {
      const model = createOverlayModel({ hello, now: () => 0 })
      model.applyServerMessage({ type: "draft", note: stored })
      const peers: (typeof model)[] = []
      const connection = {
        setDraftAnchor(note: Note, status: AnchorStatus) {
          writes.push({ path, status })
          const updated = { ...note, anchorStatus: status }
          for (const peer of [model, ...peers])
            peer.applyServerMessage({ type: "draft", note: updated })
          return Promise.resolve()
        },
      } as unknown as Connection
      const sync = createDraftStatusSync(model, connection, () => path)
      const pass = () => {
        const sources = model.drafts.value.map((note) => ({ note, kind: "draft" as const }))
        sync(sources, new Map(sources.map(({ note }) => [note.id, found ? anchoredHere : lost])))
      }
      return { model, peers, pass }
    }
    const anchoredHere: AnchorResolution = { status: "anchored", el: new WeakRef({} as Element) }
    const browser = side("/checkout", true)
    const preview = side("/", false)
    browser.peers.push(preview.model)
    preview.peers.push(browser.model)
    for (let round = 0; round < 6; round += 1) {
      browser.pass()
      preview.pass()
      await flush()
    }
    expect(writes).toEqual([{ path: "/checkout", status: "anchored" }])
    expect(preview.model.drafts.value[0]?.anchorStatus).toBe(
      browser.model.drafts.value[0]?.anchorStatus,
    )
  })
})
