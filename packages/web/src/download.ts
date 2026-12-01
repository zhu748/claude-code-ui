// Saves a Blob or daemon file URL as a browser download.
import type { FsDownloadResult } from "@claude-ui/protocol";
import type { Request, RequestOptions } from "./client.ts";
import { t } from "./i18n.ts";

const MEDIA_URL = /^\/media\/[0-9a-f]{32}\//;

export function downloadBlob(name: string, blob: Blob): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  a.click();
  // Not in the same tick: the download may still be reading the object.
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

export const downloadText = (name: string, text: string, type = "text/plain"): void => downloadBlob(name, new Blob([text], { type }));

/** Opens a validated daemon `/media/<nonce>/<name>` URL as a browser download. */
export function triggerMediaDownload(url: string, name: string): void {
  if (!url || !MEDIA_URL.test(url)) throw new Error(t("files.download.error"));
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  document.body.append(link);
  link.click();
  link.remove();
}

/** Requests a one-connection `/media` download URL for a workspace file and triggers a native browser download. */
export async function downloadFile(
  request: <T = unknown>(msg: Request, options?: RequestOptions) => Promise<T>,
  path: string,
): Promise<FsDownloadResult> {
  const result = await request<FsDownloadResult>({ type: "fs.download", path }, { timeoutMs: 20_000 });
  triggerMediaDownload(result?.url, result?.name ?? "");
  return result;
}
