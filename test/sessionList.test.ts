import { test } from "node:test";
import assert from "node:assert/strict";
import { projectPathsFit, projectPathsFromText, selectWorkspaceSessions, sessionsForOpenFolder } from "../src/acp/sessionList";

test("session list keeps only the open folder", () => {
  const sessions = [
    { sessionId: "here", cwd: "/home/proj" },
    { sessionId: "slash", cwd: "/home/proj/" },
    { sessionId: "other", cwd: "/home/other" },
    { sessionId: "nested", cwd: "/home/proj/pkg" },
  ];
  const picked = selectWorkspaceSessions(sessions, { roots: ["/home/proj"], agentCwd: "/home/proj" });
  assert.deepEqual(picked.map((item) => item.sessionId), ["here", "slash"]);
});

test("session list matches a windows folder ignoring slash and case", () => {
  const sessions = [{ sessionId: "win", cwd: "c:/Work/App/" }];
  const picked = selectWorkspaceSessions(sessions, { roots: ["C:\\Work\\App"], agentCwd: "C:\\Work\\App" });
  assert.deepEqual(picked.map((item) => item.sessionId), ["win"]);
});

test("shared agent mount keeps that cwd and drops other folders", () => {
  const scope = {
    roots: ["/home/proj"],
    agentCwd: "/workspace",
    pathMap: [{ from: "/workspace", to: "/home/proj" }],
    ownedSessionIds: new Set(["mine"]),
  };
  const sessions = [
    { sessionId: "mine", cwd: "/workspace" },
    { sessionId: "other-project", cwd: "/workspace" },
    { sessionId: "host", cwd: "/home/proj" },
    { sessionId: "elsewhere", cwd: "/home/other" },
  ];
  const picked = selectWorkspaceSessions(sessions, scope);
  assert.deepEqual(picked.map((item) => item.sessionId), ["mine", "other-project", "host"]);
});

test("session without cwd is kept only for a unique folder", () => {
  const bare = [{ sessionId: "bare" }];
  assert.equal(selectWorkspaceSessions(bare, { roots: ["/home/proj"], agentCwd: "/home/proj" }).length, 1);
  assert.equal(
    selectWorkspaceSessions(bare, {
      roots: ["/home/proj"],
      agentCwd: "/workspace",
      pathMap: [{ from: "/workspace", to: "/home/proj" }],
    }).length,
    0,
  );
});

test("a reused folder keeps only sessions that touch this tree", () => {
  const sessions = [
    { sessionId: "mine", cwd: "/workspace" },
    { sessionId: "theirs", cwd: "/workspace" },
    { sessionId: "short", cwd: "/workspace" },
    { sessionId: "opened", cwd: "/workspace" },
    { sessionId: "other", cwd: "/elsewhere" },
  ];
  const fits = { mine: "yes", theirs: "no", short: "unknown", opened: "unknown", other: "no" } as const;
  const picked = sessionsForOpenFolder(
    sessions,
    { roots: ["/workspace"], agentCwd: "/workspace", ownedSessionIds: new Set(["opened"]) },
    (session) => fits[session.sessionId as keyof typeof fits],
  );
  assert.deepEqual(picked.map((item) => item.sessionId), ["mine", "opened"]);
});

test("a folder without conflicting sessions keeps short ones", () => {
  const sessions = [
    { sessionId: "a", cwd: "/home/proj" },
    { sessionId: "b", cwd: "/home/proj" },
    { sessionId: "c", cwd: "/home/other" },
  ];
  const fits = { a: "unknown", b: "yes", c: "yes" } as const;
  const picked = sessionsForOpenFolder(
    sessions,
    { roots: ["/home/proj"], agentCwd: "/home/proj" },
    (session) => fits[session.sessionId as keyof typeof fits],
  );
  assert.deepEqual(picked.map((item) => item.sessionId), ["a", "b"]);
});

test("project paths ignore editor junk and fit the open tree", () => {
  const text = [
    "see /workspace/terminals/1.txt",
    "and /workspace/src/chat/manager.ts",
    "plus /workspace/README.md",
    "missing /workspace/src/frontend/App.tsx /workspace/src/frontend/main.ts",
  ].join("\n");
  const paths = projectPathsFromText(text, "/workspace");
  assert.deepEqual(paths, ["src/chat/manager.ts", "src/frontend/App.tsx", "src/frontend/main.ts"]);
  assert.equal(
    projectPathsFit(paths, (rel) => rel.startsWith("src/chat")),
    "yes",
  );
  assert.equal(
    projectPathsFit(["src/frontend/App.tsx", "src/frontend/main.ts"], () => false),
    "no",
  );
  assert.equal(projectPathsFit([], () => false), "unknown");
  assert.equal(
    projectPathsFit(["src", "src/frontend/App.tsx", "docs/other.md"], (rel) => rel === "src" || rel === "docs"),
    "no",
  );
});
