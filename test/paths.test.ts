import { test } from "node:test";
import assert from "node:assert/strict";
import {
  expandVars,
  isInsideWorkspace,
  mapAgentPathsInText,
  mapAgentToLocal,
  mapLocalToAgent,
  normalizePath,
  type PathMapEntry,
} from "../src/acp/paths";

test("expandVars replaces variable occurrences", () => {
  assert.equal(expandVars("${a}/src/${b}", { a: "/workspace", b: "pkg" }), "/workspace/src/pkg");
  assert.equal(expandVars("no vars", { a: "x" }), "no vars");
});

test("normalizePath converts separators, collapses slashes and trims", () => {
  assert.equal(normalizePath("C:\\Work\\App\\"), "c:/Work/App");
  assert.equal(normalizePath("/workspace//src///a.ts"), "/workspace/src/a.ts");
  assert.equal(normalizePath("/workspace/"), "/workspace");
  assert.equal(normalizePath("/"), "/");
});

test("mapAgentToLocal uses the longest matching prefix", () => {
  const map: PathMapEntry[] = [
    { from: "/workspace", to: "/local/ws" },
    { from: "/workspace/src", to: "/local/src" },
  ];
  assert.equal(mapAgentToLocal("/workspace/src/a.ts", map), "/local/src/a.ts");
  assert.equal(mapAgentToLocal("/workspace/pkg/a.ts", map), "/local/ws/pkg/a.ts");
  assert.equal(mapAgentToLocal("/workspace", map), "/local/ws");
});

test("mapAgentToLocal respects path boundaries", () => {
  const map: PathMapEntry[] = [{ from: "/workspace", to: "/local/ws" }];
  assert.equal(mapAgentToLocal("/workspace2/a.ts", map), "/workspace2/a.ts");
  assert.equal(mapAgentToLocal("/elsewhere/a.ts", map), "/elsewhere/a.ts");
});

test("mapLocalToAgent reverses the mapping", () => {
  const map: PathMapEntry[] = [{ from: "/workspace", to: "C:\\Work\\App" }];
  assert.equal(mapLocalToAgent("C:\\Work\\App\\src\\a.ts", map), "/workspace/src/a.ts");
  assert.equal(mapLocalToAgent("/workspace/src/a.ts", map), "/workspace/src/a.ts");
});

test("mapping normalizes windows drive letters", () => {
  const map: PathMapEntry[] = [{ from: "/workspace", to: "c:\\work\\app" }];
  assert.equal(mapAgentToLocal("/workspace/src/a.ts", map), "c:/work/app/src/a.ts");
});

test("mapAgentPathsInText rewrites prefixes inside JSON and plain text", () => {
  const map: PathMapEntry[] = [{ from: "/workspace", to: "D:\\Life\\pointer" }];
  assert.equal(
    mapAgentPathsInText('{"files":["/workspace/src/a.rs","/workspace"]}', map),
    '{"files":["d:/Life/pointer/src/a.rs","d:/Life/pointer"]}',
  );
  assert.equal(mapAgentPathsInText("/workspace/a.ts:3: hit\n/workspace2/b.ts", map), "d:/Life/pointer/a.ts:3: hit\n/workspace2/b.ts");
  assert.equal(mapAgentPathsInText("see x/workspace/y", map), "see x/workspace/y");
});

test("isInsideWorkspace matches folders and their descendants only", () => {
  assert.equal(isInsideWorkspace("/workspace/src/a.ts", ["/workspace"]), true);
  assert.equal(isInsideWorkspace("/workspace", ["/workspace"]), true);
  assert.equal(isInsideWorkspace("/workspace2/a.ts", ["/workspace"]), false);
  assert.equal(isInsideWorkspace("C:\\Work\\src\\a.ts", ["c:\\Work"]), true);
  assert.equal(isInsideWorkspace("/other/a.ts", ["/workspace", "/other"]), true);
});
