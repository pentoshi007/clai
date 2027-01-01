import { describe, expect, it } from "vitest";
import { filesystemPermission } from "../../src/safety/filesystem-permissions.js";

const decide = (command: string) =>
  filesystemPermission({ name: "shell.exec", args: { command, cwd: process.cwd() } }, "default");

describe("permission for moving files", () => {
  it("does not treat a rename inside the folder as a deletion", () => {
    expect(decide("mv old.ts new.ts")).toBe("allow");
    expect(decide("mv a.ts b.ts lib")).toBe("allow");
    expect(decide("mv -t lib a.ts b.ts")).toBe("allow");
    expect(decide("mv --target-directory=lib a.ts b.ts")).toBe("allow");
  });

  it("does not auto-approve overwriting an existing file or colliding names", () => {
    expect(decide("mv old.ts package.json")).toBe("confirm");
    expect(decide("mv backup/package.json .")).toBe("confirm");
    expect(decide("mv src/first/file src/second/file .")).toBe("confirm");
  });

  it("keeps auto-allow's protection for files removed from outside the folder", () => {
    const call = { name: "shell.exec", args: { command: "mv ../old.ts new.ts" } };
    expect(filesystemPermission(call, "allow-all")).toBe("confirm");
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
