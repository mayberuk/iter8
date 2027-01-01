import { CLI_SURFACE, ExitCode, NoteId, PartText, SplitResult } from "@iter8/protocol"
import { defineCommand } from "citty"
import { type CliDeps, caller, commandArgs, connect, printResult, request, runCli } from "../client"

export const split = (deps: CliDeps) =>
  defineCommand({
    meta: { name: "split", description: CLI_SURFACE.split.summary },
    args: commandArgs("split"),
    run: ({ rawArgs }) =>
      runCli(deps, "split", rawArgs, async ({ values, positionals: [note, ...requests] }) => {
        if (requests.length < 2) {
          throw new Error("Split requires at least two requests", { cause: ExitCode.usage })
        }
        const body = {
          ...caller(deps, values),
          note: NoteId.parse(note),
          requests: requests.map((text) => PartText.parse(text)),
        }
        const client = await connect(deps)
        const result = await (await request(() => client.split.$post({ json: body }))).json()
        printResult(deps, "split", result, values.json === true, (data) => {
          const { noteId, parts } = SplitResult.parse(data)
          return `${[noteId, ...parts.map(({ text }, i) => `${i + 1}. ${text}`)].join("\n")}\n`
        })
      }),
  })
