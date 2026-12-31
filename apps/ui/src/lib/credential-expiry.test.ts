import { expect, test } from "bun:test";
import { credentialExpiry } from "./credential-expiry";

test("editing credential metadata does not extend an API expiry to midnight", () => {
  const precise = "2026-12-29T01:23:45.123Z";
  expect(credentialExpiry("2026-12-29", precise)).toBe(precise);
  expect(credentialExpiry("2026-12-30", precise)).toBe("2026-12-30T23:59:59.999Z");
  expect(credentialExpiry("2028-02-29")).toBe("2028-02-29T23:59:59.999Z");
  expect(credentialExpiry("", precise)).toBeNull();
  expect(credentialExpiry("", null)).toBeNull();
});
