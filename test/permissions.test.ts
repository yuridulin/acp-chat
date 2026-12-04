import { test } from "node:test";
import assert from "node:assert/strict";
import { selectPermission } from "../src/acp/permissions";
import type { PermissionOption } from "../src/acp/types";

const allowOnce: PermissionOption = { optionId: "ao", name: "Allow once", kind: "allow_once" };
const allowAlways: PermissionOption = { optionId: "aa", name: "Allow always", kind: "allow_always" };
const rejectOnce: PermissionOption = { optionId: "ro", name: "Reject once", kind: "reject_once" };
const rejectAlways: PermissionOption = { optionId: "ra", name: "Reject always", kind: "reject_always" };

test("auto prefers allow_once over allow_always", () => {
  assert.deepEqual(selectPermission("auto", [rejectOnce, allowAlways, allowOnce]), allowOnce);
});

test("auto falls back to allow_always when allow_once is absent", () => {
  assert.deepEqual(selectPermission("auto", [rejectOnce, allowAlways]), allowAlways);
});

test("auto falls back to any allow kind", () => {
  const customAllow = {
    optionId: "ax",
    name: "Allow custom",
    kind: "allow_custom",
  } as unknown as PermissionOption;
  assert.deepEqual(selectPermission("auto", [rejectOnce, customAllow]), customAllow);
});

test("auto returns null when no allow option exists", () => {
  assert.equal(selectPermission("auto", [rejectOnce, rejectAlways]), null);
  assert.equal(selectPermission("auto", []), null);
});

test("readOnly allows read, search and think tools", () => {
  for (const kind of ["read", "search", "think"] as const) {
    assert.deepEqual(selectPermission("readOnly", [rejectOnce, allowOnce], kind), allowOnce);
  }
});

test("readOnly rejects non-read tools with reject_once first", () => {
  assert.deepEqual(selectPermission("readOnly", [allowOnce, rejectAlways, rejectOnce], "execute"), rejectOnce);
});

test("readOnly falls back to reject_always", () => {
  assert.deepEqual(selectPermission("readOnly", [allowOnce, rejectAlways], "edit"), rejectAlways);
});

test("readOnly returns null when no reject option exists", () => {
  assert.equal(selectPermission("readOnly", [allowOnce], "execute"), null);
});
