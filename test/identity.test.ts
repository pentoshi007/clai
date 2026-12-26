import { describe, expect, it } from "vitest";
import {
  DEFAULT_IDENTITY,
  IDENTITIES,
  IDENTITY_META,
  identityMeta,
  isIdentity,
  nextIdentity,
  normalizeIdentity,
  resolveIdentity,
} from "../src/identity.js";

describe("identity registry", () => {
  it("exposes developer and hacker with developer as default", () => {
    expect(IDENTITIES).toEqual(["developer", "hacker"]);
    expect(DEFAULT_IDENTITY).toBe("developer");
  });

  it("isIdentity accepts only canonical identities", () => {
    expect(isIdentity("developer")).toBe(true);
    expect(isIdentity("hacker")).toBe(true);
    expect(isIdentity("dev")).toBe(false);
    expect(isIdentity(undefined)).toBe(false);
    expect(isIdentity(42)).toBe(false);
  });

  it("normalizeIdentity accepts only canonical ids", () => {
    expect(normalizeIdentity("developer")).toBe("developer");
    expect(normalizeIdentity("CODE")).toBeUndefined();
    expect(normalizeIdentity(" hacker ")).toBe("hacker");
    for (const alias of ["dev", "code", "coding", "hack", "operator", "op", "sec", "security", "red", "redteam", "pentest", "hunter"]) {
      expect(normalizeIdentity(alias), alias).toBeUndefined();
    }
  });

  it("normalizeIdentity returns undefined for unknown or empty input", () => {
    expect(normalizeIdentity(undefined)).toBeUndefined();
    expect(normalizeIdentity("")).toBeUndefined();
    expect(normalizeIdentity("   ")).toBeUndefined();
    expect(normalizeIdentity("blue-team")).toBeUndefined();
    expect(normalizeIdentity("developers")).toBeUndefined();
  });

  it("resolveIdentity defaults missing or invalid values to developer", () => {
    expect(resolveIdentity(undefined)).toBe("developer");
    expect(resolveIdentity(null)).toBe("developer");
    expect(resolveIdentity("bogus")).toBe("developer");
    expect(resolveIdentity("hacker")).toBe("hacker");
    expect(resolveIdentity("redteam")).toBe("developer");
    expect(resolveIdentity("dev")).toBe("developer");
  });

  it("nextIdentity toggles between identities", () => {
    expect(nextIdentity("developer")).toBe("hacker");
    expect(nextIdentity("hacker")).toBe("developer");
  });

  it("identity metadata carries labels and taglines", () => {
    expect(identityMeta("developer")).toBe(IDENTITY_META.developer);
    expect(identityMeta("hacker").label).toBe("Hacker");
    expect(identityMeta("hacker").shortLabel).toBe("HACK");
    expect(identityMeta("developer").taglineWide).toContain("coding");
    expect(identityMeta("hacker").taglineWide).toContain("security");
  });
});
