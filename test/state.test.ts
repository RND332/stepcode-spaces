import { describe, expect, it } from "vitest";
import {
  asDigest, asOperationId, asSpaceId, asWorkspaceRoot, reservedCompletions, type SpaceSessionEntry,
} from "../src/types";
import {
  decodeSessionEntry, effectiveRef, filterCompletions, recoverPrevious, requestActivation,
  parseSpaceId, retryActivation, selectNewestSpaceEntry, statesEquivalent,
} from "../src/state";

const root = asWorkspaceRoot("/workspace");
const other = asWorkspaceRoot("/other");
const ref = { workspaceRoot: root, id: asSpaceId("frontend"), digest: asDigest("a".repeat(64)) };
const old = { workspaceRoot: root, id: asSpaceId("old"), digest: asDigest("b".repeat(64)) };
const op = asOperationId("operation");
const entry = (state: unknown, workspaceRoot = root, schemaVersion = 2) => ({ schemaVersion, workspaceRoot, state });

describe("session decoding", () => {
  it("validates ids and rejects reserved words with a stable code", () => {
    expect(parseSpaceId("frontend-2")).toBe("frontend-2");
    for (const value of ["", "Frontend", "-frontend", "frontend--2", "frontend-", "../frontend", "create"]) {
      expect(() => parseSpaceId(value)).toThrow(expect.objectContaining({ code: "invalid_space_id" }));
    }
  });
  it("selects only the newest matching custom entry", () => {
    const branch = [{ type: "custom", customType: "other" }, { type: "custom", customType: "stepcode.spaces", data: 1 }, { type: "custom", customType: "stepcode.spaces", data: 2 }];
    expect(selectNewestSpaceEntry(branch)).toEqual({ found: true, value: 2 });
    expect(selectNewestSpaceEntry([])).toEqual({ found: false });
  });
  it("handles legacy, foreign, future, and malformed entries", () => {
    expect(decodeSessionEntry(entry({}, root, 1), root).kind).toBe("legacy");
    expect(decodeSessionEntry(entry({}, other), root).kind).toBe("foreign_workspace");
    expect(decodeSessionEntry(entry({}, root, 3), root).kind).toBe("fail_closed");
    expect(decodeSessionEntry({ schemaVersion: 2, state: {} }, root).kind).toBe("fail_closed");
    expect(decodeSessionEntry({ schemaVersion: 2, workspaceRoot: "relative", state: {} }, root).kind).toBe("fail_closed");
    expect(decodeSessionEntry(entry({ status: "active", current: { ...ref, id: "BAD" }, previous: null }), root).kind).toBe("fail_closed");
  });
  it("restores every valid state and rejects invalid roots and recovery", () => {
    const states = [
      { status: "inactive", previous: null },
      { status: "active", current: ref, previous: old },
      { status: "activating", operationId: op, target: ref, recovery: old, apply: "queued" },
      { status: "failed", operationId: op, target: ref, recovery: old, error: { code: "reload_failed", message: "failed" } },
    ];
    for (const state of states) expect(decodeSessionEntry(entry(state), root)).toEqual({ kind: "restored", state });
    expect(decodeSessionEntry(entry({ status: "active", current: ref, previous: { ...ref, workspaceRoot: other } }), root).kind).toBe("fail_closed");
    expect(decodeSessionEntry(entry({ status: "activating", operationId: op, target: ref, recovery: ref, apply: "queued" }), root).kind).toBe("fail_closed");
  });
  it("rejects missing fields, extra fields, unknown error codes, and malformed references", () => {
    const invalid = [
      { schemaVersion: 2, workspaceRoot: root, state: { status: "inactive" } },
      { schemaVersion: 2, workspaceRoot: root, state: { status: "inactive", previous: null }, extra: true },
      { schemaVersion: 2, workspaceRoot: root, state: { status: "activating", operationId: op, recovery: null, apply: "queued" } },
      { schemaVersion: 2, workspaceRoot: root, state: { status: "failed", operationId: op, target: null, recovery: null, error: { code: "unknown", message: "x" } } },
      { schemaVersion: 2, workspaceRoot: root, state: { status: "active", current: { ...ref, extra: true }, previous: null } },
    ];
    for (const value of invalid) expect(decodeSessionEntry(value, root).kind).toBe("fail_closed");
  });
});

describe("transitions", () => {
  const inactive = { status: "inactive", previous: null } as const;
  it("queues activation and rejects switches while applying", () => {
    expect(requestActivation(inactive, { target: ref, operationId: op, explicit: true })).toEqual({ kind: "changed", state: { status: "activating", operationId: op, target: ref, recovery: null, apply: "queued" } });
    const applying = { status: "activating", operationId: op, target: ref, recovery: null, apply: "applying" } as const;
    expect(requestActivation(applying, { target: old, operationId: asOperationId("new"), explicit: true }).kind).toBe("rejected");
    expect(retryActivation(applying, { target: ref, operationId: op }).kind).toBe("changed");
  });
  it("does not reload an identical active snapshot", () => {
    expect(requestActivation({ status: "active", current: ref, previous: null }, { target: ref, operationId: op, explicit: true })).toMatchObject({ kind: "unchanged", code: "already_active" });
  });
  it("keeps current as recovery and previous restore explicit", () => {
    const active = { status: "active", current: ref, previous: old } as const;
    const next = requestActivation(active, { target: old, operationId: op, explicit: true });
    expect(next).toMatchObject({ kind: "changed", state: { target: old, recovery: ref } });
    expect(recoverPrevious(active)).toBe(old);
    expect(recoverPrevious({ status: "failed", operationId: op, target: ref, recovery: old, error: { code: "reload_failed", message: "x" } })).toBe(old);
    expect(recoverPrevious(inactive)).toBeNull();
  });
  it("uses recovery while queued and target while applying", () => {
    expect(effectiveRef({ status: "activating", operationId: op, target: ref, recovery: old, apply: "queued" })).toBe(old);
    expect(effectiveRef({ status: "activating", operationId: op, target: ref, recovery: old, apply: "applying" })).toBe(ref);
    expect(effectiveRef({ status: "failed", operationId: op, target: ref, recovery: old, error: { code: "reload_failed", message: "x" } })).toBeNull();
  });
  it("implements deactivate, failed retry, failed selection, and previous rollback rules", () => {
    const active = { status: "active", current: ref, previous: old } as const;
    expect(requestActivation(active, { target: null, operationId: op, explicit: false })).toMatchObject({ kind: "changed", state: { target: null, recovery: ref } });
    const failed = { status: "failed", operationId: op, target: ref, recovery: old, error: { code: "reload_failed", message: "x" } } as const;
    expect(requestActivation(failed, { target: ref, operationId: asOperationId("new"), explicit: true })).toMatchObject({ kind: "changed", state: { target: ref, recovery: null, operationId: "new" } });
    expect(requestActivation(failed, { target: null, operationId: asOperationId("new"), explicit: false })).toMatchObject({ kind: "changed", state: { target: null, recovery: old } });
    expect(retryActivation(failed, { target: { ...ref, digest: asDigest("c".repeat(64)) }, operationId: op })).toMatchObject({ kind: "changed", state: { operationId: op, target: { digest: "c".repeat(64) }, recovery: old } });
    expect(retryActivation(failed, { target: old, operationId: op }).kind).toBe("rejected");
    expect(recoverPrevious({ status: "activating", operationId: op, target: ref, recovery: old, apply: "queued" })).toBe("no_recovery_target");
  });
});

describe("completion and tree equivalence", () => {
  it("orders reserved words first, filters by value, and marks active", () => {
    const entries = [{ value: "frontend", label: "Frontend" }, { value: "old", label: "Old" }];
    expect(filterCompletions(entries, "fro", null)?.map(x => x.value)).toEqual(["frontend"]);
    expect(filterCompletions(entries, "fro", ref)?.map(x => x.label)).toEqual(["Frontend (active)"]);
    expect(filterCompletions(entries, "", ref)?.slice(0, 6)).toEqual(reservedCompletions());
    expect(filterCompletions(entries, "zz", null)).toBeNull();
  });
  it("compares semantic state and canonicalizes absent entries", () => {
    const state: SpaceSessionEntry["state"] = { status: "inactive", previous: null };
    expect(statesEquivalent(state, null)).toBe(true);
    expect(statesEquivalent({ status: "active", current: ref, previous: null }, { status: "active", current: { ...ref }, previous: null })).toBe(true);
    expect(statesEquivalent({ status: "active", current: ref, previous: null }, { status: "active", current: old, previous: null })).toBe(false);
  });
});
