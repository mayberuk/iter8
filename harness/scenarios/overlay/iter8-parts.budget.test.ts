import { afterAll, beforeAll, expect, test } from "bun:test"
import { Note, OVERLAY_ROUTES, Pairing } from "@iter8/protocol"
import type { Browser, Page } from "playwright"
import iter8NoteJson from "../../../packages/protocol/fixtures/Note.iter8.json"
import pairingJson from "../../../packages/protocol/fixtures/Pairing.json"
import { launchChromium, newPage } from "../../rig/browser"
import { buildFixture, HEAVY_PAGE } from "../../rig/fixtures"
import { lateFrames, startFrameProbe } from "../../rig/frames"
import { startLongTaskProbe } from "../../rig/long-task"
import {
  buildReleasedOverlay,
  expectNoMoreLateFrames,
  expectNoSlowerThanReleased,
  type Judged,
  type Metrics,
  type ReleasedOverlay,
} from "../../rig/released"
import type { Scratch } from "../../rig/scratch"
import { calibrateThrottle, throttleCpu } from "../../rig/throttle"
import { waitFor } from "../../rig/wait"
import { buildOverlay, openOverlay } from "./support"

const TASK_BUDGET_MS = 50
const PASSES = 4
const STEPS_PER_PASS = 60
// How far above the last release's median each 4x metric may be; the other metrics are only logged.
const THROTTLED_JUDGED: Judged[] = [
  { metric: "sweep.elapsedMs", margin: 0.25 },
  { metric: "sweep.totalLongTaskMs", margin: 0.25 },
  { metric: "sweep.late", margin: 0.25 },
  { metric: "pick.longestMs", margin: 0.25 },
  { metric: "pick.totalLongTaskMs", margin: 0.25 },
]
const TICKER_CELL = "Row 5941, cell 2,"
const PREFS = {
  theme: "light",
  dock: "br",
  collapsed: false,
  pinsVisible: true,
  coachDone: true,
} as const
const DRAFTS = ["One", "Two", "Three", "Four"].map((word, index) =>
  Note.parse({
    ...iter8NoteJson,
    id: `N${50 + index}`,
    pageId: "mockpage",
    body: `${word} note about the ring`,
    capture: undefined,
  }),
)

let browser: Browser
let overlayBuild: Scratch
let heavy: Scratch
let released: ReleasedOverlay
let throttledRate = 1
let framePeriodMs = 0

beforeAll(async () => {
  browser = await launchChromium()
  overlayBuild = await buildOverlay()
  released = await buildReleasedOverlay()
  heavy = await buildFixture("vite-react")
  throttledRate = (await calibrateThrottle(browser)).rate
  framePeriodMs = await idleFramePeriod()
}, 600_000)

afterAll(async () => {
  await browser?.close()
  await overlayBuild?.dispose()
  await heavy?.dispose()
  await released?.dispose()
})

type Window = {
  late: number
  frames: number
  worstFrameMs: number
  longestMs: number
  count: number
  totalMs: number
  elapsedMs: number
  intervals: number[]
}

async function measure(page: Page, during: () => Promise<void>): Promise<Window> {
  const frames = await startFrameProbe(page)
  const tasks = await startLongTaskProbe(page)
  await during()
  const { longestMs, count, tasks: durations } = await tasks.stop()
  const { late, intervals, worstMs, elapsedMs } = await frames.stop()
  return {
    late,
    frames: intervals.length,
    worstFrameMs: worstMs,
    longestMs,
    count,
    totalMs: durations.reduce((sum, duration) => sum + duration, 0),
    elapsedMs,
    intervals,
  }
}

async function waitPageMs(page: Page, ms: number): Promise<void> {
  const started = await page.evaluate(() => performance.now())
  await waitFor(
    `${Math.round(ms)} ms of page time`,
    () =>
      page.evaluate(({ started, ms }) => (performance.now() - started >= ms ? true : null), {
        started,
        ms,
      }),
    { timeoutMs: ms + 30_000, everyMs: 100 },
  )
}

async function showTickerCell(page: Page) {
  const cell = page.locator("td").filter({ hasText: TICKER_CELL })
  await waitFor(
    "the ticking rows to render",
    async () => ((await cell.isVisible().catch(() => false)) ? true : null),
    { timeoutMs: 30_000 },
  )
  await cell.scrollIntoViewIfNeeded()
}

// One period for both builds: a build that slows every frame would raise its own.
async function idleFramePeriod(): Promise<number> {
  const { page, close } = await newPage(browser)
  try {
    const frames = await startFrameProbe(page)
    await waitPageMs(page, 1_000)
    return (await frames.stop()).vsyncMs
  } finally {
    await close()
  }
}

function throttledMetrics(windows: Record<string, Window>): Metrics {
  return Object.fromEntries(
    Object.entries(windows).flatMap(([name, w]) => {
      if (w.intervals.length === 0) throw new Error(`the ${name} window has no frames`)
      return [
        [`${name}.late`, lateFrames(w.intervals, framePeriodMs)],
        [`${name}.longestMs`, w.longestMs],
        [`${name}.totalLongTaskMs`, w.totalMs],
        [`${name}.elapsedMs`, w.elapsedMs],
      ]
    }),
  )
}

const describeWindow = (name: string, w: Window) =>
  `${name}: longest task ${w.longestMs.toFixed(1)} ms, ${w.count} over 50 ms, ${w.late} late of ${w.frames} frames (worst ${w.worstFrameMs.toFixed(1)} ms) in ${Math.round(w.elapsedMs)} ms`

function sweepPath(grid: { left: number; top: number; right: number; bottom: number }) {
  const corners = {
    tl: { x: grid.left, y: grid.top },
    tr: { x: grid.right, y: grid.top },
    bl: { x: grid.left, y: grid.bottom },
    br: { x: grid.right, y: grid.bottom },
  }
  const passes = [
    [corners.tl, corners.br],
    [corners.tr, corners.bl],
    [corners.bl, corners.tr],
    [corners.br, corners.tl],
  ] as const
  return passes.flatMap(([from, to]) =>
    Array.from({ length: STEPS_PER_PASS }, (_, index) => {
      const at = (index + 1) / STEPS_PER_PASS
      return { x: from.x + (to.x - from.x) * at, y: from.y + (to.y - from.y) * at }
    }),
  )
}

const SPEEDS = [
  { name: "normal speed", rate: () => 1 },
  { name: "the calibrated 4x CPU throttle", rate: () => throttledRate },
]

async function run(overlayDir: string, rate: number) {
  const o = await openOverlay({
    overlayDir,
    folder: heavy.path,
    path: HEAVY_PAGE,
    mock: {
      prefs: PREFS,
      pairing: Pairing.parse(pairingJson),
      pageState: { drafts: DRAFTS, rounds: [], agentNotes: [] },
    },
    browser,
  })
  let sweep: Window
  let still: Window | undefined
  let pick: Window
  try {
    await showTickerCell(o.page)
    await o.overlay.getByRole("button", { name: "Open round sheet" }).click()
    const sheet = o.overlay.locator("[data-iter8-part='sheet']")
    await waitFor("the round sheet", async () => ((await sheet.isVisible()) ? true : null))
    const box = await sheet.boundingBox()
    if (!box) throw new Error("the sheet has no box")
    const grid = {
      left: box.x + 8,
      top: box.y + 8,
      right: box.x + box.width - 8,
      bottom: box.y + box.height - 8,
    }
    const path = sweepPath(grid)
    expect(path).toHaveLength(PASSES * STEPS_PER_PASS)

    await o.page.keyboard.press("c")
    const pickButton = o.overlay.getByRole("button", { name: "Pick element" })
    await waitFor("pick mode", async () =>
      (await pickButton.getAttribute("aria-pressed")) === "true" ? true : null,
    )
    await o.page.keyboard.down("Alt")
    await o.page.mouse.move(grid.left, grid.top)

    const header = await o.overlay.locator("[data-iter8-part='sheet.header']").boundingBox()
    if (!header) throw new Error("the sheet header has no box")
    const uploads = () =>
      o.mock
        .requests()
        .filter((r) => r.method === "POST" && r.path === OVERLAY_ROUTES.uploadScreenshot.path)
        .length

    const throttle = rate === 1 ? null : await throttleCpu(o.page, rate)
    try {
      sweep = await measure(o.page, async () => {
        for (const point of path) await o.page.mouse.move(point.x, point.y)
      })
      if (rate === 1) still = await measure(o.page, () => waitPageMs(o.page, sweep.elapsedMs))
      pick = await measure(o.page, async () => {
        await o.page.mouse.click(header.x + header.width / 2, header.y + header.height / 2)
        await waitFor(
          "the part's screenshot to upload",
          async () => (uploads() > 0 ? true : null),
          {
            timeoutMs: 60_000,
            everyMs: 100,
          },
        )
      })
    } finally {
      await throttle?.restore()
    }
    expect(o.errors).toEqual([])
  } finally {
    await o.close()
  }
  return { sweep, still, pick }
}

for (const speed of SPEEDS) {
  test(`hovering and picking overlay parts with the modifier held stay within their frame and task budgets at ${speed.name}`, async () => {
    const rate = speed.rate()
    if (rate !== 1) {
      await expectNoSlowerThanReleased(
        released,
        overlayBuild.path,
        async (dir) => {
          const { sweep, pick } = await run(dir, rate)
          return throttledMetrics({ sweep, pick })
        },
        THROTTLED_JUDGED,
      )
      return
    }

    const { sweep, still, pick } = await run(overlayBuild.path, rate)
    if (!still) throw new Error("the pointer-still window did not run")
    const summary = `${describeWindow("sweep", sweep)}; ${describeWindow("pointer still", still)}; ${describeWindow("pick", pick)}; rate ${rate.toFixed(2)}`
    await expectNoMoreLateFrames(released, overlayBuild.path, async (dir) => {
      const windows = await run(dir, rate)
      return { sweep: windows.sweep.intervals, pick: windows.pick.intervals }
    })
    expect(
      sweep.longestMs,
      `sweep longest task bound ${TASK_BUDGET_MS} ms. ${summary}`,
    ).toBeLessThanOrEqual(TASK_BUDGET_MS)
    expect(
      pick.longestMs,
      `pick longest task bound ${TASK_BUDGET_MS} ms. ${summary}`,
    ).toBeLessThanOrEqual(TASK_BUDGET_MS)
  }, 900_000)
}
