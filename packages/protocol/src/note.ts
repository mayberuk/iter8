import { z } from "zod"
import { AnchorStatus, NoteTarget } from "./anchor"
import { Capture } from "./capture"
import { NoteId, OwnerId, PageId } from "./ids"
import { Pairing } from "./pairing"

export const Intent = z.enum(["fix", "change", "question", "keep"])
export type Intent = z.infer<typeof Intent>

export const AgentAuthor = z.object({
  kind: z.literal("agent"),
  owner: OwnerId,
  name: z.string().min(1),
  agent: Pairing.shape.agent,
})
export type AgentAuthor = z.infer<typeof AgentAuthor>

export const NoteAuthor = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("user") }),
  AgentAuthor,
])
export type NoteAuthor = z.infer<typeof NoteAuthor>

export const Proof = z
  .string()
  .max(2000)
  .regex(/^(https?:\/\/\S+|\/.+)$/)
export type Proof = z.infer<typeof Proof>

export const PartText = z
  .string()
  .max(500)
  .regex(/^[^\r\n]*\S[^\r\n]*$/)
export type PartText = z.infer<typeof PartText>

const Open = z.object({ status: z.literal("open") })
const Done = z.object({ status: z.literal("done"), at: z.iso.datetime(), proof: Proof.optional() })
const Answered = z.object({
  status: z.literal("answered"),
  reply: z.string().min(1),
  at: z.iso.datetime(),
  proof: Proof.optional(),
})

export const NotePart = z.object({
  text: PartText,
  resolution: z.discriminatedUnion("status", [Open, Done, Answered]),
})
export type NotePart = z.infer<typeof NotePart>

const parts = z.array(NotePart).min(2).optional()

export const NoteResolution = z.discriminatedUnion("status", [
  Open.extend({ parts }),
  Done.extend({ parts }),
  Answered,
])
export type NoteResolution = z.infer<typeof NoteResolution>

export const ClosedResolution = z.discriminatedUnion("status", [Done, Answered])
export type ClosedResolution = z.infer<typeof ClosedResolution>

/** Authored fields and the {@link Capture} subtree share no key, so the two cannot be mixed. */
export const Note = z.object({
  id: NoteId,
  pageId: PageId,
  author: NoteAuthor,
  intent: Intent,
  body: z.string(),
  target: NoteTarget,
  anchorStatus: AnchorStatus,
  createdAt: z.iso.datetime(),
  /** Absent on an agent's note. */
  capture: Capture.optional(),
  resolution: NoteResolution,
})
export type Note = z.infer<typeof Note>
