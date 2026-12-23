import { describe, expect, it, vi } from "vitest";
import {
  ANTIGRAVITY_KEYRING_SERVICE,
  decodeAntigravityKeyringSecret,
  readAntigravityKeyringSecret,
} from "../src/llm/antigravity/antigravity-keyring.js";

describe("antigravity agy keyring", () => {
  it("decodes go-keyring-base64 values and passes through raw values", () => {
    const payload = JSON.stringify({ token: { access_token: "ya29.keyring" } });
    const encoded = `go-keyring-base64:${Buffer.from(payload).toString("base64")}`;
    expect(decodeAntigravityKeyringSecret(encoded)).toBe(payload);
    expect(decodeAntigravityKeyringSecret(payload)).toBe(payload);
    expect(decodeAntigravityKeyringSecret(`  ${encoded}\n`)).toBe(payload);
  });

  it("reads the first available agy keyring account", async () => {
    const getPassword = vi.fn(async (service: string, account: string) => {
      expect(service).toBe(ANTIGRAVITY_KEYRING_SERVICE);
      if (account === "antigravity-oauth-token") return "legacy-secret";
      return null;
    });
    await expect(readAntigravityKeyringSecret({ getPassword })).resolves.toBe(
      "legacy-secret",
    );
    expect(getPassword.mock.calls.map(([, account]) => account)).toEqual([
      "antigravity-unified",
      "antigravity-oauth-token",
    ]);
  });

  it("returns undefined when the keyring is unavailable", async () => {
    const getPassword = vi.fn(async () => {
      throw new Error("keychain locked");
    });
    await expect(
      readAntigravityKeyringSecret({ getPassword }),
    ).resolves.toBeUndefined();
  });
});
