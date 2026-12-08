// Pure planning and serialization for the /purge command.
//
// /purge rewrites a session JSONL file so that everything appended before the
// last compaction disappears, while the context pi rebuilds from that file stays
// the same. Only the header, the pre-compaction entries pi needs to reconstruct
// the retained tail, the state entries (model, thinking level, session name,
// extension state, system prompt/tool deltas) and everything appended after
// the compaction survive.
//
// This module performs no I/O, so the whole planning step stays unit-testable.

export type JsonRecord = Record<string, unknown>;

export interface SessionEntry extends JsonRecord {
  type: string;
  id: string;
  parentId: string | null;
}

interface IndexedLine {
  /** 0-based position in the file. */
  lineIndex: number;
  /** UTF-8 size of the normalized line, including its newline. */
  bytes: number;
}

export interface ParsedLine extends IndexedLine {
  /** The line, verbatim, without its trailing carriage return. */
  raw: string;
}

type IndexedRecord<L extends IndexedLine = IndexedLine> = L & {
  entry: SessionEntry;
};

export type SessionRecord = IndexedRecord<ParsedLine>;

export interface ParsedSession<L extends IndexedLine = ParsedLine> {
  /** Verbatim header line (`{"type":"session",...}`), or null when absent. */
  headerRaw: string | null;
  /** Non-header entries in file order. */
  records: IndexedRecord<L>[];
  /**
   * Non-empty lines that are not usable entries: corrupt or truncated lines,
   * objects without an id and extra header lines. pi skips them when loading a
   * session, so they carry no recoverable context.
   */
  junk: L[];
}

export type PurgeRefusal =
  | "not-a-session"
  | "no-active-path"
  | "no-compaction"
  | "no-compaction-on-branch"
  | "nothing-to-remove";

export interface PurgeSummary {
  /** Verbatim header line, kept as the first line of the purged file. */
  headerRaw: string;
  /** Id of the compaction entry the purge starts from. */
  compactionId: string;
  /** `firstKeptEntryId`, when it must stay resolvable after the purge. */
  requiredIds: string[];
  /** Every id kept by the purge. */
  keptIds: string[];
  removedRecords: number;
  keptRecords: number;
  /** Unreadable lines dropped with the history before the compaction. */
  junkRemoved: number;
  /** Unreadable lines kept verbatim because they follow the compaction. */
  junkKept: number;
  totalBytes: number;
  keptBytes: number;
  removedBytes: number;
  /** Ids of the pre-compaction state entries carried over. */
  carriedIds: string[];
  /** Non-fatal findings the command reports to the user. */
  warnings: string[];
}

export interface PurgePlan extends PurgeSummary {
  lines: string[];
}

interface PlannedLine extends IndexedLine {
  /** Set only when the original entry needs to be rechained. */
  parentId?: string | null;
}

export interface PurgeSelection extends Omit<PurgeSummary, "keptBytes" | "removedBytes"> {
  /** Kept lines in source order, excluding the header. No message payloads. */
  output: PlannedLine[];
}

export type PurgePlanResult<T = PurgePlan> =
  { ok: true; plan: T } | { ok: false; reason: PurgeRefusal };

const COMPACTION_TYPE = "compaction";

/** Entry types carried over from before the compaction (tiny state, not history). */
const CARRIED_STATE_TYPES = new Set([
  "thinking_level_change",
  "model_change",
  "session_info",
]);

const asRecord = (value: unknown): JsonRecord | null =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as JsonRecord)
    : null;

const isEntry = (value: unknown): value is SessionEntry => {
  const record = asRecord(value);
  return (
    record !== null &&
    typeof record.type === "string" &&
    typeof record.id === "string" &&
    (record.parentId === undefined ||
      record.parentId === null ||
      typeof record.parentId === "string")
  );
};

const normalizeLine = (line: string): string =>
  line.endsWith("\r") ? line.slice(0, -1) : line;

const byteLength = (value: string): number => Buffer.byteLength(value, "utf8");

/** Scan lines, optionally retaining only the metadata needed for planning. */
function parseSessionLines<L extends IndexedLine>(
  lines: Iterable<string>,
  projectLine: (line: ParsedLine) => L,
  projectEntry: (entry: SessionEntry) => SessionEntry,
): ParsedSession<L> {
  let headerRaw: string | null = null;
  const records: IndexedRecord<L>[] = [];
  const junk: L[] = [];
  let lineIndex = -1;

  for (const line of lines) {
    lineIndex += 1;
    const raw = normalizeLine(line);
    if (raw.trim() === "") continue;
    const location = projectLine({ lineIndex, raw, bytes: byteLength(raw) + 1 });

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      junk.push(location);
      continue;
    }

    const record = asRecord(parsed);
    if (record?.type === "session") {
      // The first header wins; a second one is not a usable entry.
      if (headerRaw === null) headerRaw = raw;
      else junk.push(location);
      continue;
    }

    if (!isEntry(parsed)) {
      junk.push(location);
      continue;
    }
    records.push({
      ...location,
      entry: projectEntry({ ...parsed, parentId: parsed.parentId ?? null }),
    });
  }

  return { headerRaw, records, junk };
}

/** Parse a session JSONL string for in-memory callers. */
export function parseSessionJsonl(text: string): ParsedSession {
  return parseSessionLines(
    text.split("\n"),
    (line) => line,
    (entry) => entry,
  );
}

/** Entry id used as the carry-over key for pre-compaction state. */
const stateKey = (entry: SessionEntry): string | null => {
  if (CARRIED_STATE_TYPES.has(entry.type)) return entry.type;
  if (entry.type === "custom") {
    return `custom:${typeof entry.customType === "string" ? entry.customType : ""}`;
  }
  return null;
};

const isSystemMessage = (entry: SessionEntry): boolean =>
  entry.type === "message" && asRecord(entry.message)?.role === "system";

const stringField = (entry: SessionEntry, field: string): string | null =>
  typeof entry[field] === "string" ? (entry[field] as string) : null;

/**
 * Walk from the leaf to the root through `parentId`, mirroring pi's
 * `buildSessionPath`. Returns entries in file order (root first).
 */
export function activePath<T extends IndexedRecord>(
  records: readonly T[],
  leafId: string,
): T[] {
  const byId = new Map(records.map((record) => [record.entry.id, record]));
  const leaf = byId.get(leafId) ?? records[records.length - 1];
  if (!leaf) return [];

  const path: T[] = [];
  const seen = new Set<string>();
  let current: T | undefined = leaf;
  while (current && !seen.has(current.entry.id)) {
    seen.add(current.entry.id);
    path.push(current);
    const parentId: string | null = current.entry.parentId;
    current = parentId === null ? undefined : byId.get(parentId);
  }
  return path.reverse();
}

/**
 * Plan the purged session file. `leafId` is the session's current position
 * (`ctx.sessionManager.getLeafId()`); a null leaf means "no active position".
 */
export function selectPurge(
  lines: Iterable<string>,
  leafId: string | null,
): PurgePlanResult<PurgeSelection> {
  const parsed = parseSessionLines(
    lines,
    ({ lineIndex, bytes }) => ({ lineIndex, bytes }),
    ({ type, id, parentId, customType, firstKeptEntryId, message }) => ({
      type,
      id,
      parentId,
      customType: typeof customType === "string" ? customType : undefined,
      firstKeptEntryId:
        typeof firstKeptEntryId === "string" ? firstKeptEntryId : undefined,
      // Keep only the role in the index, never the prompt or tool payloads.
      ...(type === "message" && asRecord(message)?.role === "system"
        ? { message: { role: "system" } }
        : {}),
    }),
  );
  if (parsed.headerRaw === null) return { ok: false, reason: "not-a-session" };
  if (leafId === null || parsed.records.length === 0) {
    return { ok: false, reason: "no-active-path" };
  }

  const path = activePath(parsed.records, leafId);
  if (path.length === 0) return { ok: false, reason: "no-active-path" };

  let compactionIndex = -1;
  for (let index = path.length - 1; index >= 0; index -= 1) {
    if (path[index]?.entry.type === COMPACTION_TYPE) {
      compactionIndex = index;
      break;
    }
  }
  if (compactionIndex < 0) {
    const compacted = parsed.records.some(
      (record) => record.entry.type === COMPACTION_TYPE,
    );
    return { ok: false, reason: compacted ? "no-compaction-on-branch" : "no-compaction" };
  }

  const compactionRecord = path[compactionIndex] as IndexedRecord;
  const beforeCompaction = path.slice(0, compactionIndex);
  const warnings: string[] = [];
  const kept = new Map<string, IndexedRecord>();

  // 1) Everything appended after the compaction stays, abandoned branches included.
  for (const record of parsed.records) {
    if (record.lineIndex > compactionRecord.lineIndex) kept.set(record.entry.id, record);
  }

  // 2) A compaction rebuilds its retained tail from `firstKeptEntryId`, which
  //    points at entries preceding the compaction: those must survive. Newer pi
  //    versions may embed the tail in `retainedTail` and ignore the id, but
  //    keeping the range stays correct for every version and never widens or
  //    narrows the rebuilt context.
  const requiredIds = [compactionRecord.entry.id];
  const retainedRange: IndexedRecord[] = [];
  const firstKeptEntryId = stringField(compactionRecord.entry, "firstKeptEntryId");
  const retainedStart =
    firstKeptEntryId === null
      ? -1
      : beforeCompaction.findIndex((record) => record.entry.id === firstKeptEntryId);
  if (retainedStart < 0) {
    // Pi uses the compaction's own id for retain-none checkpoints.
    if (firstKeptEntryId !== compactionRecord.entry.id)
      warnings.push("missing-kept-range");
  } else {
    requiredIds.push(firstKeptEntryId as string);
    for (const record of beforeCompaction.slice(retainedStart)) {
      retainedRange.push(record);
      kept.set(record.entry.id, record);
    }
  }

  // 3) State entries: all system messages, plus the last entry per ordinary
  //    state key. Pi restores tools from the raw system messages on the branch,
  //    not from compaction.systemMessage. Both additions and removals (and even
  //    an empty recorded loadout) must survive, in their original order.
  const carried: IndexedRecord[] = [];
  const seenState = new Set<string>();
  for (let index = beforeCompaction.length - 1; index >= 0; index -= 1) {
    const record = beforeCompaction[index] as IndexedRecord;
    if (kept.has(record.entry.id)) continue;
    if (isSystemMessage(record.entry)) {
      carried.push(record);
      continue;
    }
    const key = stateKey(record.entry);
    if (key === null || seenState.has(key)) continue;
    seenState.add(key);
    carried.push(record);
  }
  carried.reverse();
  for (const record of carried) kept.set(record.entry.id, record);

  // 4) The compaction checkpoint itself. Labels and other pre-compaction
  //    metadata reach the purged file only through the retained range.
  kept.set(compactionRecord.entry.id, compactionRecord);

  const keptRecords = [...kept.values()].sort(
    (left, right) => left.lineIndex - right.lineIndex,
  );
  // Unreadable lines cannot be interpreted, so they are never rewritten: the
  // ones that precede the compaction go away with the history, the ones that
  // follow it are kept verbatim.
  const junkKept = parsed.junk.filter(
    (line) => line.lineIndex > compactionRecord.lineIndex,
  );
  const junkRemoved = parsed.junk.length - junkKept.length;
  const removedRecords = parsed.records.length - keptRecords.length;
  if (removedRecords + junkRemoved <= 0)
    return { ok: false, reason: "nothing-to-remove" };

  // The spine (state entries, retained range, compaction) is rechained in file
  // order so the compaction stays reachable from the leaf. Everything else keeps
  // its parent and only becomes a root when its parent was removed.
  const spineIds = new Set(
    [...carried, ...retainedRange, compactionRecord].map((record) => record.entry.id),
  );
  const keptIds = new Set(keptRecords.map((record) => record.entry.id));
  const output: PlannedLine[] = [];
  let previousSpineId: string | null = null;
  for (const record of keptRecords) {
    const { entry } = record;
    let parentId: string | null;
    if (spineIds.has(entry.id)) {
      parentId = previousSpineId;
      previousSpineId = entry.id;
    } else {
      parentId =
        entry.parentId !== null && keptIds.has(entry.parentId) ? entry.parentId : null;
    }
    output.push({
      lineIndex: record.lineIndex,
      bytes: record.bytes,
      ...(parentId === entry.parentId ? {} : { parentId }),
    });
  }
  for (const line of junkKept) output.push(line);
  output.sort((left, right) => left.lineIndex - right.lineIndex);
  const totalBytes =
    byteLength(parsed.headerRaw) + 1 + sumBytes(parsed.records) + sumBytes(parsed.junk);
  return {
    ok: true,
    plan: {
      headerRaw: parsed.headerRaw,
      output,
      compactionId: compactionRecord.entry.id,
      requiredIds,
      keptIds: keptRecords.map((record) => record.entry.id),
      removedRecords,
      keptRecords: keptRecords.length,
      junkRemoved,
      junkKept: junkKept.length,
      totalBytes,
      carriedIds: carried.map((record) => record.entry.id),
      warnings,
    },
  };
}

const sumBytes = (lines: readonly IndexedLine[]): number =>
  lines.reduce((total, line) => total + line.bytes, 0);

/** Replay the selection against the original lines, retaining one payload at a time. */
export function* renderPurgeLines(
  selection: PurgeSelection,
  lines: Iterable<string>,
): Generator<string> {
  yield selection.headerRaw;
  let lineIndex = -1;
  let next = 0;
  for (const line of lines) {
    lineIndex += 1;
    const planned = selection.output[next];
    if (!planned) break;
    if (planned.lineIndex !== lineIndex) continue;
    const raw = normalizeLine(line);
    yield planned.parentId === undefined
      ? raw
      : JSON.stringify({ ...JSON.parse(raw), parentId: planned.parentId });
    next += 1;
    if (next === selection.output.length) break;
  }
  if (next !== selection.output.length)
    throw new Error("the session file is missing planned lines");
}

/** Calculate the exact output size without concatenating the output. */
export function summarizePurge(
  selection: PurgeSelection,
  lines: Iterable<string>,
  totalBytes = selection.totalBytes,
): PurgeSummary {
  let keptBytes = 0;
  for (const line of lines) keptBytes += byteLength(line) + 1;
  const { output, ...summary } = selection;
  return {
    ...summary,
    totalBytes,
    keptBytes,
    removedBytes: Math.max(0, totalBytes - keptBytes),
  };
}

/** In-memory convenience wrapper, sharing the file planner and serializer. */
export function planPurge(text: string, leafId: string | null): PurgePlanResult {
  const source = text.split("\n");
  const selected = selectPurge(source, leafId);
  if (!selected.ok) return selected;
  const lines = [...renderPurgeLines(selected.plan, source)];
  return { ok: true, plan: { ...summarizePurge(selected.plan, lines), lines } };
}

/** Render the purged lines as file content (trailing newline included). */
export const renderSessionFile = (lines: readonly string[]): string =>
  `${lines.join("\n")}\n`;

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  const digits = unit === 0 || value >= 100 ? 0 : 1;
  return `${value.toFixed(digits)} ${units[unit]}`;
}

/** Share of the original file removed by the purge, clamped to 0..100. */
export function savingsPercent(originalBytes: number, purgedBytes: number): number {
  if (!Number.isFinite(originalBytes) || originalBytes <= 0) return 0;
  const percent = ((originalBytes - purgedBytes) / originalBytes) * 100;
  return Math.max(0, Math.min(100, percent));
}
