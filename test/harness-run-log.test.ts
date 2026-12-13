import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { summarizeAttemptUsage } from "../src/harness/copilot/run-metrics.js";
import { HarnessRunLog } from "../src/harness/run-log.js";

describe("HarnessRunLog", () => {
  it("writes prompt, events, response, and error details to disk", async () => {
    const logDir = await mkdtemp(join(tmpdir(), "reviewphin-logs-"));

    const runLog = new HarnessRunLog({
      harness: "github.copilot-sdk",
      logDir,
      prompt: "Return JSON only.",
      model: "gpt-5.4",
      logging: {
        interactionRunId: "run_123",
        interactionJobId: "job_123",
        tenantId: "tenant_123",
        sessionKind: "review",
      },
      metadata: {
        codeReviewId: 7,
        workspacePath: join("workspace", "review"),
      },
    });

    runLog.setSessionId("session_123");
    runLog.appendEvent({
      id: "event_1",
      parentId: null,
      timestamp: new Date().toISOString(),
      type: "assistant.message_delta",
      ephemeral: true,
      data: {
        messageId: "message_1",
        deltaContent: '{"overview":',
      },
    });
    runLog.setResponse({
      content:
        '{"overview":{"summary":"ok","overallSeverity":"low"},"findings":[],"priorDispositions":[]}',
      messageId: "message_1",
      requestId: "req_123",
    });
    runLog.appendStructuredOutputAttempt({
      attempt: 1,
      correctionAttempt: 0,
      durationMs: 125,
      response: {
        content: '{"overview":null}',
        messageId: "message_1",
        requestId: "req_123",
      },
      parseError: {
        reason: "schema-mismatch",
        message: "Response did not match the schema",
        zodIssues: [
          {
            code: "custom",
            path: ["overview"],
            message: "Expected an overview object",
          },
        ],
      },
      modelUsage: summarizeAttemptUsage([
        {
          type: "assistant.usage",
          data: {
            model: "gpt-5.4",
            inputTokens: 100,
            outputTokens: 20,
            duration: 120,
            cost: 1,
            copilotUsage: { totalNanoAiu: 150 },
          },
        },
      ]),
    });
    runLog.setError(
      new Error("Timeout after 60000ms waiting for session.idle"),
    );

    const logPath = await runLog.flush();
    const written = JSON.parse(await readFile(logPath, "utf8"));

    expect(logPath).toBe(join(logDir, "session.json"));
    expect(written.harness).toBe("github.copilot-sdk");
    expect(written.sessionId).toBe("session_123");
    expect(written.metadata.interactionRunId).toBe("run_123");
    expect(written.prompt).toBe("Return JSON only.");
    expect(written.events).toHaveLength(1);
    expect(written.response.content).toContain('"overview"');
    expect(written.structuredOutputAttempts).toEqual([
      expect.objectContaining({
        attempt: 1,
        correctionAttempt: 0,
        durationMs: 125,
        failure: {
          reason: "schema-mismatch",
          message: "Response did not match the schema",
          issues: ["overview: Expected an overview object"],
        },
        modelUsage: [
          expect.objectContaining({
            model: "gpt-5.4",
            inputTokens: 100,
            outputTokens: 20,
            usageUnit: "github.copilot.nano-ai-unit",
            usageAmount: 150,
          }),
        ],
      }),
    ]);
    expect(
      written.structuredOutputAttempts[0].modelUsage[0],
    ).not.toHaveProperty("premiumRequestCost");
    expect(written.error.message).toContain("Timeout after 60000ms");
  });
});
