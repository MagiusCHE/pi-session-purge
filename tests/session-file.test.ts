import assert from "node:assert/strict";
import {
  appendFileSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { planPurge, renderPurgeLines } from "../src/purge.ts";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  assertUnchanged,
  backupPathFor,
  createBackup,
  planSessionFile,
  readSessionFile,
  readSessionLines,
  removeBackup,
  restoreBackup,
  verifyPurgedFile,
  writeSessionFileAtomically,
} from "../src/session-file.ts";

const HEADER = JSON.stringify({
  type: "session",
  version: 3,
  id: "session-1",
  timestamp: "2026-01-01T00:00:00.000Z",
  cwd: "/tmp/project",
});

const entry = (id: string, parentId: string | null): string =>
  JSON.stringify({
    type: "message",
    id,
    parentId,
    timestamp: "2026-01-01T00:00:00.000Z",
  });

const withSessionFile = (content: string, run: (path: string) => void): void => {
  const dir = mkdtempSync(join(tmpdir(), "pi-session-purge-test-"));
  try {
    const path = join(dir, "2026-01-01_session-1.jsonl");
    writeFileSync(path, content, { mode: 0o600 });
    run(path);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

const validContent = `${HEADER}\n${entry("e1", null)}\n${entry("e2", "e1")}\n`;
const validExpectation = {
  headerRaw: HEADER,
  keptIds: ["e1", "e2"],
  requiredIds: ["e1"],
  lineCount: 3,
};

test("readSessionFile snapshots size, mode and mtime without loading content", () => {
  withSessionFile(validContent, (path) => {
    const snapshot = readSessionFile(path);
    assert.equal(snapshot.path, path);
    assert.equal("text" in snapshot, false);
    assert.equal(snapshot.size, Buffer.byteLength(validContent, "utf8"));
    assert.equal(snapshot.mode, 0o600);
    assert.equal(snapshot.mtimeMs, statSync(path).mtimeMs);
  });
});

test("backup, restore and remove", () => {
  withSessionFile(validContent, (path) => {
    const backup = createBackup(path);
    assert.equal(backup, backupPathFor(path));
    assert.equal(readFileSync(backup, "utf8"), validContent);

    writeFileSync(path, "broken\n");
    restoreBackup(backup, path);
    assert.equal(readFileSync(path, "utf8"), validContent);
    assert.throws(() => statSync(backup));

    const second = createBackup(path);
    removeBackup(second);
    assert.throws(() => statSync(second));
  });
});

test("writes atomically and preserves the file mode", () => {
  withSessionFile(validContent, (path) => {
    writeSessionFileAtomically(path, [HEADER, entry("e1", null)], 0o600);
    assert.equal(readFileSync(path, "utf8"), `${HEADER}\n${entry("e1", null)}\n`);
    assert.equal(statSync(path).mode & 0o777, 0o600);
    assert.throws(() => statSync(`${path}.purge-tmp`));
  });
});

test("readSessionLines handles split UTF-8, CRLF, blank lines and no final newline", () => {
  const content = "é😀漢\r\n\n" + "a".repeat(100) + "\nlast";
  withSessionFile(content, (path) => {
    for (const size of [1, 2, 3, 7, 64, 1024]) {
      assert.deepEqual([...readSessionLines(path, size)], content.split("\n"));
    }
  });
});

test("file planner and streamed rewrite match the in-memory plan", () => {
  const content = [
    HEADER,
    JSON.stringify({
      type: "message",
      id: "system",
      parentId: null,
      message: {
        role: "system",
        sections: { tools: "tools" },
        toolsAdded: [
          { name: "read", description: "Read files", parameters: { type: "object" } },
        ],
      },
    }),
    entry("old", "system"),
    "corrupt before",
    JSON.stringify({
      type: "custom",
      id: "state",
      parentId: "old",
      customType: "test",
      data: { unicode: "é😀漢" },
    }),
    entry("tail", "state"),
    JSON.stringify({
      type: "compaction",
      id: "cmp",
      parentId: "tail",
      firstKeptEntryId: "tail",
      summary: "summary",
    }),
    "corrupt after",
    "",
    entry("leaf", "cmp"),
  ].join("\r\n");
  withSessionFile(content, (path) => {
    const expected = planPurge(content, "leaf");
    const snapshot = readSessionFile(path);
    const result = planSessionFile(snapshot, "leaf");
    assert.ok(expected.ok && result.ok);
    const { selection, ...summary } = result.plan;
    assert.ok(summary.carriedIds.includes("system"));
    const { lines, ...expectedSummary } = expected.plan;
    assert.deepEqual(summary, {
      ...expectedSummary,
      totalBytes: snapshot.size,
      removedBytes: snapshot.size - expectedSummary.keptBytes,
    });
    const backup = createBackup(path);
    writeSessionFileAtomically(
      path,
      renderPurgeLines(selection, readSessionLines(backup, 3)),
      snapshot.mode,
    );
    assert.equal(readFileSync(path, "utf8"), lines.join("\n") + "\n");
    assert.equal(statSync(path).size, summary.keptBytes);
    verifyPurgedFile(path, { ...summary, lineCount: lines.length });
    removeBackup(backup);
  });
});

test("large retained payloads are planned, written and verified without a whole-file string", () => {
  // Enable the full regression past V8's 512 MiB string limit on demand.
  const count = process.env.PI_PURGE_LARGE_TEST === "1" ? 260 : 4;
  const payload = "x".repeat(2 * 1024 * 1024);
  const message = (id: string, parentId: string | null) =>
    JSON.stringify({ type: "message", id, parentId, message: { content: payload } });
  const checkpoint = JSON.stringify({
    type: "compaction",
    id: "cmp",
    parentId: "tail",
    firstKeptEntryId: "tail",
  });
  withSessionFile(
    `${HEADER}\n${message("old", null)}\n${message("tail", "old")}\n${checkpoint}\n`,
    (path) => {
      let parent = "cmp";
      for (let i = 0; i < count; i += 1) {
        const id = `m${i}`;
        appendFileSync(path, message(id, parent) + "\n");
        parent = id;
      }
      const snapshot = readSessionFile(path);
      const result = planSessionFile(snapshot, parent);
      assert.ok(result.ok);
      const { selection, ...summary } = result.plan;
      assert.equal(summary.removedRecords, 1);
      assert.equal(summary.keptRecords, count + 2);
      if (process.env.PI_PURGE_LARGE_TEST === "1") {
        assert.ok(summary.keptBytes > 512 * 1024 * 1024);
      }
      writeSessionFileAtomically(
        path,
        renderPurgeLines(selection, readSessionLines(path)),
        snapshot.mode,
        () => assertUnchanged(snapshot),
      );
      assert.equal(statSync(path).size, summary.keptBytes);
      verifyPurgedFile(path, { ...summary, lineCount: count + 3 });
      let index = 0;
      for (const line of readSessionLines(path)) {
        if (index === 0) assert.equal(line, HEADER);
        else if (index === 1) assert.equal(line, message("tail", null));
        else if (index === 2) assert.equal(line, checkpoint);
        else
          assert.equal(
            line,
            message(`m${index - 3}`, index === 3 ? "cmp" : `m${index - 4}`),
          );
        index += 1;
      }
      assert.equal(index, count + 3);
    },
  );
});

test("a concurrent append before replacement is not overwritten", () => {
  withSessionFile(validContent, (path) => {
    const snapshot = readSessionFile(path);
    const extra = entry("e3", "e2") + "\n";
    assert.throws(
      () =>
        writeSessionFileAtomically(path, [HEADER], snapshot.mode, () => {
          appendFileSync(path, extra);
          assertUnchanged(snapshot);
        }),
      /changed while \/purge was running/,
    );
    assert.equal(readFileSync(path, "utf8"), validContent + extra);
    assert.throws(() => statSync(`${path}.purge-tmp`));
  });
});

test("assertUnchanged refuses a file modified after the snapshot", () => {
  withSessionFile(validContent, (path) => {
    const snapshot = readSessionFile(path);
    assert.doesNotThrow(() => assertUnchanged(snapshot));

    writeFileSync(path, `${validContent}${entry("e3", "e2")}\n`);
    assert.throws(() => assertUnchanged(snapshot), /changed while \/purge was running/);
  });
});

test("verifyPurgedFile accepts a consistent file", () => {
  withSessionFile(validContent, (path) => {
    assert.doesNotThrow(() => verifyPurgedFile(path, validExpectation));
  });
});

test("verifyPurgedFile tolerates unreadable lines kept verbatim", () => {
  const corrupt = `${JSON.stringify({ type: "message", id: "x1" })}\u0000\u0000`;
  withSessionFile(
    `${HEADER}\n${entry("e1", null)}\n${corrupt}\n${entry("e2", "e1")}\n`,
    (path) => {
      assert.doesNotThrow(() =>
        verifyPurgedFile(path, { ...validExpectation, lineCount: 4 }),
      );
    },
  );
});

test("verifyPurgedFile rejects a wrong line count", () => {
  withSessionFile(validContent, (path) => {
    assert.throws(
      () => verifyPurgedFile(path, { ...validExpectation, lineCount: 2 }),
      /3 lines instead of the expected 2/,
    );
    assert.throws(
      () => verifyPurgedFile(path, { ...validExpectation, lineCount: 9 }),
      /3 lines instead of the expected 9/,
    );
  });
});

test("verifyPurgedFile rejects a modified header and dangling parents", () => {
  withSessionFile(validContent, (path) => {
    assert.throws(
      () => verifyPurgedFile(path, { ...validExpectation, headerRaw: `${HEADER} ` }),
      /does not keep the original session header/,
    );
  });

  withSessionFile(
    `${HEADER}\n${entry("e1", null)}\n${entry("e2", "missing")}\n`,
    (path) => {
      assert.throws(() => verifyPurgedFile(path, validExpectation), /missing parent/);
    },
  );

  withSessionFile(`${HEADER}\n${entry("e1", null)}\n${entry("e1", null)}\n`, (path) => {
    assert.throws(() => verifyPurgedFile(path, validExpectation), /duplicated entry ids/);
  });
});

test("verifyPurgedFile rejects a file that lost a promised entry", () => {
  withSessionFile(`${HEADER}\n${entry("e1", null)}\n`, (path) => {
    assert.throws(
      () => verifyPurgedFile(path, { ...validExpectation, lineCount: 2 }),
      /lost 1 expected entries/,
    );
    assert.throws(
      () =>
        verifyPurgedFile(path, {
          ...validExpectation,
          keptIds: ["e1"],
          requiredIds: ["e2"],
          lineCount: 2,
        }),
      /lost 1 expected entries/,
    );
  });
});
