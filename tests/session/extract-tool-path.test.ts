import { strict as assert } from "node:assert";
import { describe, test } from "vitest";
import { extractEvents } from "../../src/session/extract.js";

/**
 * The two defects this pins down, measured 2026-11-24 on OpenCode 2.3.0-fork
 * and 2.4.1 core:
 *
 *   1. TOOL_NAME_NORMALIZE had no `read` / `write` key, so those two native
 *      tool names never reached the Read / Write branches at all.
 *   2. The path was read only from `tool_input["file_path"]`, while OpenCode's
 *      native tools send `path` (1 315 calls sampled across both hosts: zero
 *      `filePath`, zero `file_path`). `edit` WAS in the map, so it fired 310
 *      times and every single row carried `data: ""`.
 *
 * That second fact is why every assertion below checks the event's `data`,
 * never the number of events. A probe that counts rows passes the broken
 * build — `edit` already emitted 310 empty rows. If you are adding a case
 * here, assert the path survives; do not assert that something fired.
 */

const FILE_EVENT_TYPES = new Set(["file_read", "file_edit", "file_write"]);

function fileEvents(events: ReturnType<typeof extractEvents>) {
  return events.filter(e => FILE_EVENT_TYPES.has(e.type));
}

/** One file event, whose data must be exactly `expected`. */
function assertPathSurvives(
  toolName: string,
  toolInput: Record<string, unknown>,
  expectedType: string,
  expected: string,
) {
  const events = extractEvents({ tool_name: toolName, tool_input: toolInput });
  const matching = events.filter(e => e.type === expectedType);
  assert.equal(matching.length, 1, `${toolName}: expected one ${expectedType} event`);
  assert.equal(matching[0].data, expected, `${toolName}: path lost — data is not the resolved path`);
  assert.notEqual(matching[0].data.trim(), "", `${toolName}: data is empty`);
}

describe("OpenCode native tool names + `path` key", () => {
  test("read + {path} emits file_read with the path as data", () => {
    assertPathSurvives("read", { path: "/project/src/index.ts" }, "file_read", "/project/src/index.ts");
  });

  test("edit + {path} emits file_edit with the path as data (was data: '')", () => {
    assertPathSurvives(
      "edit",
      { path: "/project/src/app.ts", oldString: "a", newString: "b" },
      "file_edit",
      "/project/src/app.ts",
    );
  });

  test("write + {path} emits file_write with the path as data (was 0 events)", () => {
    assertPathSurvives(
      "write",
      { path: "/project/src/new.ts", content: "x" },
      "file_write",
      "/project/src/new.ts",
    );
  });

  test("OC read of AGENTS.md still raises rule + rule_content through `path`", () => {
    const events = extractEvents({
      tool_name: "read",
      tool_input: { path: "/project/AGENTS.md" },
      tool_response: "instruction body",
    });
    const rule = events.find(e => e.type === "rule");
    const content = events.find(e => e.type === "rule_content");
    assert.ok(rule, "rule event missing for OC read of AGENTS.md");
    assert.ok(content, "rule_content missing for OC read of AGENTS.md");
    assert.equal(rule.data, "/project/AGENTS.md");
    assert.equal(content.data, "instruction body");
  });
});

describe("other platforms cannot regress (file_path first)", () => {
  test("Claude/Qwen/Gemini shape: Read + {file_path}", () => {
    assertPathSurvives("Read", { file_path: "/home/u/CLAUDE.md" }, "file_read", "/home/u/CLAUDE.md");
  });

  test("agent-SDK shape: Write + {filePath}", () => {
    assertPathSurvives("Write", { filePath: "/tmp/out.txt" }, "file_write", "/tmp/out.txt");
  });

  test("file_path wins when a payload carries several keys", () => {
    const events = extractEvents({
      tool_name: "Edit",
      tool_input: { file_path: "/first.ts", filePath: "/second.ts", path: "/third.ts" },
    });
    assert.equal(fileEvents(events)[0].data, "/first.ts");
  });

  test("legacy view + file_path keeps working", () => {
    assertPathSurvives("view", { file_path: "/legacy/file.ts" }, "file_read", "/legacy/file.ts");
  });
});

describe("no key at all must not invent a path", () => {
  test("read with an empty tool_input yields data: '' and does not throw", () => {
    const events = extractEvents({ tool_name: "read", tool_input: {} });
    const emitted = fileEvents(events);
    assert.equal(emitted.length, 1, "the event should still be emitted");
    assert.equal(emitted[0].data, "", "must not synthesise a path");
  });

  test("every file event from an OC-shaped payload carries non-empty data", () => {
    const payloads: Array<[string, Record<string, unknown>]> = [
      ["read", { path: "/a.ts", limit: 10 }],
      ["edit", { path: "/b.ts", oldString: "x", newString: "y", replaceAll: true }],
      ["write", { path: "/c.ts", content: "z" }],
    ];
    for (const [tool, input] of payloads) {
      const emitted = fileEvents(extractEvents({ tool_name: tool, tool_input: input }));
      assert.equal(emitted.length, 1, `${tool}: no file event`);
      assert.ok(emitted[0].data.length > 0, `${tool}: counted a row but lost the path`);
    }
  });
});
