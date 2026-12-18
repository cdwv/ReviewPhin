import { describe, expect, it } from "vitest";
import { CodexProtocol } from "../src/harness/codex/app-server-client.js";

describe("Codex app-server protocol", () => {
  it("returns a completed agent response from a running app server", async () => {
    const server = new CodexProtocol({
      command: process.execPath,
      args: ["test/fixtures/codex-app-server.mjs"],
      timeoutMs: 3000,
      onToolCall: async () => "ok",
    });
    try {
      await server.initialize();
      const threadId = await server.startThread({});
      expect(await server.turn(threadId, "hello")).toBe('{"answer":42}');
    } finally {
      await server.close();
    }
  });

  it("forwards requested tools and returns their result to the server", async () => {
    const calls: unknown[] = [];
    const server = new CodexProtocol({
      command: process.execPath,
      args: ["test/fixtures/codex-app-server.mjs"],
      timeoutMs: 3000,
      onToolCall: async (name, args) => {
        calls.push({ name, args });
        return "file content";
      },
    });
    try {
      await server.initialize();
      const threadId = await server.startThread({});
      expect(await server.turn(threadId, "tool")).toBe("file content");
      expect(calls).toEqual([{ name: "view", args: { path: "file.ts" } }]);
    } finally {
      await server.close();
    }
  });
});

it("fails promptly when the executable is missing", async () => {
  await expect(
    (async () => {
      const server = new CodexProtocol({
        command: "reviewphin-missing-codex-63.exe",
        args: [],
        timeoutMs: 30000,
        onToolCall: async () => "",
      });
      try {
        await server.initialize();
      } finally {
        await server.close();
      }
    })(),
  ).rejects.toThrow("CODEX_CLI_PATH");
}, 3000);

it.each(["no-ack", "no-finish", "exit"])(
  "bounds %s and closes the process",
  async (prompt) => {
    const server = new CodexProtocol({
      command: process.execPath,
      args: ["test/fixtures/codex-app-server.mjs"],
      timeoutMs: 30000,
      onToolCall: async () => "",
    });
    try {
      await server.initialize();
      const turn = server.turn("thread-1", prompt, {
        deadlineAt: Date.now() + (prompt === "exit" ? 3000 : 100),
      });
      if (prompt === "exit") {
        await expect(turn).rejects.toThrow(
          /exit diagnostic token=\[redacted\]/,
        );
        await expect(server.startThread({})).rejects.toThrow("exited");
      } else await expect(turn).rejects.toThrow("timed out");
    } finally {
      await server.close();
    }
  },
  5000,
);
