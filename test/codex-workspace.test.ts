import {
  mkdir,
  mkdtemp,
  readFile,
  symlink,
  writeFile,
  rm,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { repositoryTools } from "../src/harness/host-tools/repository.js";
import { prepareInlineAttachments } from "../src/harness/inline-attachments.js";
import { codexDefinition } from "../src/harness/codex/definition.js";
import { readWorkspaceFile } from "../src/harness/host-tools/workspace.js";

describe("Codex workspace read", () => {
  it("reads files in the workspace but rejects traversal and symlink escapes", async () => {
    const root = await mkdtemp(join(tmpdir(), "reviewphin-workspace-"));
    try {
      await writeFile(join(root, "example.ts"), "export const example = 1;\n");
      await symlink(tmpdir(), join(root, "escape"), "junction");
      expect(await readWorkspaceFile(root, "example.ts")).toBe(
        await readFile(join(root, "example.ts"), "utf8"),
      );
      await expect(readWorkspaceFile(root, "../outside")).rejects.toThrow();
      await expect(
        readWorkspaceFile(root, "escape/example.ts"),
      ).rejects.toThrow();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

it("keeps caller patterns, links and attachments inside the workspace and out of Git metadata", async () => {
  const parent = await mkdtemp(join(tmpdir(), "reviewphin-paths-"));
  const root = join(parent, "workspace");
  try {
    for (const path of [".git", "sub/.git", "sub/.Git", "src"]) {
      await mkdir(join(root, path), { recursive: true });
      await writeFile(
        join(root, path, "data"),
        path === "src" ? "needle allowed" : "needle private",
      );
    }
    await writeFile(join(parent, "outside"), "needle private");
    await symlink(parent, join(root, "escape"), "junction");
    const [list, search] = repositoryTools(
      root,
      ["glob", "rg"],
      "rg",
      new AbortController().signal,
    );
    for (const pattern of [
      "{..,src}/*",
      "{/etc,/app}/*",
      "../*",
      "/tmp/*",
      "C:/tmp/*",
      "..\\*",
    ]) {
      await expect(list!.handler({ pattern })).rejects.toThrow(
        "Invalid pattern",
      );
      await expect(
        search!.handler({ query: "needle", pattern }),
      ).rejects.toThrow("Invalid pattern");
    }
    expect(await list!.handler({ pattern: "**/*" })).toBe("src/data");
    expect(
      await search!.handler({ pattern: ".git/data", query: "needle" }),
    ).toBe("");
    const found = await search!.handler({ query: "needle" });
    expect(found).toContain("needle allowed");
    expect(found).not.toContain("private");
    for (const path of [
      ".git/data",
      "sub/.Git/data",
      "escape/outside",
      "../outside",
    ]) {
      await expect(readWorkspaceFile(root, path)).rejects.toThrow();
      expect(
        (
          await prepareInlineAttachments(
            [{ type: "file", path }],
            root,
            codexDefinition.capabilities.inlineAttachments,
          )
        ).text,
      ).toContain("could not be read safely");
    }
    await writeFile(join(root, "reviewphin-nonexistent-rg.exe"), "untrusted");
    const [missing] = repositoryTools(
      root,
      ["rg"],
      "reviewphin-nonexistent-rg",
      new AbortController().signal,
    );
    await expect(missing!.handler({ query: "needle" })).rejects.toThrow(
      "REVIEWPHIN_RIPGREP_PATH",
    );
  } finally {
    await rm(parent, { recursive: true, force: true });
  }
});
