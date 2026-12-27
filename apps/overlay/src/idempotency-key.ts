import { IdempotencyKey } from "@iter8/protocol"

/** Not `crypto.randomUUID`: a page opened over plain HTTP from another device doesn't have it. */
export function newIdempotencyKey(): IdempotencyKey {
  const bytes = crypto.getRandomValues(new Uint8Array(16))
  return IdempotencyKey.parse(Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join(""))
}
