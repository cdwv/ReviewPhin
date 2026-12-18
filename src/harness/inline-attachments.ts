import { readFile, stat } from "node:fs/promises";
import { workspaceFile } from "./host-tools/workspace.js";
import type { HarnessRunAttachments } from "./types.js";

import { attachmentRequiresVision } from "./image-input.js";
export interface InlineAttachmentLimits {
  maxBytes: number;
  maxTotalBytes: number;
  imageTypes: readonly string[];
}

/** Resolve workspace references only for transports that require inline input. */
export async function prepareInlineAttachments(
  attachments: HarnessRunAttachments,
  workspace: string | undefined,
  limits: InlineAttachmentLimits,
) {
  let remaining = limits.maxTotalBytes;
  let fileBudget = limits.maxTotalBytes;
  const text: string[] = [];
  const images: HarnessRunAttachments = [];
  for (const item of attachments) {
    if (item.type === "blob") {
      if (
        attachmentRequiresVision(item) &&
        Buffer.byteLength(item.data, "base64") <= limits.maxTotalBytes
      ) {
        images.push(item);
        continue;
      }

      if (
        Buffer.byteLength(item.data, "base64") >
        Math.min(remaining, limits.maxBytes)
      ) {
        text.push(
          `Attachment ${item.displayName ?? "blob"} was too large to include.`,
        );
        continue;
      }
      const data = Buffer.from(item.data, "base64");
      remaining -= data.length;
      if (
        item.mimeType.startsWith("text/") ||
        item.mimeType === "application/json"
      )
        text.push(
          `Attachment ${item.displayName ?? "text"}:\n${data.toString("utf8").slice(0, 200000)}`,
        );
      else
        text.push(
          `Attachment ${item.displayName ?? "blob"} has unsupported type ${item.mimeType}.`,
        );
      continue;
    }
    if (item.type === "selection" && item.text !== undefined) {
      const excerpt = item.text.slice(0, 200000);
      if (Buffer.byteLength(excerpt) > Math.min(limits.maxBytes, remaining)) {
        text.push(
          "Selection omitted because the attachment limit was reached.",
        );
        continue;
      }
      remaining -= Buffer.byteLength(excerpt);
      text.push(`Selection ${item.displayName}:\n${excerpt}`);
      continue;
    }
    if (item.type === "directory") {
      text.push(
        `Attached directory: ${item.path}. Use the workspace tools to inspect it.`,
      );
      continue;
    }
    const path = item.type === "selection" ? item.filePath : item.path;
    if (!workspace) {
      text.push(`Attachment ${path} is unavailable without a workspace.`);
      continue;
    }
    try {
      const target = await workspaceFile(workspace, path);
      const info = await stat(target);
      const image = attachmentRequiresVision({
        type: "file",
        path,
        displayName: item.displayName ?? path,
      });
      if (
        !info.isFile() ||
        info.size > fileBudget ||
        (!image && info.size > Math.min(remaining, limits.maxBytes))
      )
        throw new Error("not a regular file or too large");
      const data = await readFile(target);
      fileBudget -= data.length;
      if (image) {
        const extension = (
          path.match(/\.(\w+)$/)?.[1] ?? "unknown"
        ).toLowerCase();
        const mimeType = "image/" + (extension === "jpg" ? "jpeg" : extension);
        images.push({
          type: "blob",
          mimeType,
          displayName: item.displayName ?? path,
          data: data.toString("base64"),
        });
        continue;
      }
      remaining -= data.length;
      text.push(
        `Attachment ${item.displayName ?? path}:\n${data.toString("utf8").slice(0, 200000)}`,
      );
    } catch {
      text.push(`Attachment ${path} could not be read safely.`);
    }
  }
  return { text: text.join("\n\n"), images, remaining };
}
