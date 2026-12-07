// File I/O for /purge: snapshot, backup, atomic rewrite and post-write verification.
//
// The rewrite happens in place (temp file + rename) because pi appends to the
// session file by path with `appendFileSync`, so replacing the inode is safe.

import {
  chmodSync,
  closeSync,
  copyFileSync,
  fsyncSync,
  openSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { StringDecoder } from "node:string_decoder";
import {
  renderPurgeLines,
  selectPurge,
  summarizePurge,
  type PurgePlanResult,
  type PurgeSelection,
  type PurgeSummary,
} from "./purge.ts";

export interface SessionFileSnapshot {
  path: string;
  /** Size in bytes, used for the anti-concurrency check and the savings report. */
  size: number;
  mtimeMs: number;
  /** Permission bits of the original file. */
  mode: number;
}

export interface PurgeVerification {
  /** Header line that must stay byte-identical. */
  headerRaw: string;
  /** Every entry id the purge promised to keep. */
  keptIds: readonly string[];
  /** Ids that must stay resolvable for pi to rebuild the context. */
  requiredIds: readonly string[];
  /** Expected number of lines, header included: catches truncation or extras. */
  lineCount: number;
}

const TMP_SUFFIX = ".purge-tmp";
const BACKUP_SUFFIX = ".purge-backup";

export const backupPathFor = (path: string): string => `${path}${BACKUP_SUFFIX}`;

export function readSessionFile(path: string): SessionFileSnapshot {
  const stats = statSync(path);
  return {
    path,
    size: stats.size,
    mtimeMs: stats.mtimeMs,
    mode: stats.mode & 0o777,
  };
}

/** Read a JSONL file one line at a time, keeping UTF-8 intact across chunks. */
export function* readSessionLines(
  path: string,
  chunkSize = 1024 * 1024,
): Generator<string> {
  const fd = openSync(path, "r");
  try {
    const buffer = Buffer.allocUnsafe(chunkSize);
    const decoder = new StringDecoder("utf8");
    let pending = "";
    while (true) {
      const size = readSync(fd, buffer, 0, buffer.length, null);
      if (size === 0) break;
      const text = decoder.write(buffer.subarray(0, size));
      let start = 0;
      let end = text.indexOf("\n");
      while (end !== -1) {
        yield pending + text.slice(start, end);
        pending = "";
        start = end + 1;
        end = text.indexOf("\n", start);
      }
      pending += text.slice(start);
    }
    pending += decoder.end();
    if (pending !== "") yield pending;
  } finally {
    closeSync(fd);
  }
}

export interface SessionFilePlan extends PurgeSummary {
  selection: PurgeSelection;
}

/** Index the file, then measure the kept content without materializing it. */
export function planSessionFile(
  snapshot: SessionFileSnapshot,
  leafId: string | null,
): PurgePlanResult<SessionFilePlan> {
  const result = selectPurge(readSessionLines(snapshot.path), leafId);
  assertUnchanged(snapshot);
  if (!result.ok) return result;
  const selection = result.plan;
  const summary = summarizePurge(
    selection,
    renderPurgeLines(selection, readSessionLines(snapshot.path)),
    snapshot.size,
  );
  assertUnchanged(snapshot);
  return { ok: true, plan: { ...summary, selection } };
}

/** Refuse to continue when the file changed after the snapshot (concurrent append). */
export function assertUnchanged(snapshot: SessionFileSnapshot): void {
  const stats = statSync(snapshot.path);
  if (stats.size !== snapshot.size || stats.mtimeMs !== snapshot.mtimeMs) {
    throw new Error("the session file changed while /purge was running");
  }
}

/** Copy the session file next to itself and return the backup path. */
export function createBackup(path: string): string {
  const backup = backupPathFor(path);
  rmSync(backup, { force: true });
  copyFileSync(path, backup);
  return backup;
}

/** Put the backup content back in place and drop the backup file. */
export function restoreBackup(backup: string, path: string): void {
  copyFileSync(backup, path);
  rmSync(backup, { force: true });
}

export function removeBackup(backup: string): void {
  rmSync(backup, { force: true });
}

/** Write the purged content through a temp file, then rename it over the original. */
export function writeSessionFileAtomically(
  path: string,
  lines: Iterable<string>,
  mode: number,
  beforeReplace: () => void = () => {},
): void {
  const temp = `${path}${TMP_SUFFIX}`;
  rmSync(temp, { force: true });
  try {
    const fd = openSync(temp, "wx", mode);
    try {
      for (const line of lines) {
        writeFileSync(fd, line);
        writeFileSync(fd, "\n");
      }
      chmodSync(temp, mode);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    beforeReplace();
    renameSync(temp, path);
  } catch (error) {
    rmSync(temp, { force: true });
    throw error;
  }
}

/**
 * Re-read the purged file and fail when it is not a valid session: wrong line
 * count, changed header, lost or duplicated entry, dangling parent. Lines that
 * are not entries (corrupt lines pi skips) are tolerated and left untouched.
 */
export function verifyPurgedFile(path: string, expected: PurgeVerification): void {
  let lineCount = 0;
  const entries: { id: string; parentId: string | null }[] = [];
  for (const line of readSessionLines(path)) {
    if (line.trim() === "") continue;
    lineCount += 1;
    if (lineCount === 1) {
      if (line !== expected.headerRaw) {
        throw new Error("the purged file does not keep the original session header");
      }
      continue;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      // Unreadable line kept verbatim: pi skips it on load as well.
      continue;
    }
    const record = parsed as { id?: unknown; parentId?: unknown };
    if (typeof record?.id !== "string") continue;
    entries.push({
      id: record.id,
      parentId: typeof record.parentId === "string" ? record.parentId : null,
    });
  }

  if (lineCount === 0) {
    throw new Error("the purged file does not keep the original session header");
  }
  if (lineCount !== expected.lineCount) {
    throw new Error(
      `the purged file has ${lineCount} lines instead of the expected ${expected.lineCount}`,
    );
  }

  const ids = new Set(entries.map((entry) => entry.id));
  if (ids.size !== entries.length) {
    throw new Error("the purged file contains duplicated entry ids");
  }
  const missing = [...expected.keptIds, ...expected.requiredIds].filter(
    (id) => !ids.has(id),
  );
  if (missing.length > 0) {
    throw new Error(`the purged file lost ${missing.length} expected entries`);
  }
  const dangling = entries.filter(
    (entry) => entry.parentId !== null && !ids.has(entry.parentId),
  );
  if (dangling.length > 0) {
    throw new Error(
      `the purged file has ${dangling.length} entries with a missing parent`,
    );
  }
}
