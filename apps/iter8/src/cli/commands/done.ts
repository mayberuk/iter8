import { existsSync } from "node:fs"
import { resolve } from "node:path"
import { CLI_SURFACE, DoneResult, ExitCode, NoteId, Proof } from "@iter8/protocol"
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

export const done = (deps: CliDeps) =>
  defineCommand({
    meta: { name: "done", description: CLI_SURFACE.done.summary },
    args: commandArgs("done"),
    run: ({ rawArgs }) =>
      runCli(deps, "done", rawArgs, async ({ values, positionals }) => {
        const input = textFlag(values, "proof")
        let proof: string | undefined
        if (input !== undefined) {
          if (/^https?:\/\//.test(input)) {
            proof = Proof.parse(input)
          } else {
            const path = resolve(deps.cwd, input)
            if (!existsSync(path)) {
              throw new Error(`Proof file not found: ${path}`, { cause: ExitCode.notFound })
            }
            proof = Proof.parse(path)
          }
        }
        const part = textFlag(values, "part")
        const body = {
          ...caller(deps, values),
          note: NoteId.parse(positionals[0]),
          reply: textFlag(values, "reply") ?? null,
          part: DoneResult.shape.part.parse(part === undefined ? undefined : Number(part)),
          proof,
        }
        const client = await connect(deps)
        const result = await (await request(() => client.done.$post({ json: body }))).json()
        printResult(deps, "done", result, values.json === true, (data) => {
          const resolved = DoneResult.parse(data)
          const label =
            resolved.part === undefined
              ? resolved.noteId
              : `${resolved.noteId} part ${resolved.part}`
          return `${label} ${resolved.resolution.status}\n`
        })
      }),
  })
