import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { artifactSize } from "../../src/tools/jobs/helpers.js";

const dirs: string[] = [];

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "clai-artifact-size-"));
  dirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("job artifact size", () => {
  it("returns the byte size of an existing artifact", async () => {
    const path = join(await tempDir(), "out.log");
    await writeFile(path, "ready\n");
    expect(await artifactSize(path, false)).toBe(6);
  });

  it("treats a live job's not-yet-created artifact as empty", async () => {
    expect(await artifactSize(join(await tempDir(), "pending.log"), true)).toBe(0);
  });

  it("still reports a finished job's missing artifact as an error", async () => {
    await expect(artifactSize(join(await tempDir(), "gone.log"), false)).rejects.toMatchObject({ code: "ENOENT" });
  });
});
