import { processAlive } from "../../os/process-tree.js";
import { ClaimLedger, claimLedgerFile } from "./claim-ledger.js";

const RECHECK_MS = 5_000;

interface Mark {
  readonly pid: number;
  readonly root: string;
}

export class ElsewhereRuns {
  private readonly marks = new Map<string, Mark>();
  private timer?: ReturnType<typeof setInterval> | undefined;
  private disposed = false;

  constructor(
    private readonly session: string,
    private readonly runsHere: (id: string) => boolean,
    private readonly changed: (id: string, pid: number | undefined) => void,
  ) {}

  pid(id: string): number | undefined {
    return this.marks.get(id)?.pid;
  }

  livePid(id: string): number | undefined {
    const pid = this.pid(id);
    if (pid === undefined || processAlive(pid)) return pid;
    this.clear(id);
    return undefined;
  }

  async watch(id: string, root: string): Promise<void> {
    const found = await Promise.resolve()
      .then(() => new ClaimLedger(claimLedgerFile(root)).liveElsewhere(this.session, id))
      .catch(() => undefined);
    if (this.disposed) return;
    if (!found || this.runsHere(id)) {
      this.clear(id);
      return;
    }
    if (this.pid(id) === found.pid) {
      this.changed(id, found.pid);
      return;
    }
    this.marks.set(id, { pid: found.pid, root });
    this.timer ??= setInterval(() => this.recheck(), RECHECK_MS);
    this.timer.unref();
    this.changed(id, found.pid);
  }

  dispose(): void {
    this.disposed = true;
    this.marks.clear();
    this.stopTimer();
  }

  private recheck(): void {
    for (const [id, { root }] of this.marks) void this.watch(id, root);
  }

  private clear(id: string): void {
    if (!this.marks.delete(id)) return;
    if (!this.marks.size) this.stopTimer();
    this.changed(id, undefined);
  }

  private stopTimer(): void {
    clearInterval(this.timer);
    this.timer = undefined;
  }
}
