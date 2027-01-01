import { CLI_SURFACE, type RoundCheck, RoundId, RoundsResult } from "@iter8/protocol"
import { defineCommand } from "citty"
import {
  type CliDeps,
  caller,
  commandArgs,
  connect,
  printResult,
  request,
  runCli,
  textFlag,
} from "../client"

function renderCheck({ roundId, open, withoutProof, neverSplit }: RoundCheck): string {
  const labels = (refs: RoundCheck["open"]) =>
    refs
      .map(({ noteId, part }) => (part === null ? noteId : `${noteId} part ${part}`))
      .join(", ") || "none"
  return [
    `${roundId}: ${open.length} open, ${withoutProof.length} closed without proof, ${neverSplit.length} long ${neverSplit.length === 1 ? "note" : "notes"} never split`,
    `Open: ${labels(open)}`,
    `Closed without proof: ${labels(withoutProof)}`,
    `Long, never split: ${neverSplit.join(", ") || "none"}`,
    "",
  ].join("\n")
}

export const rounds = (deps: CliDeps) =>
  defineCommand({
    meta: { name: "rounds", description: CLI_SURFACE.rounds.summary },
    args: commandArgs("rounds"),
    run: ({ rawArgs }) =>
      runCli(deps, "rounds", rawArgs, async ({ values }) => {
        const checkId = textFlag(values, "check")
        const body = { ...caller(deps, values), check: RoundId.optional().parse(checkId) }
        const client = await connect(deps)
        const result = await (await request(() => client.rounds.$post({ json: body }))).json()
        printResult(deps, "rounds", result, values.json === true, (data) => {
          const { rounds, check } = RoundsResult.parse(data)
          if (check !== undefined) return renderCheck(check)
          return rounds.length
            ? `${rounds.map((round) => `${round.id} ${round.pageId} ${round.stage}`).join("\n")}\n`
            : "No rounds\n"
        })
      }),
  })
