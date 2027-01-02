import { describe, expect, it, vi } from "vitest";
import type { ResponderNotification } from "../../src/tools/jobs.js";
import { ResponderClaimLedger } from "../../src/agent/turn/responder-claims.js";

const notification = (
  id: string,
  overrides: Partial<ResponderNotification> = {},
): ResponderNotification =>
  ({
    id,
    ownerSessionId: "session-1",
    jobId: `job-${id}`,
    status: "completed",
    createdAt: "2026-01-01T00:00:00.000Z",
    startedAt: "2026-01-01T00:00:00.000Z",
    endedAt: "2026-01-01T00:00:01.000Z",
    stdoutArtifact: { path: "/artifacts/out.log", bytes: 0, truncated: false },
    stderrArtifact: { path: "/artifacts/err.log", bytes: 0, truncated: false },
    commandDisplay: "npm test",
    wakeOnCompletion: true,
    responder: true,
    ...overrides,
  }) as ResponderNotification;

describe("responder claim ledger", () => {
  it("accepts delivered unread claims of any owner and keeps undelivered ones", () => {
    const settled: string[] = [];
    const delivered = { deliveredAt: "2026-01-01T00:00:02.000Z" };
    const ledger = new ResponderClaimLedger({
      getPendingNotifications: () => [notification("n-1", delivered), notification("n-2", delivered), notification("n-3")],
      releaseClaim: () => undefined,
      settleClaim: (id) => settled.push(id),
    });
    ledger.add("n-1");
    ledger.add("n-2", "wake");
    ledger.add("n-3");
    expect(ledger.acceptDelivered()).toEqual(["n-1", "n-2"]);
    expect(settled).toEqual(["n-1", "n-2"]);
    expect(ledger.ids()).toEqual(["n-3"]);
  });

  it("owns membership, and reports size/ids for still-unread claims", () => {
    const ledger = new ResponderClaimLedger({
      getPendingNotifications: () => [notification("n-1"), notification("n-2")],
      releaseClaim: () => undefined,
      settleClaim: () => undefined,
    });

    ledger.add("n-1");
    ledger.add("n-2");
    ledger.add("n-1");
    expect(ledger.size).toBe(2);
    expect(ledger.has("n-1")).toBe(true);
    expect(ledger.ids()).toEqual(["n-1", "n-2"]);

    ledger.delete("n-1");
    expect(ledger.has("n-1")).toBe(false);
    expect(ledger.ids()).toEqual(["n-2"]);
  });

  it("drops settled claims from size/ids and releases them so nudges stop", () => {
    const releaseClaim = vi.fn();
    const ledger = new ResponderClaimLedger({
      getPendingNotifications: () => [
        notification("n-live", {
          deliveryStartedAt: "2026-01-01T00:00:02.000Z",
        }),
      ],
      releaseClaim,
      settleClaim: vi.fn(),
    });
    ledger.add("n-live");
    ledger.add("n-gone");

    expect(ledger.size).toBe(1);
    expect(ledger.ids()).toEqual(["n-live"]);
    expect(releaseClaim).toHaveBeenCalledWith("n-gone");
    expect(releaseClaim).not.toHaveBeenCalledWith("n-live");
  });

  it("drops a read claim from size/ids even while it is still pending", () => {
    const releaseClaim = vi.fn();
    const ledger = new ResponderClaimLedger({
      getPendingNotifications: () => [
        notification("n-read", {
          deliveryStartedAt: "2026-01-01T00:00:02.000Z",
          readAt: "2026-01-01T00:00:03.000Z",
        }),
      ],
      releaseClaim,
      settleClaim: vi.fn(),
    });
    ledger.add("n-read");

    expect(ledger.size).toBe(0);
    expect(releaseClaim).toHaveBeenCalledWith("n-read");
  });

  it("settles only delivered, still-unread claims", () => {
    const settleClaim = vi.fn();
    const ledger = new ResponderClaimLedger({
      getPendingNotifications: () => [
        notification("n-delivered", {
          deliveryStartedAt: "2026-01-01T00:00:02.000Z",
          deliveredAt: "2026-01-01T00:00:03.000Z",
        }),
        notification("n-started", {
          deliveryStartedAt: "2026-01-01T00:00:02.000Z",
        }),
        notification("n-read", {
          deliveryStartedAt: "2026-01-01T00:00:02.000Z",
          deliveredAt: "2026-01-01T00:00:03.000Z",
          readAt: "2026-01-01T00:00:04.000Z",
        }),
      ],
      releaseClaim: vi.fn(),
      settleClaim,
    });
    for (const id of ["n-delivered", "n-started", "n-read", "n-absent"]) {
      ledger.add(id);
    }
    ledger.settleDelivered();

    expect(settleClaim.mock.calls.map(([id]) => id)).toEqual(["n-delivered"]);
  });

  it("releases an interrupted foreground claim even when delivery already started", () => {
    const releaseClaim = vi.fn();
    const ledger = new ResponderClaimLedger({
      getPendingNotifications: () => [
        notification("n-inflight", {
          deliveryStartedAt: "2026-01-01T00:00:02.000Z",
        }),
      ],
      releaseClaim,
      settleClaim: vi.fn(),
    });
    ledger.add("n-inflight");
    ledger.release();
    ledger.release();

    expect(releaseClaim).toHaveBeenCalledExactlyOnceWith("n-inflight");
    expect(ledger.has("n-inflight")).toBe(false);
  });

  it("keeps a wake receipt readable while leaving its release and settlement to the controller", () => {
    const releaseClaim = vi.fn();
    const settleClaim = vi.fn();
    const ledger = new ResponderClaimLedger({
      getPendingNotifications: () => [notification("n-wake", { deliveredAt: "2026-01-01T00:00:03.000Z" })],
      releaseClaim,
      settleClaim,
    });
    ledger.add("n-wake", "wake");
    expect(ledger.ids()).toEqual(["n-wake"]);
    ledger.settleDelivered();
    ledger.release();

    expect(settleClaim).not.toHaveBeenCalled();
    expect(releaseClaim).not.toHaveBeenCalled();
    expect(ledger.has("n-wake")).toBe(false);
  });

  it("releases consumed, unstarted, and no-longer-pending claims", () => {
    const releaseClaim = vi.fn();
    const ledger = new ResponderClaimLedger({
      getPendingNotifications: () => [
        notification("n-read", {
          deliveryStartedAt: "2026-01-01T00:00:02.000Z",
          readAt: "2026-01-01T00:00:03.000Z",
        }),
        notification("n-analyzed", {
          deliveryStartedAt: "2026-01-01T00:00:02.000Z",
          analyzedAt: "2026-01-01T00:00:03.000Z",
        }),
        notification("n-acknowledged", {
          deliveryStartedAt: "2026-01-01T00:00:02.000Z",
          acknowledgedAt: "2026-01-01T00:00:03.000Z",
        }),
        notification("n-unstarted"),
      ],
      releaseClaim,
      settleClaim: vi.fn(),
    });
    for (const id of [
      "n-read",
      "n-analyzed",
      "n-acknowledged",
      "n-unstarted",
      "n-absent",
    ]) {
      ledger.add(id);
    }
    ledger.release();

    expect(releaseClaim.mock.calls.map(([id]) => id)).toEqual([
      "n-read",
      "n-analyzed",
      "n-acknowledged",
      "n-unstarted",
      "n-absent",
    ]);
  });
});
