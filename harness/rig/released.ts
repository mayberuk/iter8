import { loadavg } from "node:os"
import { join } from "node:path"
import { lateFrames, summarizeFrames } from "./frames"
import { SCRATCH_ROOT, type Scratch, scratchDir } from "./scratch"

const REPO = Bun.fileURLToPath(new URL("../../", import.meta.url))
// Three builds have six orders; six rounds run each once.
const ROUNDS = 6
// Also the most the two old-build series may differ.
const LATE_MARGIN = 2
// One throttled run swings by more than 2× on an unchanged build, so each build is judged by its median.
const THROTTLED_ROUNDS = 9

async function run(cmd: string[], cwd: string): Promise<string> {
  const child = Bun.spawn(cmd, { cwd, stdout: "pipe", stderr: "pipe" })
  const [out, err, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  if (code !== 0) throw new Error(`${cmd.join(" ")} exited ${code}:\n${out}${err}`)
  return out
}

async function lastReleaseTag(): Promise<string> {
  const tags = await run(
    ["git", "tag", "--merged", "HEAD", "--no-contains", "HEAD", "--sort=-v:refname", "-l", "v*"],
    REPO,
  )
  const tag = tags.split("\n").find((name) => name !== "" && !name.includes("-"))
  if (!tag) throw new Error("no release tag before HEAD")
  return tag
}

export type ReleasedOverlay = Scratch & { ref: string; overlayDir: string }

/** Builds the overlay of the last release tag before HEAD, or of `ITER8_BASELINE`, with its own dependencies. */
export async function buildReleasedOverlay(): Promise<ReleasedOverlay> {
  const ref = process.env.ITER8_BASELINE ?? (await lastReleaseTag())
  const root = await scratchDir(`${SCRATCH_ROOT}released-`)
  try {
    const archive = join(root.path, "source.tar")
    await run(["git", "archive", `--output=${archive}`, ref], REPO)
    await run(["tar", "-xf", archive], root.path)
    await run(
      [
        "bun",
        "install",
        "--frozen-lockfile",
        "--ignore-scripts",
        "--filter",
        ".",
        "--filter",
        "./packages/*",
      ],
      root.path,
    )
    await run(["bun", "scripts/build.ts", "overlay"], root.path)
  } catch (error) {
    await root.dispose()
    throw error
  }
  return { ...root, ref, overlayDir: join(root.path, "dist/overlay") }
}

/** Frame intervals of each measured window of one run, keyed by window name. */
export type Intervals = Record<string, number[]>

const median = (values: number[]) => {
  const sorted = values.toSorted((a, b) => a - b)
  return ((sorted[(sorted.length - 1) >> 1] ?? 0) + (sorted[sorted.length >> 1] ?? 0)) / 2
}

/**
 * Runs the released build, a second series of it (the control) and the current build in rotating
 * order, and fails when the current build's median late frames exceed the released one's by more
 * than the margin. When the two released series differ by more than that, the machine is too busy
 * to judge and the failure says so.
 */
export async function expectNoMoreLateFrames(
  released: ReleasedOverlay,
  currentDir: string,
  measure: (overlayDir: string) => Promise<Intervals>,
): Promise<void> {
  const builds = [
    { name: released.ref, dir: released.overlayDir, runs: [] as Intervals[] },
    { name: `${released.ref} control`, dir: released.overlayDir, runs: [] as Intervals[] },
    { name: "current", dir: currentDir, runs: [] as Intervals[] },
  ]
  const loads: number[] = []
  for (let round = 0; round < ROUNDS; round++) {
    const order = builds.map((_, i) => builds[(i + round) % builds.length] as (typeof builds)[0])
    if (round % 2) order.reverse()
    for (const build of order) {
      loads.push(loadavg()[0] ?? 0)
      try {
        build.runs.push(await measure(build.dir))
      } catch (cause) {
        throw new Error(`round ${round + 1}, ${build.name}: ${cause}`, { cause })
      }
    }
  }

  const all = builds.flatMap((build) => build.runs.flatMap((r) => Object.values(r)))
  if (all.some((intervals) => intervals.length === 0)) throw new Error("a window has no frames")
  // One frame period from all runs together: a build that slows each frame would raise its own, and
  // a short window's can be one stray interval.
  const vsyncMs = summarizeFrames(all.flat(), 0).vsyncMs
  const lines = [
    `frame period ${vsyncMs.toFixed(1)} ms, 1-minute load ${Math.min(...loads).toFixed(0)}-${Math.max(...loads).toFixed(0)}`,
  ]
  const slower: string[] = []
  const noisy: string[] = []
  for (const window of Object.keys(builds[0]?.runs[0] ?? {})) {
    const [old, control, current] = builds.map((build) => {
      const late = build.runs.map((r) => {
        const intervals = r[window]
        if (!intervals) throw new Error(`${build.name} has no window ${window}`)
        return lateFrames(intervals, vsyncMs)
      })
      lines.push(`${window} ${build.name}: median ${median(late)} late (${late.join(", ")})`)
      return median(late)
    }) as [number, number, number]
    if (Math.abs(control - old) > LATE_MARGIN) noisy.push(window)
    else if (current - old > LATE_MARGIN) slower.push(window)
  }
  const report = lines.join("\n")
  console.info(report)
  if (slower.length > 0) {
    throw new Error(`FAIL: ${slower.join(", ")} has more late frames than released\n${report}`)
  }
  if (noisy.length > 0) {
    throw new Error(
      `NOT JUDGED: machine too busy, the two ${released.ref} series differ by more than ${LATE_MARGIN} in ${noisy.join(", ")}. Run again on a quieter machine.\n${report}`,
    )
  }
}

/** One run's named measurements, all "lower is better". */
export type Metrics = Record<string, number>

export type Judged = { metric: string; margin: number }

function medianOf(runs: Metrics[], metric: string): number {
  return median(
    runs.map((run) => {
      const value = run[metric]
      if (value === undefined) throw new Error(`a run has no metric ${metric}`)
      return value
    }),
  )
}

/** The judged metrics whose current median exceeds the released median × (1 + margin). */
export function slowerMetrics(released: Metrics[], current: Metrics[], judged: Judged[]): string[] {
  return judged
    .filter(
      ({ metric, margin }) => medianOf(current, metric) > medianOf(released, metric) * (1 + margin),
    )
    .map(({ metric }) => metric)
}

/**
 * Runs the released and current builds alternately, flipping the order each round, logs one
 * `SAMPLE` line per metric and fails when a judged metric is slower than released.
 */
export async function expectNoSlowerThanReleased(
  released: ReleasedOverlay,
  currentDir: string,
  measure: (overlayDir: string) => Promise<Metrics>,
  judged: Judged[],
): Promise<void> {
  const old = { name: released.ref, dir: released.overlayDir, runs: [] as Metrics[] }
  const current = { name: "current", dir: currentDir, runs: [] as Metrics[] }
  const loads: number[] = []
  for (let round = 0; round < THROTTLED_ROUNDS; round++) {
    for (const build of round % 2 ? [current, old] : [old, current]) {
      loads.push(loadavg()[0] ?? 0)
      try {
        build.runs.push(await measure(build.dir))
      } catch (cause) {
        throw new Error(`round ${round + 1}, ${build.name}: ${cause}`, { cause })
      }
    }
  }

  console.info(`1-minute load ${Math.min(...loads).toFixed(0)}-${Math.max(...loads).toFixed(0)}`)
  const values = (runs: Metrics[], metric: string) =>
    runs.map((run) => run[metric]?.toFixed(1)).join(",")
  const lines = Object.keys(old.runs[0] ?? {}).map(
    (metric) =>
      `SAMPLE metric=${metric} ref=${released.ref} released=${values(old.runs, metric)} current=${values(current.runs, metric)} releasedMedian=${medianOf(old.runs, metric).toFixed(1)} currentMedian=${medianOf(current.runs, metric).toFixed(1)}`,
  )
  for (const line of lines) console.info(line)
  const slower = slowerMetrics(old.runs, current.runs, judged)
  if (slower.length > 0) {
    throw new Error(
      `FAIL: ${slower.join(", ")} slower than ${released.ref} by more than the margin\n${lines.join("\n")}`,
    )
  }
}
