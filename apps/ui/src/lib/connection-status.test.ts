import { expect, test } from "bun:test";
import { connectionSummary, connectionStatus } from "./connection-status";

const valid = { verifiedAt: "2026-12-30T00:00:00Z" };
const pending = { verifiedAt: null };
const changed = { ...valid, secretChanged: true };
const unavailable = { ...changed, secretAvailable: false };

test("only all current successful receipts verify the project", () => {
  expect(connectionSummary([]).status).toBe("connectionUnbound");
  expect(connectionSummary([valid, pending])).toEqual({ total: 2, verified: 1, status: "connectionAwaiting" });
  expect(connectionSummary([valid, valid])).toEqual({ total: 2, verified: 2, status: "connectionVerified" });
});

test("key availability and rotation take precedence over historical receipts", () => {
  expect(connectionStatus(unavailable)).toBe("connectionSecretUnavailable");
  expect(connectionSummary([pending, changed, valid])).toEqual({
    total: 3, verified: 1, status: "connectionSecretChanged",
  });
  expect(connectionSummary([valid, changed, unavailable, pending])).toEqual({
    total: 4, verified: 1, status: "connectionSecretUnavailable",
  });
});
