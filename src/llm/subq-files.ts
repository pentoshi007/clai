import { createHash } from "node:crypto";
import { basename } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { ChatImage, ChatMessage } from "../types.js";
import { ProviderError, readJson } from "./http.js";

const MAX_FILE_REFS = 128;
const FILE_DEADLINE_MS = 120_000;
const extensions = new Map([
  ["image/png", "png"], ["image/jpeg", "jpg"], ["image/webp", "webp"],
  ["application/pdf", "pdf"], ["text/plain", "txt"], ["text/markdown", "md"],
  ["text/csv", "csv"], ["text/tab-separated-values", "tsv"],
  ["application/json", "json"], ["application/jsonl", "jsonl"], ["application/xml", "xml"],
  ["application/msword", "doc"],
  ["application/vnd.openxmlformats-officedocument.wordprocessingml.document", "docx"],
]);

interface SubqUploadedFile {
  id: string;
  status: "uploaded" | "processed" | "error" | null;
  expires_at?: number | null;
}

const fileRefs = new Map<string, SubqUploadedFile>();

function fileName(attachment: ChatImage): string {
  return (attachment.path && basename(attachment.path)) || `attachment.${extensions.get(attachment.mediaType.toLowerCase())}`;
}

function fileKey(baseUrl: string, apiKey: string, attachment: ChatImage): string {
  return createHash("sha256")
    .update(JSON.stringify([baseUrl, apiKey, attachment.mediaType, fileName(attachment)]))
    .update("\0").update(attachment.dataBase64).digest("hex");
}

function fileForm(attachment: ChatImage): FormData {
  const mediaType = attachment.mediaType.toLowerCase();
  if (!extensions.has(mediaType)) throw new ProviderError(`SubQ does not accept ${mediaType} attachments. Use PNG, JPEG, WebP, or a supported document.`, 415);
  const bytes = Buffer.from(attachment.dataBase64, "base64");
  const maxMiB = mediaType.startsWith("image/") ? 10 : 50;
  if (!bytes.length) throw new ProviderError(`SubQ attachment ${fileName(attachment)} is empty.`, 400);
  if (bytes.length > maxMiB * 1024 ** 2) throw new ProviderError(`SubQ attachment ${fileName(attachment)} exceeds ${maxMiB} MiB.`, 413);
  const form = new FormData();
  form.set("purpose", "assistants");
  form.set("file", new Blob([bytes], { type: mediaType }), fileName(attachment));
  return form;
}

async function uploadFile(baseUrl: string, apiKey: string, attachment: ChatImage, callerSignal: AbortSignal | undefined): Promise<SubqUploadedFile> {
  const timeout = AbortSignal.timeout(FILE_DEADLINE_MS);
  const signal = callerSignal ? AbortSignal.any([callerSignal, timeout]) : timeout;
  const headers = { authorization: `Bearer ${apiKey}`, accept: "application/json" };
  const url = `${baseUrl}/files`;
  const response = await fetch(url, { method: "POST", headers, body: fileForm(attachment), signal, redirect: "error" });
  let file = await readJson<SubqUploadedFile>(response, signal);
  if (typeof file?.id !== "string" || !file.id) throw new ProviderError("SubQ did not return an uploaded file ID.");
  const fileUrl = `${url}/${encodeURIComponent(file.id)}`;
  while (file.status !== "processed") {
    if (file.status === "error") throw new ProviderError(`SubQ could not process ${fileName(attachment)}.`, 422);
    await delay(500, undefined, { signal });
    file = await readJson<SubqUploadedFile>(await fetch(fileUrl, { headers, signal, redirect: "error" }), signal);
  }
  return file;
}

export async function subqAttachmentPart(baseUrl: string, apiKey: string, attachment: ChatImage, signal: AbortSignal | undefined): Promise<Record<string, unknown>> {
  signal?.throwIfAborted();
  const key = fileKey(baseUrl, apiKey, attachment);
  let file = fileRefs.get(key);
  if (!file || (typeof file.expires_at === "number" && file.expires_at * 1000 <= Date.now())) {
    file = await uploadFile(baseUrl, apiKey, attachment, signal);
  }
  fileRefs.delete(key);
  fileRefs.set(key, file);
  if (fileRefs.size > MAX_FILE_REFS) fileRefs.delete(fileRefs.keys().next().value!);
  const type = attachment.mediaType.toLowerCase().startsWith("image/") ? "input_image" : "input_file";
  return { type, file_id: file.id };
}

export function forgetSubqFiles(baseUrl: string, apiKey: string, messages: readonly ChatMessage[]): void {
  for (const message of messages) {
    for (const attachment of message.images ?? []) fileRefs.delete(fileKey(baseUrl, apiKey, attachment));
  }
}
