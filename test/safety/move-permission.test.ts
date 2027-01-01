import { describe, expect, it } from "vitest";
import { filesystemPermission } from "../../src/safety/filesystem-permissions.js";

const decide = (command: string) =>
  filesystemPermission({ name: "shell.exec", args: { command, cwd: process.cwd() } }, "default");

describe("permission for moving files", () => {
  it("does not treat a rename inside the folder as a deletion", () => {
    expect(decide("mv old.ts new.ts")).toBe("allow");
    expect(decide("mv a.ts b.ts lib")).toBe("allow");
  });

  it("still asks before moving a file in from outside the folder", () => {
    expect(decide("mv /etc/hosts hosts.copy")).toBe("confirm");
    expect(decide("mv -t lib /etc/hosts")).toBe("confirm");
  });

  it("still asks before a real deletion", () => {
    expect(decide("rm old.ts")).toBe("confirm");
    expect(decide("mv old.ts new.ts && rm new.ts")).toBe("confirm");
  });
});
