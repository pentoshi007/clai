import { afterEach, describe, expect, it, vi } from "vitest";
import { groupHasOnlyZombies } from "../../src/os/process-tree.js";

const { list, stat } = vi.hoisted(() => ({ list: vi.fn(), stat: vi.fn() }));
vi.mock("node:fs/promises", () => ({ readdir: list, readFile: stat }));

const platform = process.platform;
afterEach(() => {
  Object.defineProperty(process, "platform", { value: platform });
  vi.resetAllMocks();
});

describe("termination evidence in Linux containers", () => {
  it.each([
    ["12 (child with ) spaces) Z 1 7 7", true],
    ["12 (worker) S 1 7 7", false],
    ["12 (worker) T 1 7 7", false],
    ["12 (other group) R 1 8 7", true],
    ["truncated", false],
  ] as const)("checks every member stably: %s", async (last, stopped) => {
    Object.defineProperty(process, "platform", { value: "linux" });
    list.mockResolvedValue(["self", "11", "12"]);
    stat.mockImplementation(async (path: string) =>
      path === "/proc/11/stat" ? "11 (worker) Z 1 7 7" : last,
    );
    expect(await groupHasOnlyZombies(7)).toBe(stopped);
    expect(list).toHaveBeenCalledTimes(stopped ? 2 : 1);
  });

  it("rejects completion if a new group member appears between scans", async () => {
    Object.defineProperty(process, "platform", { value: "linux" });
    list.mockResolvedValueOnce(["11"]).mockResolvedValueOnce(["11", "13"]);
    stat.mockImplementation(async (path: string) =>
      path === "/proc/11/stat" ? "11 (worker) Z 1 7 7" : "13 (forked) Z 1 7 7",
    );
    expect(await groupHasOnlyZombies(7)).toBe(false);
    expect(list).toHaveBeenCalledTimes(2);
  });

  it("does not claim success for inaccessible or missing group members", async () => {
    Object.defineProperty(process, "platform", { value: "linux" });
    list.mockResolvedValue(["11", "12"]);
    stat.mockImplementation(async (path: string) => {
      if (path === "/proc/11/stat") return "11 (worker) Z 1 7 7";
      throw new Error("unreadable");
    });
    expect(await groupHasOnlyZombies(7)).toBe(false);
    list.mockResolvedValue([]);
    expect(await groupHasOnlyZombies(7)).toBe(false);
  });

  it.each(["win32", "darwin"])("does not probe procfs on %s", async value => {
    Object.defineProperty(process, "platform", { value });
    expect(await groupHasOnlyZombies(7)).toBe(false);
    expect(list).not.toHaveBeenCalled();
  });
});
