import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);
let repair = false;
let instructions = "";
let count = 0;
const finish = (text) => {
  count += 1;
  send({
    method: "thread/tokenUsage/updated",
    params: {
      tokenUsage: {
        total: {
          inputTokens: count * 20,
          outputTokens: count * 3,
          cachedInputTokens: 2,
          cacheWriteInputTokens: 1,
          reasoningOutputTokens: 1,
        },
      },
    },
  });
  send({
    method: "item/completed",
    params: { turnId: "turn-1", item: { type: "agentMessage", text } },
  });
  send({
    method: "turn/completed",
    params: { turn: { id: "turn-1", status: "completed" } },
  });
};
createInterface({ input: process.stdin }).on("line", (line) => {
  const request = JSON.parse(line);
  if ((request.id === 999 || request.id === "memory-call") && request.result)
    finish(request.result.contentItems[0].text);
  if (request.method === "config/read")
    send({
      id: request.id,
      result: { config: { mcp_servers: { fixture: {} } } },
    });
  if (request.method === "initialize") send({ id: request.id, result: {} });

  if (request.method === "account/login/start") {
    if (request.params.apiKey !== "fixture-key") process.exit(1);
    writeFileSync(join(process.env.CODEX_HOME, "auth.json"), "isolated");
    send({ id: request.id, result: { type: "apiKey" } });
  }
  if (request.method === "model/list")
    send({
      id: request.id,
      result: {
        nextCursor: null,
        data: [
          {
            id: "fixture",
            displayName: "Fixture",
            supportedReasoningEfforts: [{ reasoningEffort: "high" }],
            defaultReasoningEffort: "high",
            inputModalities: ["text", "image"],
          },
        ],
      },
    });
  if (request.method === "turn/interrupt") send({ id: request.id, result: {} });
  if (request.method === "thread/start") {
    if (
      request.params.sandbox &&
      (request.params.config.mcp_servers.fixture.enabled !== false ||
        request.params.environments.length ||
        request.params.approvalPolicy !== "never" ||
        request.params.sandbox !== "read-only" ||
        !request.params.ephemeral)
    )
      process.exit(3);
    instructions = request.params.developerInstructions ?? "";
    send({ id: request.id, result: { thread: { id: "thread-1" } } });
  }
  if (request.method === "turn/start") {
    const text = request.params.input[0].text;
    if (text === "no-ack") return;
    if (text === "exit") {
      process.stderr.write("exit diagnostic token=private");
      process.exit(2);
    }
    send({ id: request.id, result: { turn: { id: "turn-1" } } });
    if (text === "no-finish") return;
    if (text === "environment")
      return finish(
        JSON.stringify({
          home: process.env.CODEX_HOME,
          secret: process.env.REVIEWPHIN_TEST_SECRET,
        }),
      );
    if (request.params.input[0].text === "instructions") {
      finish(instructions);
      return;
    }
    if (request.params.input[0].text.startsWith("attachments")) {
      finish(JSON.stringify(request.params.input));
      return;
    }
    if (request.params.input[0].text === "invalid") {
      repair = true;
      finish("not json");
      return;
    }
    if (repair) {
      repair = false;
      finish('{"answer":42}');
      return;
    }
    if (request.params.input[0].text === "tool") {
      send({
        id: 999,
        method: "item/tool/call",
        params: { tool: "view", arguments: { path: "file.ts" } },
      });
      return;
    }
    if (request.params.input[0].text === "search") {
      send({
        id: 999,
        method: "item/tool/call",
        params: {
          tool: "rg",
          arguments: { query: "needle.+ok", pattern: "*.ts" },
        },
      });
      return;
    }
    if (request.params.input[0].text === "memory") {
      send({
        id: "memory-call",
        method: "item/tool/call",
        params: {
          tool: "add_memory_entry",
          arguments: { memory: "Use UTC", rationale: "Team convention" },
        },
      });
      return;
    }
    finish('{"answer":42}');
  }
});
