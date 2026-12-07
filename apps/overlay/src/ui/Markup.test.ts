import { describe, expect, test } from "bun:test"
import { HelloResult, Note, NoteId } from "@iter8/protocol"
import helloJson from "../../../../packages/protocol/fixtures/HelloResult.json"
import noteJson from "../../../../packages/protocol/fixtures/Note.json"
import { createOverlayModel } from "../model"
import { bindShotNote } from "./Markup"

const parsed = HelloResult.parse(helloJson)
if (parsed.outcome !== "accepted") throw new Error("HelloResult.json must be accepted")
const hello = parsed

const withCapture = Note.parse(noteJson)
const bare = Note.parse(
  Object.fromEntries(Object.entries(noteJson).filter(([key]) => key !== "capture")),
)
const own = NoteId.parse("N51")
const remote = NoteId.parse("N52")

function savedWhileARemoteDraftArrives() {
  const model = createOverlayModel({ hello, now: () => 0 })
  model.openComposer({ target: withCapture.target })
  model.setBody("Mine.")
  model.beginSave()
  model.applyServerMessage({ type: "draft", note: { ...bare, id: own } })
  model.applyServerMessage({ type: "draft", note: { ...bare, id: remote } })
  model.noteSaved({ ...bare, id: own })
  return model
}

describe("binding a just-saved note to its screenshot", () => {
  function setup(model: ReturnType<typeof createOverlayModel>) {
    const held = { noteId: null as NoteId | null }
    const calls: string[] = []
    bindShotNote(
      model,
      held,
      () => calls.push("settle"),
      () => calls.push("finish"),
    )
    return { held, calls }
  }

  test("binds the id the overlay's own create returned, not the newest draft", () => {
    const model = savedWhileARemoteDraftArrives()
    expect(model.drafts.peek().at(-1)?.id).toBe(remote)
    const { held, calls } = setup(model)
    expect(held.noteId).toBe(own)
    expect(calls).toEqual(["settle"])
  })

  test("finishes without settling when no create completed", () => {
    const { held, calls } = setup(createOverlayModel({ hello, now: () => 0 }))
    expect(held.noteId).toBeNull()
    expect(calls).toEqual(["finish"])
  })
})
