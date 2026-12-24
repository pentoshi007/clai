import { randomUUID } from "node:crypto";
import { chmod, lstat, mkdir, open, readFile, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { fixOwner } from "../os/permissions.js";
import { createKey, decryptVault, encryptVault, isMissing, readKey, syncCredentialDirectory } from "../store/credentials/crypto.js";
import { getDataDir } from "../store/paths.js";
import { withMcpStorageLock } from "./storage-lock.js";

export type McpInputValues = Readonly<Record<string, string>>;
type Profiles = Map<string, McpInputValues>;
const MAX_BYTES = 4 * 1024 * 1024;

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function validValues(value: unknown): value is McpInputValues {
  return record(value) && Object.values(value).every((item) => typeof item === "string");
}

function profiles(data: unknown): Profiles {
  if (!record(data)) throw new Error("Invalid MCP input vault.");
  const result: Profiles = new Map();
  for (const [id, values] of Object.entries(data)) {
    if (!validValues(values)) throw new Error("Invalid MCP input profile.");
    result.set(id, values);
  }
  return result;
}

async function writePrivate(path: string, text: string): Promise<void> {
  const file = await open(path, "wx", 0o600);
  try {
    await file.writeFile(text);
    await file.sync();
    await fixOwner(path);
  } finally {
    await file.close();
  }
}

export class McpInputVault {
  private readonly directory: string;
  private readonly file: string;
  private readonly key: string;
  private current: Profiles = new Map();

  constructor(home?: string) {
    this.directory = join(home ? join(home, ".clai") : getDataDir(), "mcp-inputs");
    this.file = join(this.directory, "vault.json");
    this.key = join(this.directory, "master.key");
  }

  get(id: string): McpInputValues {
    return this.current.get(id) ?? {};
  }

  async load(): Promise<void> {
    const info = await lstat(this.file).catch((error: unknown) => {
      if (!isMissing(error)) throw error;
    });
    if (!info) {
      this.current.clear();
      return;
    }
    if (!info.isFile() || info.size > MAX_BYTES) throw new Error("Invalid MCP input vault file or size.");
    const key = await readKey(this.key);
    try {
      this.current = profiles(decryptVault(await readFile(this.file, "utf8"), key));
    } finally {
      key.fill(0);
    }
  }

  async save(id: string, values: McpInputValues): Promise<void> {
    await withMcpStorageLock(`inputs:${this.file}`, async () => {
      await this.load();
      const next = new Map(this.current);
      if (Object.keys(values).length) next.set(id, { ...values });
      else if (!next.delete(id)) return;
      await this.write(next);
      this.current = next;
    });
  }

  private async write(next: Profiles): Promise<void> {
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    if (!(await lstat(this.directory)).isDirectory()) throw new Error("Invalid MCP input directory.");
    await fixOwner(this.directory);
    if (process.platform !== "win32") await chmod(this.directory, 0o700);
    const key = await lstat(this.key).then(() => readKey(this.key)).catch((error: unknown) => {
      if (isMissing(error)) return createKey(this.key);
      throw error;
    });
    const temporary = join(this.directory, `.${randomUUID()}.tmp`);
    try {
      const encrypted = encryptVault(JSON.stringify(Object.fromEntries(next)), key);
      if (Buffer.byteLength(encrypted) > MAX_BYTES) throw new Error("MCP input vault size limit reached.");
      await writePrivate(temporary, encrypted);
      await rename(temporary, this.file);
      await syncCredentialDirectory(this.directory);
    } finally {
      key.fill(0);
      await rm(temporary, { force: true });
    }
  }
}
