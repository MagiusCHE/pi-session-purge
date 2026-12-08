# Changelog

Release notes are maintained in English. When a release is prepared, the `Unreleased` section automatically becomes the new version section.

## [Unreleased]

## [1.1.2] - 2026-12-08

- Fixed tools disappearing on resume after `/purge` in recent pi versions. Preserve every raw system message on the active branch, including tool declarations, removals and prompt updates, so the original loadout can be replayed even after compaction.
- Recognize retain-none compaction checkpoints without reporting a missing retained range.

## [1.1.1] - 2026-12-07

- Fixed `/purge` failing on sessions larger than Node.js's roughly 512 MiB string limit. Planning indexes only entry metadata, while reading, rewriting and verification process the file line by line.
- Check for concurrent changes before the backup and immediately before replacement; failures before replacement no longer restore an older copy over the original session.

## [1.1.0] - 2026-09-19

- Fixed the install guard: the declared `preinstall` script pointed at a development file that the published package does not ship, so any installer running install scripts aborted with `MODULE_NOT_FOUND`. The guard now runs only inside the repository and is a no-op for installed packages, while still blocking npm in the project.

## [1.0.0] - 2026-09-19

- First stable release: `/purge` rewrites the session file on disk, deleting everything appended before the last compaction while keeping the original header, the compaction checkpoint, the tail it retains and everything appended after it.
- Tolerated unreadable session lines instead of refusing to purge: they are removed with the earlier history or kept verbatim after the compaction, and are always reported in the confirmation dialog and in the final report.
- Transactional rewrite: backup next to the session file, anti-concurrency check, atomic replacement, post-write verification and automatic restore on failure.
- Confirmation dialog with the entry count and expected saving, final report with the bytes and percentage saved, and a reminder to restart pi.

## [0.1.0] - 2026-09-19

- Added the `/purge` command: it rewrites the current session file on disk, deleting everything appended before the last compaction while keeping the original session header, the compaction checkpoint, the retained tail and everything appended afterwards.
- Added explicit refusals for sessions that were never compacted, branches without a compaction, files that are not valid sessions and sessions that already start at the last compaction.
- Added a confirmation dialog that reports how many entries are removed and the expected saving, warns that abandoned branches are deleted, and asks to close other pi instances using the session.
- Added a transactional rewrite with a backup next to the session file, an atomic temp-file replacement, a post-write verification and automatic restore on failure.
- Added a final report with the bytes and percentage saved, plus a reminder to restart pi because the file was rewritten while pi had it loaded.
- Added the deterministic release tooling (prepare, commit, publish, tag, GitHub release) adapted from `pi-webview`.
