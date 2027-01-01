import { expect, test } from "bun:test"
import { Round } from "@iter8/protocol"
import { checkRound } from "./round-check"

const at = "2026-10-09T18:00:00.000Z"
const open = { status: "open" }
const closed = { status: "done", at }
const proven = { ...closed, proof: "/tmp/shot.png" }
const long = `Make the ${"very ".repeat(34)}small title larger. Fix the footer. Align the label.`
const parts = (resolutions: unknown[]) =>
  resolutions.map((resolution, i) => ({ text: `Request ${i + 1}`, resolution }))

function round(notes: Array<[body: string, resolution: unknown]>) {
  return Round.parse({
    id: "R7",
    pageId: "larkspur",
    owner: null,
    state: { stage: "queued", queuedAt: at, idempotencyKey: "send-key-check" },
    notes: notes.map(([body, resolution], i) => ({
      id: `N${i + 1}`,
      pageId: "larkspur",
      author: { kind: "user" },
      intent: "fix",
      body,
      target: {
        kind: "region",
        box: { x: 0, y: 0, width: 20, height: 20 },
        viewport: { width: 800, height: 600, devicePixelRatio: 1 },
      },
      anchorStatus: "anchored",
      createdAt: at,
      resolution,
    })),
  })
}

test("counts the parts of a split note and groups all requests by what is missing", () => {
  expect<unknown>(
    checkRound(
      round([
        ["Two requests.", { ...open, parts: parts([closed, open]) }],
        ["Fix the card.", { status: "answered", at, reply: "It wraps." }],
        [long, proven],
        ["Keep the icon.", open],
        [long, { ...closed, parts: parts([proven, proven]) }],
        [long, open],
      ]),
    ),
  ).toEqual({
    roundId: "R7",
    open: [
      { noteId: "N1", part: 2 },
      { noteId: "N4", part: null },
      { noteId: "N6", part: null },
    ],
    withoutProof: [
      { noteId: "N1", part: 1 },
      { noteId: "N2", part: null },
    ],
    neverSplit: ["N3", "N6"],
  })
})

test("requires 200 trimmed characters and three sentences containing letters", () => {
  const exact = `${"A".repeat(193)}. B. C.`
  expect<unknown>(
    checkRound(
      round([
        [exact, proven],
        [`  ${exact.slice(1)}  `, proven],
        [`${"A".repeat(200)}. B. 123.`, proven],
        [`${"A".repeat(200)}.`, proven],
        ["Fix the title. Move the card. Keep the icon.", proven],
      ]),
    ),
  ).toEqual({ roundId: "R7", open: [], withoutProof: [], neverSplit: ["N1"] })
})
