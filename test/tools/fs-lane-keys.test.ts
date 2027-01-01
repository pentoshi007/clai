import { afterEach, describe, expect, it, vi } from "vitest";

const { MOUNTS } = vi.hoisted(() => ({
  MOUNTS: [
    "/dev/sda1 / ext4 rw,relatime 0 0",
    "C:\\134 /mnt/c 9p rw,noatime,aname=drvfs;path=C:\\;uid=1000;gid=1000 0 0",
  ].join("\n"),
}));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const original = actual.readFileSync as (...args: unknown[]) => unknown;
  const readFileSync = ((path: unknown, ...rest: unknown[]) => path === "/proc/self/mounts" ? MOUNTS : original(path, ...rest)) as typeof actual.readFileSync;
  return { ...actual, readFileSync, default: { ...actual, readFileSync } };
});

const { fileKey, withFileMutation } = await import("../../src/tools/fs.js");

describe("file lane keys", () => {
  const platform = process.platform;
  afterEach(() => {
    Object.defineProperty(process, "platform", { value: platform });
  });

  it("folds case and Unicode form on macOS", () => {
    Object.defineProperty(process, "platform", { value: "darwin" });
    expect(fileKey("/work/Src/Caf\u00e9.ts")).toBe(fileKey("/work/src/cafe\u0301.ts"));
  });

  it.runIf(process.platform === "linux")("folds case only on case-insensitive Linux mounts", () => {
    expect(fileKey("/mnt/c/p/Foo.ts")).toBe(fileKey("/mnt/c/p/foo.ts"));
    expect(fileKey("/home/p/Foo.ts")).not.toBe(fileKey("/home/p/foo.ts"));
  });

  it("serializes writes through two spellings of one file", async () => {
    Object.defineProperty(process, "platform", { value: "darwin" });
    const order: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const first = withFileMutation("/work/src/Index.ts", async () => {
      order.push("first:start");
      await gate;
      order.push("first:end");
    });
    const second = withFileMutation("/work/src/index.ts", async () => {
      order.push("second");
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(order).toEqual(["first:start"]);
    release();
    await Promise.all([first, second]);
    expect(order).toEqual(["first:start", "first:end", "second"]);
  });
});
