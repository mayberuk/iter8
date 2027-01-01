import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test"
import { OVERLAY_ROUTES, Pairing, Round } from "@iter8/protocol"
import type { Browser, Locator } from "playwright"
import pairingJson from "../../../packages/protocol/fixtures/Pairing.json"
import roundJson from "../../../packages/protocol/fixtures/Round.json"
import { launchChromium } from "../../rig/browser"
import { fixtureDir } from "../../rig/fixtures"
import type { Scratch } from "../../rig/scratch"
import { waitFor } from "../../rig/wait"
import { buildOverlay, openOverlay } from "./support"

const LINK = "https://example.com/pulls/7"
const ANSWER_LINK = "http://example.com/logs/build"
const PART_PATH = `/tmp/${"averylongfoldername".repeat(8)}/shot.png`
const NOTE_PATH = "/tmp/shot.png"
const AT = "2026-10-09T18:45:00.000Z"
const LONG_TEXT = `Make the ${"extraordinarily".repeat(12)} title larger.`

const OPEN_PART = { text: LONG_TEXT, resolution: { status: "open" } }
const LINKED_PART = {
  text: "Keep the price on one line.",
  resolution: { status: "done", at: AT, proof: LINK },
}
const ANSWERED_PART = {
  text: "Say why the band stacks.",
  resolution: { status: "answered", reply: "It stacks below 640px.", at: AT, proof: PART_PATH },
}

const UNPROVEN_PART = { text: "Round the corners.", resolution: { status: "done", at: AT } }

const [fixtureNote] = roundJson.notes
const note = (id: string, body: string, resolution: object) => ({
  ...fixtureNote,
  id,
  pageId: "mockpage",
  body,
  resolution,
})
const roundOf = (split: object) =>
  Round.parse({
    ...roundJson,
    pageId: "mockpage",
    notes: [
      note("N12", "Make the title larger and fix the price.", split),
      note("N13", "Tighten the footer.", { status: "done", at: AT, proof: NOTE_PATH }),
      note("N14", "Does the build pass?", {
        status: "answered",
        reply: "It passes.",
        at: AT,
        proof: ANSWER_LINK,
      }),
      note("N15", "Is the logo final?", { status: "answered", reply: "It is.", at: AT }),
      note("N16", "Center the heading.", { status: "done", at: AT }),
      note("N17", "Widen the sidebar.", { status: "open" }),
    ],
  })

const ROUND = roundOf({
  status: "open",
  parts: [OPEN_PART, LINKED_PART, ANSWERED_PART, UNPROVEN_PART],
})
const QUEUED = Round.parse({
  ...ROUND,
  state: { stage: "queued", queuedAt: AT, idempotencyKey: "send-parts" },
})
const CLOSED = roundOf({
  status: "done",
  at: AT,
  parts: [
    { ...OPEN_PART, resolution: { status: "done", at: AT, proof: NOTE_PATH } },
    LINKED_PART,
    ANSWERED_PART,
    UNPROVEN_PART,
  ],
})

let browser: Browser
let overlayBuild: Scratch
let opened: Awaited<ReturnType<typeof openOverlay>> | null = null

beforeAll(async () => {
  browser = await launchChromium()
  overlayBuild = await buildOverlay()
})

afterEach(async () => {
  await opened?.close()
  opened = null
})

afterAll(async () => {
  await browser?.close()
  await overlayBuild?.dispose()
})

async function until(label: string, check: () => Promise<boolean> | boolean) {
  await waitFor(label, async () => ((await check()) ? true : null), { timeoutMs: 5000 })
}

async function openHistory(width: number, round: Round = ROUND) {
  opened = await openOverlay({
    overlayDir: overlayBuild.path,
    folder: fixtureDir("static"),
    mock: {
      pairing: Pairing.parse(pairingJson),
      pageState: { drafts: [], rounds: [round], agentNotes: [] },
    },
    browser,
  })
  const o = opened
  await o.page.setViewportSize({ width, height: 844 })
  await o.overlay.getByRole("button", { name: "Open round sheet" }).click()
  const sheet = o.overlay.getByRole("complementary", { name: "Round sheet" })
  await sheet.getByRole("tab", { name: /^History/ }).click()
  const article = (id: string) => sheet.locator(`#hn-R12-${id}`)
  await until("the split note", () => article("N12").isVisible())
  return { ...o, sheet, article }
}

const rowsOf = (article: Locator) =>
  article.getByRole("list", { name: "Parts" }).getByRole("listitem")

const blocksOf = (article: Locator) =>
  article.locator(".body > *").evaluateAll((els) => els.map((el) => el.classList[0]))

const scrollsSideways = (element: Locator) =>
  element.evaluate((el) => el.scrollWidth > el.clientWidth)

/** True when every line box of the element's text lies inside the note, so nothing is clipped. */
const textInside = (element: Locator) =>
  element.evaluate((el) => {
    const note = el.closest("article")?.getBoundingClientRect()
    const range = document.createRange()
    range.selectNodeContents(el)
    const lines = [...range.getClientRects()]
    return (
      note !== undefined &&
      lines.length > 0 &&
      getComputedStyle(el).textOverflow !== "ellipsis" &&
      el.scrollWidth <= el.clientWidth &&
      lines.every((line) => line.left >= note.left && line.right <= note.right)
    )
  })

describe("round sheet: parts and proof", () => {
  for (const width of [1280, 390]) {
    test(`a split note lists its parts and proofs inside the note at ${width}px`, async () => {
      const o = await openHistory(width)
      const split = o.article("N12")
      const rows = rowsOf(split)

      expect(await blocksOf(split)).toEqual(["hl1", "q", "parts-of", "prov", "when", "row2"])
      expect(await rows.count()).toBe(4)
      const facts = await rows.evaluateAll((els) =>
        els.map((el) => ({
          number: el.querySelector(".pn")?.textContent,
          text: el.querySelector(".pt")?.textContent,
          state: el.querySelector('[role="status"]')?.getAttribute("aria-label"),
          reply: el.querySelector(".pr p")?.textContent ?? null,
          proof: el.querySelector(".proof")?.textContent ?? null,
        })),
      )
      expect(facts).toEqual([
        { number: "1", text: LONG_TEXT, state: "working", reply: null, proof: null },
        {
          number: "2",
          text: LINKED_PART.text,
          state: "done",
          reply: null,
          proof: `Proof: ${LINK}`,
        },
        {
          number: "3",
          text: ANSWERED_PART.text,
          state: "answered",
          reply: "It stacks below 640px.",
          proof: `Proof: ${PART_PATH}`,
        },
        { number: "4", text: UNPROVEN_PART.text, state: "done", reply: null, proof: null },
      ])

      const link = rows.nth(1).getByRole("link", { name: LINK })
      expect(await link.getAttribute("href")).toBe(LINK)
      expect(await link.getAttribute("target")).toBe("_blank")
      expect(await link.getAttribute("rel")).toBe("noopener noreferrer")

      const path = rows.nth(2).locator(".proof .path")
      expect(await path.textContent()).toBe(PART_PATH)
      expect(await rows.nth(2).getByRole("link").count()).toBe(0)
      expect(await path.evaluate((el) => getComputedStyle(el).fontFamily)).toContain(
        "JetBrains Mono",
      )

      for (const element of [rows.nth(0).locator(".pt"), rows.nth(2).locator(".proof")])
        expect(await textInside(element)).toBe(true)
      expect(await scrollsSideways(split)).toBe(false)
      expect(await scrollsSideways(o.sheet.locator(".sh-b"))).toBe(false)
      expect(await scrollsSideways(o.sheet)).toBe(false)

      const noted = o.article("N13")
      expect(await blocksOf(noted)).toEqual(["hl1", "q", "proof", "prov", "when", "row2"])
      expect(await noted.locator(".proof").textContent()).toBe(`Proof: ${NOTE_PATH}`)
      expect(await noted.getByRole("link").count()).toBe(0)

      const answered = o.article("N14")
      expect(await blocksOf(answered)).toEqual([
        "hl1",
        "q",
        "reply",
        "proof",
        "prov",
        "when",
        "row2",
      ])
      expect(await answered.getByRole("link", { name: ANSWER_LINK }).getAttribute("href")).toBe(
        ANSWER_LINK,
      )

      expect(await blocksOf(o.article("N15"))).toEqual([
        "hl1",
        "q",
        "reply",
        "prov",
        "when",
        "row2",
      ])
      expect(await blocksOf(o.article("N16"))).toEqual(["hl1", "q", "prov", "when", "row2"])
      expect(await blocksOf(o.article("N17"))).toEqual(["hl1", "q", "prov", "when", "row2"])
    }, 30_000)
  }

  test("parts stay while the service is unreachable, and a part closed after the reconnect shows without a reload", async () => {
    const o = await openHistory(1280, QUEUED)
    const first = rowsOf(o.article("N12")).nth(0)
    expect(await first.getByRole("status", { name: "queued", exact: true }).count()).toBe(1)
    let release: () => void = () => {}
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    let held = 0
    await o.page.route(`**${OVERLAY_ROUTES.hello.path}`, async (route) => {
      held += 1
      await gate
      await route.continue()
    })
    await o.page.evaluate(() => Object.assign(window, { notReloaded: true }))

    try {
      o.mock.dropSockets()
      await until("the reconnect to be held", () => held === 1)
      expect(await rowsOf(o.article("N12")).count()).toBe(4)
      expect(await first.locator(".pt").textContent()).toBe(LONG_TEXT)
    } finally {
      release()
    }

    // A pushed message reaches only an open socket, so push until its effect shows.
    await until("the closed part", async () => {
      o.mock.push({ type: "round", round: CLOSED })
      return (await first.getByRole("status", { name: "done", exact: true }).count()) === 1
    })
    expect(await first.locator(".proof").textContent()).toBe(`Proof: ${NOTE_PATH}`)
    expect(await first.getByRole("status", { name: "queued", exact: true }).count()).toBe(0)
    expect(await o.page.evaluate(() => "notReloaded" in window)).toBe(true)
  }, 30_000)
})
