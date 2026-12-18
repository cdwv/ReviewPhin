import { readFile, stat } from "node:fs/promises";
import { workspaceFile } from "./host-tools/workspace.js";
import { attachmentRequiresVision } from "./image-input.js";
import type { HarnessRunAttachment, HarnessRunAttachments } from "./types.js";

export interface InlineAttachmentLimits {
  maxBytes: number;
  maxTotalBytes: number;
  imageTypes: readonly string[];
}

type Selection = Extract<HarnessRunAttachment, { type: "selection" }>;
// Positions use zero-based lines and UTF-16 offsets. Preserve the original
// line breaks between the inclusive start and exclusive end.
function selectionText(
  data: Buffer,
  range: NonNullable<Selection["selection"]>,
): string {
  const text = new TextDecoder("utf-8", {
    fatal: true,
    ignoreBOM: true,
  }).decode(data);
  const { start, end } = range;
  if (start.line > end.line) throw new Error("Reversed range");
  let line = 0;
  let base = 0;
  function offset(position: typeof start) {
    if (
      !Number.isSafeInteger(position.line) ||
      position.line < 0 ||
      !Number.isSafeInteger(position.character) ||
      position.character < 0
    )
      throw new Error("Invalid position");
    while (line < position.line) {
      const next = text.indexOf("\n", base);
      if (next < 0) throw new Error("Line out of range");
      base = next + 1;
      line++;
    }
    const next = text.indexOf("\n", base);
    const limit =
      next < 0 ? text.length : next - (text[next - 1] === "\r" ? 1 : 0);
    if (position.character > limit - base)
      throw new Error("Character out of range");
    return base + position.character;
  }
  const from = offset(start);
  const to = offset(end);
  if (to < from) throw new Error("Reversed range");
  return text.slice(from, to);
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
    if (item.type === "selection") {
      let excerpt = item.text;
      if (excerpt === undefined) {
        try {
          if (!workspace || !item.selection)
            throw new Error("Missing workspace or range");
          const target = await workspaceFile(workspace, item.filePath);
          if ((await stat(target)).size > fileBudget)
            throw new Error("Source too large");
          const data = await readFile(target);
          fileBudget -= data.length;
          excerpt = selectionText(data, item.selection);
        } catch {
          text.push(
            "Selection " + item.displayName + " could not be read safely.",
          );
          continue;
        }
      }
      excerpt = excerpt.slice(0, 200000);
      const size = Buffer.byteLength(excerpt);
      if (size > Math.min(limits.maxBytes, remaining)) {
        text.push(
          "Selection omitted because the attachment limit was reached.",
        );
        continue;
      }
      remaining -= size;
      text.push("Selection " + item.displayName + ":\n" + excerpt);
      continue;
    }
    if (item.type === "directory") {
      text.push(
        `Attached directory: ${item.path}. Use the workspace tools to inspect it.`,
      );
      continue;
    }
    const path = item.path;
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
