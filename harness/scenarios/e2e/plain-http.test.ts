import { expect, test } from "bun:test"
import { cp } from "node:fs/promises"
import { POINTER_LINE, type RoundId } from "@iter8/protocol"
import { startAgentSession } from "../../rig/agent"
import { launchChromium, newPage } from "../../rig/browser"
import { fixtureDir } from "../../rig/fixtures"
import { SCRATCH_ROOT, scratchDir } from "../../rig/scratch"
import { openThroughProxy } from "../../rig/service"
import { waitFor } from "../../rig/wait"
import { pickAndNote, sendRound, showRound, startBuiltService } from "./steps"

const NOTE_BODY = "Send this from a phone on the same network"

test("a round sends from a page without crypto.randomUUID", async () => {
  const disposers: (() => Promise<unknown>)[] = []
  try {
    const service = await startBuiltService()
    disposers.push(() => service.stop())

    const copy = await scratchDir(`${SCRATCH_ROOT}e2e-plain-http-`)
    disposers.push(copy.dispose)
    await cp(fixtureDir("static"), copy.path, { recursive: true })

    const browser = await launchChromium()
    disposers.push(() => browser.close())

    const session = await startAgentSession(service)
    disposers.push(() => session.exit())

    const opened = await newPage(browser)
    disposers.push(opened.close)
    const { page } = opened
    // Browsers leave randomUUID out of a page served over plain HTTP from a non-loopback address.
    await page.addInitScript(() => {
      Reflect.deleteProperty(Crypto.prototype, "randomUUID")
    })
    await openThroughProxy(service, page, copy.path, { session })
    expect(await page.evaluate(() => typeof crypto.randomUUID)).toBe("undefined")

    await pickAndNote(page, page.locator('[data-source-target="card"]'), {
      intent: "change",
      body: NOTE_BODY,
    })
    await sendRound(page)

    const woken = await waitFor(
      "the paired session to be woken by the round",
      async () => session.events.flatMap((e) => (e.event === "woken" ? [e] : []))[0] ?? null,
      { timeoutMs: 15_000 },
    )
    const id = POINTER_LINE.exec(woken.lines[0] ?? "")?.groups?.id
    if (id === undefined) throw new Error(`not a pointer line: ${woken.lines[0]}`)
    const shown = await showRound(session, id as RoundId)
    expect(shown.notes.map((note) => note.authored.body)).toEqual([NOTE_BODY])
  } finally {
    for (const dispose of disposers.reverse()) await dispose()
  }
}, 120_000)
