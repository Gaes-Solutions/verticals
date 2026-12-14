import { describe, expect, it } from "vitest";
import { ownerEmailVerificationTokenFromHash } from "../src/lib/owner-email-verification.js";

describe("owner email confirmation deep link", () => {
  it("reads a one-time token from the URL fragment", () => {
    const token = "a".repeat(43);
    expect(ownerEmailVerificationTokenFromHash(`#verificarCorreo=${token}`)).toBe(token);
  });

  it("does not treat query strings or incomplete fragments as confirmation tokens", () => {
    expect(ownerEmailVerificationTokenFromHash(`?verificarCorreo=${"a".repeat(43)}`)).toBeNull();
    expect(ownerEmailVerificationTokenFromHash("#verificarCorreo=short")).toBeNull();
    expect(ownerEmailVerificationTokenFromHash("#other=value")).toBeNull();
  });
});
