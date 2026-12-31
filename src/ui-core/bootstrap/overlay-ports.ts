
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { formatOperationReview, reviewDisplayText } from "../../app/operation-review.js";
import { resolveFsToolPath } from "../../tools/fs.js";
import type { ToolCall } from "../../types.js";
import type { ConfirmationPort, ToolConfirmationContext } from "../../app/ports/confirm-port.js";
import type { SecretPort } from "../../app/ports/secret-port.js";
import type { QuestionPort } from "../../app/ports/question-port.js";
import { promptTitle } from "../rendering/prompt-title.js";
import type { OverlayController } from "../controllers/overlay-controller.js";
import {
  PENTEST_PROMPT_TEXT,
  agentSwitchPromptText,
  deletePromptText,
  toolPromptText,
} from "../../app/confirm-prompt-text.js";

const PREVIEW_MAX_BYTES = 256 * 1024;

function expandUserPath(path: string): string {
  if (path.startsWith("~/") || path.startsWith("~\\")) {
    return resolve(homedir(), path.slice(2));
  }
  if (path === "~") return homedir();
  return path;
}

export async function loadDeletePreview(path: string): Promise<string> {
  const resolved = resolveFsToolPath(expandUserPath(path));
  try {
    const buf = await readFile(resolved);
    const head = buf.subarray(0, PREVIEW_MAX_BYTES);
    let nuls = 0;
    for (let i = 0; i < head.length; i += 1) {
      if (head[i] === 0) nuls += 1;
    }
    if (nuls > 0 && nuls / Math.max(1, head.length) > 0.01) {
      return (
        `File: ${resolved}\nSize: ${buf.length} bytes\n\n` +
        `(binary or non-text content — not shown as UTF-8)\n` +
        `Approve with y to delete, or n/esc to cancel.`
      );
    }
    let text = new TextDecoder("utf-8", { ignoreBOM: true }).decode(head, { stream: head.length < buf.length });
    if (buf.length > PREVIEW_MAX_BYTES) {
      text +=
        `\n\n… truncated preview (${PREVIEW_MAX_BYTES} of ${buf.length} bytes). ` +
        `Full file still on disk until you approve delete.`;
    }
    return `File: ${resolved}\nSize: ${buf.length} bytes\n\n${text}`;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return (
      `File: ${resolved}\n\n(could not read for preview: ${msg})\n` +
      `You can still approve delete with y, or cancel with n/esc.`
    );
  }
}

export function createOverlayConfirmPort(overlay: OverlayController): ConfirmationPort {
  return {
    async confirmTool(call: ToolCall, context?: ToolConfirmationContext): Promise<boolean> {
      const reason = context?.reason || "This tool requires approval under the current permission policy.";
      const operation = formatOperationReview(call);
      const review = reason
        ? { ...operation, body: `Reason: ${reviewDisplayText(reason)}\n\n${operation.body}` }
        : operation;
      const isDelete = call.name === "fs.delete";
      const path =
        typeof call.args.path === "string" ? call.args.path.trim() : "";
      if (isDelete && path) {
        const prompt = deletePromptText(path, { viewHint: true });
        const request = { kind: "tool" as const, prompt, reason, viewPath: path, review };
        return overlay.openConfirm(
          request,
          undefined,
          () => {
            void (async () => {
              const body = await loadDeletePreview(path);
              const state = overlay.getState();
              if (state.kind !== "confirm" || state.request !== request) return;
              overlay.openPager(review.title, `${review.body}\n\nExisting deletion target (content preview limited to ${PREVIEW_MAX_BYTES} bytes):\n${reviewDisplayText(body)}`, undefined, path, "plain");
            })();
          },
        );
      }
      const prompt = toolPromptText(call);
      if (!context?.requester) return overlay.openConfirm({ kind: "tool", prompt, reason, review });
      const title = promptTitle(context, call.name);
      const request = { ...context, kind: "tool" as const, prompt: `${title}\n${reason}\n${prompt}`, review };
      return await overlay.queuePrompt(request, () => overlay.openConfirm(request)) ?? false;
    },
    async confirmPentest(call?: ToolCall): Promise<boolean> {
      return overlay.openConfirm({
        kind: "pentest",
        prompt: PENTEST_PROMPT_TEXT,
        review: call ? formatOperationReview(call) : undefined,
      });
    },
    async confirmAgentSwitch(info: { reason: string; tools: string[] }): Promise<boolean> {
      return overlay.openConfirm({
        kind: "switch",
        prompt: agentSwitchPromptText(info),
      });
    },
  };
}

export function createOverlayQuestionPort(overlay: OverlayController): QuestionPort["ask"] {
  return request => {
    const view = { ...request, requester: request.requester ?? "main" as const };
    return overlay.queuePrompt(view, () => overlay.openQuestions(view));
  };
}

export function createOverlaySecretPort(overlay: OverlayController): SecretPort["request"] {
  return request => {
    const review = request.operation ? formatOperationReview(request.operation) : { title: `Review · ${request.title}`, body: reviewDisplayText(request.prompt) };
    const view = { ...request, requester: request.requester ?? "main" as const, review };
    return overlay.queuePrompt(view, () => overlay.openSecret(view));
  };
}
