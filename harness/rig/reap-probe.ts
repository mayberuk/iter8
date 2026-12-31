import { startService } from "./service"

const service = await startService()
console.log(service.pid)
if (process.argv[2] === "hang") await new Promise(() => {})
// Exiting any sooner lets the watchdog kill the service before the test has seen it alive.
await Bun.stdin.text()
process.exit(0)
