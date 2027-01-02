import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { caseInsensitivePath } from "../../src/os/case-folding.js";

const TABLE = [
  "/dev/sdb1 / ext4 rw,relatime 0 0",
  "C:\\134 /mnt/c 9p rw,dirsync,noatime,aname=drvfs;path=C:\\;uid=1000;gid=1000;symlinkroot=/mnt/,mmap,access=client,msize=65536,trans=fd,rfd=5,wfd=5 0 0",
  "/dev/sdc1 /media/usb vfat rw,relatime,fmask=0022 0 0",
  "/dev/sdd1 /media/My\\040Drive ntfs3 rw 0 0",
  "tmpfs /mnt/c/tmp tmpfs rw 0 0",
  "server:/share /srv/nfs nfs4 rw 0 0",
].join("\n");

describe("case-insensitive mounts", () => {
  const platform = process.platform;
  beforeEach(() => {
    Object.defineProperty(process, "platform", { value: "linux" });
  });
  afterEach(() => {
    Object.defineProperty(process, "platform", { value: platform });
  });

  it("folds WSL drive mounts and FAT-family volumes and their children", () => {
    expect(caseInsensitivePath("/mnt/c", TABLE)).toBe(true);
    expect(caseInsensitivePath("/mnt/c/p/Foo.ts", TABLE)).toBe(true);
    expect(caseInsensitivePath("/media/usb/Notes.txt", TABLE)).toBe(true);
  });

  it("decodes escaped mount points", () => {
    expect(caseInsensitivePath("/media/My Drive/a.txt", TABLE)).toBe(true);
  });

  it("keeps other paths case-sensitive and respects segment boundaries", () => {
    expect(caseInsensitivePath("/home/u/p/Foo.ts", TABLE)).toBe(false);
    expect(caseInsensitivePath("/mnt/cx/p", TABLE)).toBe(false);
    expect(caseInsensitivePath("/srv/nfs/a", TABLE)).toBe(false);
  });

  it("uses the longest mount point that contains the path", () => {
    expect(caseInsensitivePath("/mnt/c/tmp/x", TABLE)).toBe(false);
  });

  it("folds nothing without a mount table or off Linux", () => {
    expect(caseInsensitivePath("/mnt/c/p", "")).toBe(false);
    Object.defineProperty(process, "platform", { value: "darwin" });
    expect(caseInsensitivePath("/mnt/c/p", TABLE)).toBe(false);
  });
});
