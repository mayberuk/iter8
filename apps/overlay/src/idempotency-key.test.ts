import { afterEach, beforeEach, expect, test } from "bun:test"
import { IdempotencyKey } from "@iter8/protocol"
import { newIdempotencyKey } from "./idempotency-key"

beforeEach(() => {
  Object.defineProperty(crypto, "randomUUID", { value: undefined, configurable: true })
})

afterEach(() => {
  Reflect.deleteProperty(crypto, "randomUUID")
})

test("a new key is valid and unique without crypto.randomUUID", () => {
  expect(crypto.randomUUID).toBeUndefined()
  const keys = Array.from({ length: 100 }, newIdempotencyKey)
  for (const key of keys) expect(IdempotencyKey.safeParse(key).success).toBe(true)
  expect(new Set(keys).size).toBe(keys.length)
})
