import { lstatSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { Secret, TOTP } from "otpauth";

function privatePath(path: string, directory: boolean): void {
  const stat = lstatSync(path);
  const correctType = directory ? stat.isDirectory() : stat.isFile() && stat.size <= 512 && stat.nlink === 1;
  if (!correctType) throw new Error("Expected a private authenticator directory and regular seed file.");
  if (process.getuid && (stat.uid !== process.getuid() || (stat.mode & 0o077) !== 0)) {
    throw new Error("Authenticator directory and file must be owner-only (0700 and 0600).");
  }
}

export function currentCode(host: string, timestamp: number): string {
  if (host.length > 253 || !/^(?:[a-z0-9][a-z0-9-]{0,62}\.)+[a-z]{2,63}$/.test(host)) {
    throw new Error("Expected the exact trusted HTTPS login hostname, without path or port.");
  }
  const dir = join(homedir(), "agent-totp");
  const file = join(dir, host);
  privatePath(dir, true);
  privatePath(file, false);
  const key = readFileSync(file, "utf8").trim().replaceAll(" ", "").toUpperCase();
  if (!/^[A-Z2-7]{16,}={0,6}$/.test(key)) throw new Error("Expected a Base32 authenticator key.");
  const secret = Secret.fromBase32(key);
  if (secret.base32 !== key.replace(/=+$/, "")) throw new Error("Invalid Base32 authenticator key.");
  return new TOTP({ secret, digits: 6, algorithm: "SHA1", period: 30 }).generate({ timestamp });
}
