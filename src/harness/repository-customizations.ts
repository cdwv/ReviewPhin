import { lstat, readdir, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";

import {
  DEFAULT_REPOSITORY_INSTRUCTION_FILES,
  DEFAULT_REPOSITORY_INSTRUCTION_DIRECTORY,
} from "./workspace.js";
import { readWorkspaceFile } from "./host-tools/workspace.js";

export const REVIEWPHIN_DIRECTORY = ".reviewphin";
export const MAX_REVIEWPHIN_INSTRUCTION_BYTES = 256 * 1024;

export interface RepositoryCustomizations {
  instructionDirectories: string[];
  skillDirectories: string[];
  instructions?: string;
}

export function isReviewPhinPath(path: string): boolean {
  return (
    path.startsWith(`${REVIEWPHIN_DIRECTORY}/`) &&
    !path.includes("\\") &&
    !path.includes("\0") &&
    !path
      .split("/")
      .some(
        (part) => !part || part === "." || part === ".." || part.includes(":"),
      )
  );
}

/** Locate the repository guidance and skill directories for the selected harness. */
export async function loadRepositoryCustomizations(
  workingDirectory?: string,
  options?: {
    delivery: "native" | "inline";
    advertiseSkills: boolean;
    onTruncated: () => void;
  },
): Promise<RepositoryCustomizations | undefined> {
  if (!workingDirectory) return undefined;
  const root = resolve(workingDirectory, REVIEWPHIN_DIRECTORY);
  const dedicated = await inspectDirectory(root);
  if (!dedicated && options?.delivery !== "inline") return undefined;
  const files: string[] = [];
  if (dedicated)
    await inspectTree(workingDirectory, REVIEWPHIN_DIRECTORY, files);
  const skillDirectories =
    dedicated && (await inspectDirectory(join(root, "skills")))
      ? [join(root, "skills")]
      : [];
  let instructions = dedicated ? await dedicatedInstructions(root) : undefined;
  if (options?.delivery === "inline") {
    instructions = await renderInstructions(
      workingDirectory,
      files,
      instructions,
      options.advertiseSkills,
      options.onTruncated,
    );
    if (!dedicated && !instructions) return undefined;
  }
  return {
    instructionDirectories: dedicated ? [root] : [],
    skillDirectories,
    ...(instructions?.trim() ? { instructions } : {}),
  };
}

async function dedicatedInstructions(root: string) {
  try {
    const path = join(root, "AGENTS.md");
    if ((await lstat(path)).size > MAX_REVIEWPHIN_INSTRUCTION_BYTES) {
      throw new Error(
        ".reviewphin/AGENTS.md exceeds the 256 KiB instruction limit",
      );
    }
    return await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

async function metadata(path: string) {
  try {
    const info = await lstat(path);
    if (info.isSymbolicLink())
      throw new Error(
        "Symbolic links are not supported in repository guidance: " + path,
      );
    return info;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

async function inspectDirectory(path: string) {
  return (await metadata(path))?.isDirectory() ?? false;
}

// Never descend into a linked directory, including a parent of shared rules.
async function inspectTree(root: string, directory: string, files: string[]) {
  const pending = [directory];
  while (pending.length) {
    const current = pending.pop()!;
    for (const name of await readdir(join(root, current))) {
      const path = current + "/" + name;
      const info = await metadata(join(root, path));
      if (info?.isDirectory()) pending.push(path);
      else if (!info?.isFile())
        throw new Error("Not a regular customization file: " + path);
      else if (
        path.endsWith(".instructions.md") ||
        /^\.reviewphin\/skills\/[^/]+\/SKILL\.md$/.test(path)
      )
        files.push(path);
    }
  }
}

async function renderInstructions(
  root: string,
  files: string[],
  main: string | undefined,
  advertiseSkills: boolean,
  onTruncated: () => void,
) {
  const hasGithub = await inspectDirectory(join(root, ".github"));
  if (
    hasGithub &&
    (await inspectDirectory(
      join(root, DEFAULT_REPOSITORY_INSTRUCTION_DIRECTORY),
    ))
  )
    await inspectTree(root, DEFAULT_REPOSITORY_INSTRUCTION_DIRECTORY, files);
  const shared: string[] = [];
  for (const path of DEFAULT_REPOSITORY_INSTRUCTION_FILES) {
    if (path.startsWith(".github/") && !hasGithub) continue;
    if ((await metadata(join(root, path)))?.isFile()) shared.push(path);
  }
  const parts: string[] = [];
  let remaining = 64 * 1024;
  function append(text: string) {
    const data = Buffer.from((parts.length ? "\n\n" : "") + text);
    if (data.length > remaining) onTruncated();
    parts.push(
      data
        .subarray(0, remaining)
        .toString()
        .replace(/\uFFFD$/, ""),
    );
    remaining -= Math.min(remaining, data.length);
  }
  if (main) append(main);
  const sorted = files.sort();
  const rules = sorted.filter((path) => path.endsWith(".instructions.md"));
  const skills = advertiseSkills
    ? sorted.filter((path) => path.endsWith("/SKILL.md"))
    : [];
  for (const path of [...shared, ...rules, ...skills]) {
    if (!remaining) break;
    const text = await readWorkspaceFile(root, path);
    if (path.endsWith("/SKILL.md")) {
      const header = text.match(/^---\s*\n([\s\S]*?)\n---/);
      if (header)
        append(
          `Available review skill (${path}). Read the file using view when relevant.\n${header[0]}`,
        );
    } else
      append(
        `Review instructions from ${path}. Honor any applyTo scope in the frontmatter.\n${text}`,
      );
  }
  return parts.join("");
}
