import type { NoteId, NotePart, Round, RoundCheck } from "@iter8/protocol"

const LONG_NOTE_MIN_CHARS = 200
const LONG_NOTE_MIN_SENTENCES = 3
const sentences = new Intl.Segmenter(undefined, { granularity: "sentence" })

export function checkRound(round: Round): RoundCheck {
  const check: RoundCheck = { roundId: round.id, open: [], withoutProof: [], neverSplit: [] }

  function count(noteId: NoteId, part: number | null, resolution: NotePart["resolution"]) {
    if (resolution.status === "open") check.open.push({ noteId, part })
    else if (resolution.proof === undefined) check.withoutProof.push({ noteId, part })
  }

  for (const note of round.notes) {
    const resolution = note.resolution
    if ("parts" in resolution && resolution.parts !== undefined) {
      for (const [index, part] of resolution.parts.entries()) {
        count(note.id, index + 1, part.resolution)
      }
      continue
    }
    count(note.id, null, resolution)
    const body = note.body.trim()
    if (
      body.length >= LONG_NOTE_MIN_CHARS &&
      [...sentences.segment(body)].filter(({ segment }) => /\p{L}/u.test(segment)).length >=
        LONG_NOTE_MIN_SENTENCES
    ) {
      check.neverSplit.push(note.id)
    }
  }
  return check
}
