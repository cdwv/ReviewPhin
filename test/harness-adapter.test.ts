import { rm } from "node:fs/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import { summarizeHarnessSession } from "../src/harness/run-metrics.js";
import { setupHarness } from "./helpers/harness.js";

describe("shared harness sessions", () => {
  afterEach(() => vi.restoreAllMocks());

  it("retries within the overall budget and replays raw events with the same adapter", async ({
    onTestFinished,
  }) => {
    const { root, runtime, spec, adapter, send, close, onMetrics, readLog } =
      await setupHarness();
    onTestFinished(() => rm(root, { recursive: true, force: true }));
    const clock = vi.spyOn(Date, "now").mockReturnValue(10000);
    send
      .mockImplementationOnce(async () => {
        clock.mockReturnValue(10800);
        return { messageId: "1", requestId: null, content: "invalid" };
      })
      .mockResolvedValueOnce({
        messageId: "2",
        requestId: null,
        content: '{"valid":true}',
      });

    const result = await runtime.run(spec);
    expect(result.parsed).toEqual({ valid: true });
    expect(send).toHaveBeenNthCalledWith(1, {
      prompt: "Review",
      attachments: spec.attachments,
      deadlineAt: 11000,
    });
    expect(send).toHaveBeenNthCalledWith(2, {
      prompt: expect.stringContaining("Structured output correction"),
      deadlineAt: 11500,
    });
    expect(close).toHaveBeenCalledOnce();
    const log = await readLog();
    expect(log.harness).toBe("test.fixture");
    expect(log.evidence?.results[0]?.content).toBe("fixture.started");
    expect(log.events).toEqual([
      { type: "fixture.started", payload: { count: 7 } },
    ]);
    expect(log.structuredOutputAttempts).toHaveLength(2);
    expect(onMetrics).toHaveBeenCalledOnce();
    expect(onMetrics).toHaveBeenCalledWith(
      summarizeHarnessSession(log, [adapter]),
    );
    expect(
      summarizeHarnessSession({ ...log, harness: "unknown" }, [adapter]),
    ).toBeNull();
  });

  it.for(["setup", "vision discovery", "session", "cleanup"])(
    "bounds %s and disposes late sessions",
    async (phase, { onTestFinished }) => {
      const { root, adapter, spec, runtime, close, send } =
        await setupHarness();
      onTestFinished(() => rm(root, { recursive: true, force: true }));
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      onTestFinished(() => {
        vi.useRealTimers();
      });
      const deferred = () => {
        let resolve!: () => void;
        const promise = new Promise<void>((done) => {
          resolve = done;
        });
        return { resolve, promise };
      };
      const started = deferred();
      const gate = deferred();
      const hang = async () => {
        started.resolve();
        await gate.promise;
      };
      const open = adapter.openSession;
      let opening: AbortSignal | undefined;
      adapter.openSession = async (input) => {
        opening = input.signal;
        if (phase === "setup") await hang();
        const session = await open(input);
        if (phase === "vision discovery")
          session.getVisionSupport = async () => {
            await hang();
            return null;
          };
        return session;
      };
      send.mockImplementation(async () => {
        if (phase === "session") await hang();
        return { messageId: "ok", requestId: null, content: '{"valid":true}' };
      });
      if (phase === "cleanup") close.mockImplementation(hang);
      const run = runtime.run({
        ...spec,
        attachments: [{ type: "file", path: "picture.png" }],
      });
      const result =
        phase === "cleanup"
          ? expect(run).resolves.toMatchObject({ parsed: { valid: true } })
          : expect(run).rejects.toThrow(
              phase +
                " deadline exceeded (" +
                (phase === "session" ? 1000 : 60000) +
                " ms)",
            );
      await started.promise;
      await vi.advanceTimersByTimeAsync(61000);
      await result;
      if (phase === "setup") expect(opening?.aborted).toBe(true);
      gate.resolve();
      await vi.advanceTimersByTimeAsync(0);
      expect(close).toHaveBeenCalledOnce();
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it("rejects undeclared and deprecated usage units during replay", async ({
    onTestFinished,
  }) => {
    const { root, runtime, spec, adapter, send, readLog } =
      await setupHarness();
    onTestFinished(() => rm(root, { recursive: true, force: true }));
    send.mockResolvedValueOnce({
      messageId: "ok",
      requestId: null,
      content: '{"valid":true}',
    });
    await runtime.run(spec);
    const log = await readLog();
    for (const usageUnits of [
      [],
      adapter.usageUnits.map((unit) => ({ ...unit, deprecated: true })),
    ]) {
      expect(() =>
        summarizeHarnessSession(log, [{ ...adapter, usageUnits }]),
      ).toThrow("unsupported usage unit");
    }
  });

  it("never sends a request to a fallback adapter for an unknown harness", async ({
    onTestFinished,
  }) => {
    const { root, runtime, spec, send } = await setupHarness();
    onTestFinished(() => rm(root, { recursive: true, force: true }));
    await expect(
      runtime.run({
        ...spec,
        modelConfig: {
          ...spec.modelConfig,
          modelProfileName: "team",
          harness: "absent",
        },
      }),
    ).rejects.toMatchObject({
      name: "ModelProfileConfigurationError",
      message: expect.stringMatching(/team.*absent/),
    });
    expect(send).not.toHaveBeenCalled();
  });

  it("closes, logs and records usage even if sending fails", async ({
    onTestFinished,
  }) => {
    const { root, runtime, spec, send, close, onMetrics, readLog } =
      await setupHarness();
    onTestFinished(() => rm(root, { recursive: true, force: true }));
    send.mockRejectedValue(new Error("fixture failed"));
    await expect(runtime.run(spec)).rejects.toThrow("fixture failed");
    expect(send).toHaveBeenCalledOnce();
    expect(close).toHaveBeenCalledOnce();
    expect((await readLog()).error?.message).toBe("fixture failed");
    expect(onMetrics).toHaveBeenCalledWith({
      harness: "test.fixture",
      harnessSessionKey: "fixture-1",
      sessionType: "review",
      metrics: expect.objectContaining({ inputTokens: 7, assistantCalls: 1 }),
    });
  });
});
