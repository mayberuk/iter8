# Changelog

All notable changes to this project are recorded here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses
[Semantic Versioning](https://semver.org/).

For earlier history, see the git tags.

## [Unreleased]

### Added

- A note with several requests can be split into parts, and a note or part can be closed with proof, a link or a file path, that the page shows.
- `iter8 rounds --check <ROUND>` lists the open requests, the requests closed without proof and the long notes that were never split.

### Changed

- A page whose session has ended still takes notes. Send keeps the round, and the page says "Saved, not delivered yet. This session gets it if it runs again, or attach the page to another." The round is delivered, with any others in the order they were sent, when the session is resumed in a new process or the page is attached to a session. Before, Send was refused until the page was attached to a live session.
- After Send, the page says "queued · waking" the session, and "delivered" only once the session has been told of the round. Before, it said "delivered" as soon as the round was stored.
- A closed note can no longer be closed again with another reply. Before, the second closing replaced the first.

## [0.5.3] - 2026-12-27

### Fixed

- A page takes notes again when its session is resumed in a new process, as RuCode does with a thread it had put to sleep. Its rounds and conversation come along, and rounds the old process never opened are delivered to the new one, even if the old one had already been told; before, the page said "Session ended" for good. The dialog that opened when the session ended closes again when it comes back.
- On a phone, the round sheet now fits the screen, a long session name is cut short so Close stays in reach, and opening the sheet no longer pushes the toolbar out of view.
- Send works on a page opened over plain HTTP from another device, such as a phone on the same network. It failed there because browsers only offer `crypto.randomUUID` on HTTPS and on the machine itself. Page chat and the session list can still be refused there, because the browser sends no `Origin` on those read requests.
- With the round sheet closed, the toolbar fits a phone-width screen. Below 480px it hides the session name, the round number and the word on the Send button; before, its left side was off the screen. A state with no icon, such as an ended session, keeps its word.

## [0.5.2] - 2026-12-22

### Fixed

- The service starts when a folder page's folder has been deleted. It logs "folder not watched" for that page and watches the rest; before, one missing folder made every start fail.

## [0.5.1] - 2026-12-22

### Added

- Live `draft` and `draft-removed` events notify every connected client on a page when a draft is created, updated or deleted.
- An optional `anchorOnly: true` field lets clients update a draft’s anchor status on its own.

### Fixed

- `iter8 hook start` fails at once with exit 5 when the service it starts exits before it is ready, instead of waiting 30 s. Claude Code kills the SessionStart hook at 10 s, so a service that crashed on start added 10 s to every session start and resume.
- Hooks that return up to five round pointers leave the sixth and later rounds pending for the next call.
- `iter8 open` preserves the requested path, query and fragment in the URL it prints.
- `iter8 open` refuses to take a page from another live session. Use `iter8 attach` to move it.
- Retrying a draft create with the same `idempotencyKey` returns the first draft without creating a duplicate.
- Anchor-only updates preserve the draft’s comment.

## [0.5.0] - 2026-11-03

The first release from the public repository.

### Added

- The Claude Code plugin and its marketplace now live in this repository: install with `/plugin marketplace add mayberuk/iter8`, then `/plugin install iter8@iter8`.
- A standalone installer, `install.sh`, for machines without Claude Code, followed by `iter8 setup <host>`.
- An MIT licence, a third-party notices file for the bundled dependencies, a security policy, contributing notes and issue templates.

### Changed

- Installs no longer need the `gh` command.
- The README now addresses new users; the developer instructions moved to `CONTRIBUTING.md`.

### Security

- Zod is now 4.6.6, which fixes a memory exhaustion advisory (GHSA-mrhx-c7xc-m3w5) in the schemas the service validates requests with.
- The Next.js test fixtures use 16.4.5, and the Astro fixture's undici is now 8.12.2. Neither ships in iter8.
