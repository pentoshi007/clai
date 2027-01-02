import type { ResponderNotification } from "../../tools/jobs.js";

export interface ResponderClaimPorts {
  readonly getPendingNotifications: () => readonly ResponderNotification[];
  readonly releaseClaim: (notificationId: string) => void;
  readonly settleClaim: (notificationId: string) => void;
}

const stillUnread = (
  notification: ResponderNotification | undefined,
): boolean =>
  Boolean(
    notification &&
      notification.responder &&
      !notification.readAt &&
      !notification.analyzedAt &&
      !notification.acknowledgedAt &&
      !notification.archivedAt &&
      !notification.discardedAt,
  );

export class ResponderClaimLedger {
  private readonly claimed = new Map<string, "foreground" | "wake">();

  constructor(private readonly ports: ResponderClaimPorts) {}

  add(notificationId: string, owner: "foreground" | "wake" = "foreground"): void {
    this.claimed.set(notificationId, owner);
  }

  delete(notificationId: string): void {
    this.claimed.delete(notificationId);
  }

  has(notificationId: string): boolean {
    return this.claimed.has(notificationId);
  }

  get size(): number {
    this.dropSettled();
    return this.claimed.size;
  }

  ids(): string[] {
    this.dropSettled();
    return [...this.claimed.keys()];
  }

  private dropSettled(): void {
    if (this.claimed.size === 0) return;
    const pending = this.pendingById();
    for (const [id, owner] of this.claimed) {
      if (stillUnread(pending.get(id))) continue;
      this.claimed.delete(id);
      if (owner === "foreground") this.ports.releaseClaim(id);
    }
  }

  settleDelivered(): void {
    if (this.claimed.size === 0) return;
    const pending = this.pendingById();
    for (const [id, owner] of this.claimed) {
      const notification = pending.get(id);
      if (owner !== "foreground" || !notification?.deliveredAt || !stillUnread(notification)) continue;
      this.ports.settleClaim(id);
    }
  }

  acceptDelivered(): string[] {
    if (this.claimed.size === 0) return [];
    const pending = this.pendingById();
    const accepted = [...this.claimed.keys()].filter((id) => {
      const notification = pending.get(id);
      return Boolean(notification?.deliveredAt) && stillUnread(notification);
    });
    for (const id of accepted) {
      this.ports.settleClaim(id);
      this.claimed.delete(id);
    }
    return accepted;
  }

  private pendingById(): Map<string, ResponderNotification> {
    return new Map(this.ports.getPendingNotifications().map((notification) => [notification.id, notification]));
  }

  release(): void {
    for (const [id, owner] of this.claimed) {
      if (owner === "foreground") this.ports.releaseClaim(id);
    }
    this.claimed.clear();
  }
}
