import { expect, test } from "bun:test"
import { slowerMetrics } from "./released"

const runs = (...values: number[]) => values.map((ms) => ({ ms }))
const judged = [{ metric: "ms", margin: 0.25 }]

test("a metric is slower only when its median is more than the margin above the released median", () => {
  const released = runs(90, 100, 400)
  expect(slowerMetrics(released, runs(20, 125, 500), judged)).toEqual([])
  expect(slowerMetrics(released, runs(20, 126, 126), judged)).toEqual(["ms"])
})

test("a judged metric that a run did not record is an error, not a pass", () => {
  expect(() => slowerMetrics(runs(1), [{}], judged)).toThrow("no metric ms")
})
