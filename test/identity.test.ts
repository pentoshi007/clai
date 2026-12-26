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

  it("normalizeIdentity resolves canonical ids and aliases", () => {
    const aliases = [
      ["dev", "developer"],
      ["developer", "developer"],
      ["CODE", "developer"],
      [" coding ", "developer"],
      ["hacker", "hacker"],
      ["hack", "hacker"],
      ["operator", "hacker"],
      ["op", "hacker"],
      ["sec", "hacker"],
      ["security", "hacker"],
      ["red", "hacker"],
      ["redteam", "hacker"],
      ["pentest", "hacker"],
      ["hunter", "hacker"],
    ] as const;
    for (const [input, expected] of aliases) {
      expect(normalizeIdentity(input)).toBe(expected);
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
    expect(resolveIdentity("redteam")).toBe("hacker");
    expect(resolveIdentity("dev")).toBe("developer");
  });

  it("nextIdentity toggles between identities", () => {
    expect(nextIdentity("developer")).toBe("hacker");
    expect(nextIdentity("hacker")).toBe("developer");
  });

  it("identity metadata carries labels, taglines, and aliases", () => {
    expect(identityMeta("developer")).toBe(IDENTITY_META.developer);
    expect(identityMeta("hacker").label).toBe("Hacker");
    expect(identityMeta("hacker").shortLabel).toBe("HACK");
    expect(identityMeta("developer").taglineWide).toContain("coding");
    expect(identityMeta("hacker").taglineWide).toContain("security");
    for (const identity of IDENTITIES) {
      expect(IDENTITY_META[identity].aliases).toContain(identity);
    }
  });
});
