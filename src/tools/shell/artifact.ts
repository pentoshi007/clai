import { randomUUID } from "node:crypto";
import { createWriteStream, type WriteStream } from "node:fs";
import { lstat, mkdir, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { getArtifactDir } from "../../store/paths.js";
import { shouldSaveToolOutput } from "../../store/config/settings.js";
import { formatRuntimeError } from "../../os/runtime-error.js";
import type { ToolResult } from "../../types.js";
import { safeArtifactName } from "./artifact-name.js";
import { redactArtifactInPlace } from "./internals.js";

export interface ShellArtifact {
  write(text: string): void;
  end(): void;
  finalize(result: ToolResult): Promise<ToolResult>;
}

function unsavedOutput(result: ToolResult, failure: unknown): ToolResult {
  const code = failure && typeof failure === "object" && "code" in failure ? String(failure.code) : "UNKNOWN";
  const safeCode = /^[A-Z0-9_]+$/.test(code) ? code : "UNKNOWN";
  return {
    ...result,
    warning: `Full output could not be saved. ${formatRuntimeError(failure)} Only the bounded preview is available.`,
    output: `${result.output}${result.output ? "\n" : ""}[Full output could not be saved (${safeCode}). Only the bounded preview is available.]`,
  };
}

async function removePartial(path: string): Promise<void> {
  const info = await lstat(path).catch(() => undefined);
  if (info?.isFile()) await rm(path, { force: true }).catch(() => redactArtifactInPlace(path));
}

export async function openArtifact(command: string, override?: string): Promise<ShellArtifact | undefined> {
  if (!shouldSaveToolOutput(override !== undefined)) return;
  const path = override ?? join(getArtifactDir(),
    `${new Date().toISOString().replace(/[:.]/g, "-")}-${randomUUID().slice(0, 8)}-${safeArtifactName(command)}.txt`);
  let stream: WriteStream;
  try {
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    stream = createWriteStream(path, { flags: override === undefined ? "wx" : "w", mode: 0o600 });
  } catch (error) {
    return { write() {}, end() {}, async finalize(result) { return unsavedOutput(result, error); } };
  }
  let opened = false;
  let failure: unknown;
  stream.once("open", () => { opened = true; });
  const completed = new Promise<void>((resolve) => {
    stream.on("error", error => { failure ??= error; });
    stream.once("close", () => {
      if (!stream.writableFinished) failure ??= new Error("Output artifact closed before flushing");
      resolve();
    });
  });
  const end = (): void => {
    if (stream.writableEnded || stream.destroyed) return;
    try { stream.end(); } catch (error) {
      failure ??= error;
      stream.destroy();
    }
  };
  return {
    write(text) {
      if (!stream.writable || failure !== undefined) return;
      try { stream.write(text); } catch (error) {
        failure ??= error;
        stream.destroy();
      }
    },
    end,
    async finalize(result) {
      end();
      await completed;
      const transferred = result.backgroundJob && override === undefined;
      if (transferred || failure !== undefined) {
        if (opened) await removePartial(path);
        return transferred ? result : unsavedOutput(result, failure);
      }
      await redactArtifactInPlace(path);
      return { ...result, outputPath: path };
    },
  };
}
