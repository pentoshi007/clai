import { fileKey } from "../../tools/fs.js";

const COMMAND_CHARS = 80;

interface Waiter {
  readonly holder: string;
  readonly grant: () => void;
}

interface Lane {
  holder: string;
  readonly waiters: Waiter[];
}

const lanes = new Map<string, Lane>();

export const laneHolder = (title: string, command: string): string => `"${title}": ${command.slice(0, COMMAND_CHARS)}`;

export const laneNotice = (holder: string): string => `Waiting for the verification lane (held by ${holder})`;

function handOver(key: string, lane: Lane): void {
  const next = lane.waiters.shift();
  if (!next) {
    lanes.delete(key);
    return;
  }
  lane.holder = next.holder;
  next.grant();
}

function releaser(key: string, lane: Lane): () => void {
  let released = false;
  return () => {
    if (released) return;
    released = true;
    handOver(key, lane);
  };
}

function wait(key: string, lane: Lane, holder: string, signal: AbortSignal): Promise<() => void> {
  return new Promise((resolve, reject) => {
    const onAbort = (): void => {
      lane.waiters.splice(lane.waiters.indexOf(waiter), 1);
      reject(signal.reason);
    };
    const waiter: Waiter = {
      holder,
      grant: () => {
        signal.removeEventListener("abort", onAbort);
        resolve(releaser(key, lane));
      },
    };
    lane.waiters.push(waiter);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

export async function acquireVerificationLane(root: string, holder: string, signal: AbortSignal, onWait: (holder: string) => void): Promise<() => void> {
  signal.throwIfAborted();
  const key = fileKey(root);
  const lane = lanes.get(key);
  if (!lane) {
    const created: Lane = { holder, waiters: [] };
    lanes.set(key, created);
    return releaser(key, created);
  }
  onWait(lane.holder);
  return wait(key, lane, holder, signal);
}
