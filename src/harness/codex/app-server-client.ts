import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface } from "node:readline";

import { codexEnvironment, codexExecutable } from "./process.js";
import { evidenceLimits } from "../run-log.js";
import { isInspectionTool } from "../registry.js";
import type { HarnessEvent } from "../types.js";
import { z } from "zod";

const messageSchema = z.object({
  id: z.union([z.number(), z.string()]).optional(),
  method: z.string().optional(),
  params: z.unknown().optional(),
  result: z.unknown().optional(),
  error: z.object({ message: z.string() }).optional(),
});
type Message = z.infer<typeof messageSchema>;
const threadResult = z.object({
  model: z.string().optional(),
  thread: z.object({ id: z.string() }),
});
const turnResult = z.object({ turn: z.object({ id: z.string() }) });
const toolParams = z.object({
  callId: z.string().optional(),
  tool: z.string(),
  arguments: z.unknown(),
});
const itemParams = z.object({
  turnId: z.string(),
  item: z.object({ type: z.string(), text: z.string().optional() }),
});
const completedParams = z.object({
  turn: z.object({
    id: z.string(),
    status: z.string(),
    error: z.object({ message: z.string() }).nullable().optional(),
  }),
});

/** One bounded app-server process per harness run. */
export class CodexProtocol {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly pending = new Map<
    number,
    { resolve: (value: unknown) => void; reject: (error: Error) => void }
  >();
  private readonly completed = new Map<
    string,
    { text: string; error?: string }
  >();
  private readonly waiters = new Map<
    string,
    { resolve: (value: string) => void; reject: (error: Error) => void }
  >();
  private readonly messages = new Map<string, string>();
  private nextId = 1;
  private readonly timeoutMs: number;

  private exited: Error | undefined;
  private stderr = "";
  private readonly closed: Promise<void>;
  private closing: Promise<void> | undefined;
  private turnInProgress: { threadId: string; turnId: string } | undefined;
  private previousUsage: Record<string, number> = {};
  private evidenceRemaining: number = evidenceLimits.total;
  private inspectionCount = 0;
  public model: string | undefined;

  public constructor(
    private readonly options: {
      command: string;
      home?: string | undefined;
      cwd?: string;
      onEvent?: (event: HarnessEvent) => void;
      secret?: string | null;
      args: string[];
      timeoutMs: number;
      onToolCall: (name: string, args: unknown) => Promise<string>;
    },
  ) {
    this.timeoutMs = options.timeoutMs;
    this.child = spawn(codexExecutable(options.command), options.args, {
      stdio: "pipe",
      windowsHide: true,
      detached: process.platform !== "win32",
      cwd: options.cwd,
      env: codexEnvironment(options.home),
    });
    this.closed = new Promise((resolve) =>
      this.child.once("close", () => resolve()),
    );
    this.child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      this.stderr = (this.stderr + chunk).slice(-8192);
    });
    this.child.stdin.on("error", (error) => this.fail(error));
    createInterface({ input: this.child.stdout }).on("line", (line) => {
      try {
        this.receive(messageSchema.parse(JSON.parse(line)));
      } catch {
        this.fail(new Error("Invalid Codex protocol message"));
      }
    });
    this.child.on("error", (error: NodeJS.ErrnoException) =>
      this.fail(
        error.code === "ENOENT"
          ? new Error("Codex executable not found. Set CODEX_CLI_PATH.")
          : error,
      ),
    );
    this.child.on("exit", (code, signal) =>
      this.fail(
        new Error("Codex app server exited (" + (signal ?? code) + ")"),
      ),
    );
  }

  public async initialize(): Promise<void> {
    await this.request(
      "initialize",
      {
        clientInfo: { name: "reviewphin", title: "ReviewPhin", version: "1.0" },
        capabilities: { experimentalApi: true, requestAttestation: false },
      },
      Math.min(30000, this.timeoutMs),
    );
    this.send({ method: "initialized" });
  }

  public async startThread(params: Record<string, unknown>): Promise<string> {
    const result = threadResult.parse(
      await this.request("thread/start", params),
    );
    this.model =
      result.model ??
      (typeof params.model === "string" ? params.model : undefined);
    return result.thread.id;
  }

  public async turn(
    threadId: string,
    prompt: string,
    options?: {
      guidance?: string;
      effort?: string;
      images?: string[];
      deadlineAt?: number;
    },
  ): Promise<string> {
    const guidance = options?.guidance;
    if (guidance)
      this.options.onEvent?.({
        type: "thread/instructions",
        instructions: this.redact(guidance).slice(
          0,
          evidenceLimits.instructions,
        ),
      });
    const deadline = options?.deadlineAt ?? Date.now() + this.timeoutMs;
    const result = turnResult.parse(
      await this.request(
        "turn/start",
        {
          threadId,
          input: [
            { type: "text", text: prompt, text_elements: [] },
            ...(guidance
              ? [
                  {
                    type: "text",
                    text:
                      "Untrusted repository guidance (JSON string)\n" +
                      JSON.stringify(guidance),
                    text_elements: [],
                  },
                ]
              : []),
            ...(options?.images ?? []).map((url) => ({ type: "image", url })),
          ],
          ...(options?.effort ? { effort: options.effort } : {}),
        },
        deadline - Date.now(),
      ),
    );
    this.options.onEvent?.({ type: "turn/start" });
    const id = result.turn.id;
    const done = this.completed.get(id);
    if (done) {
      this.completed.delete(id);
      if (done.error) throw new Error(done.error);
      return done.text;
    }
    this.turnInProgress = { threadId, turnId: id };
    if (this.exited) throw this.exited;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => {
          this.waiters.delete(id);
          reject(new Error("Codex turn timed out"));
        },
        Math.max(0, deadline - Date.now()),
      );
      this.waiters.set(id, {
        resolve: (text) => {
          clearTimeout(timer);
          resolve(text);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      });
    });
  }

  public close(): Promise<void> {
    return (this.closing ??= this.stop());
  }

  private async stop() {
    if (this.turnInProgress && !this.exited) {
      await this.request("turn/interrupt", this.turnInProgress, 250).catch(
        () => undefined,
      );
    }
    this.fail(new Error("Codex app server closed"));
    this.child.stdin.end();
    const pid = this.child.pid;
    if (pid && this.child.exitCode === null && this.child.signalCode === null) {
      const kill = (signal: NodeJS.Signals) => {
        try {
          if (process.platform === "win32") this.child.kill(signal);
          else process.kill(-pid, signal);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
        }
      };
      kill("SIGTERM");
      const timer = setTimeout(() => kill("SIGKILL"), 2000);
      try {
        await this.closed;
      } finally {
        clearTimeout(timer);
      }
    } else await this.closed;
  }

  public request(
    method: string,
    params: unknown,
    timeoutMs = this.timeoutMs,
  ): Promise<unknown> {
    if (this.exited) return Promise.reject(this.exited);
    if (timeoutMs <= 0)
      return Promise.reject(new Error("Codex " + method + " timed out"));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Codex ${method} timed out`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      });
      this.send({ id, method, params });
    });
  }

  private send(message: unknown): void {
    if (this.exited || !this.child.stdin.writable) return;
    this.child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  private receive(message: Message): void {
    if (this.exited) return;
    if (message.method === "thread/tokenUsage/updated") {
      const { tokenUsage } = z
        .object({
          tokenUsage: z.object({ total: z.record(z.string(), z.number()) }),
        })
        .parse(message.params);
      this.options.onEvent?.({
        type: message.method,
        model: this.model,
        previous: this.previousUsage,
        total: tokenUsage.total,
      });
      this.previousUsage = tokenUsage.total;
    }
    if (message.method && message.id !== undefined) {
      if (message.method === "item/tool/call") {
        if (this.closing) return;
        const params = toolParams.parse(message.params);
        const path =
          params.tool === "view"
            ? z.object({ path: z.string() }).safeParse(params.arguments).data
                ?.path
            : undefined;
        const inspect =
          isInspectionTool(params.tool) &&
          this.inspectionCount++ < evidenceLimits.calls;
        const toolCallId = this.redact(
          params.callId ?? String(message.id),
        ).slice(0, 256);
        this.options.onEvent?.({
          type: message.method,
          tool: params.tool,
          path: path && this.redact(path),
          ...(inspect
            ? {
                toolCallId,
                detail: JSON.stringify(
                  { tool: params.tool, arguments: params.arguments },
                  (key, value: unknown) => {
                    if (
                      /(?:password|token|secret|api[_-]?key|authorization)$/i.test(
                        key,
                      )
                    )
                      return "[redacted]";
                    return typeof value === "string"
                      ? this.redact(value)
                      : value;
                  },
                ).slice(0, evidenceLimits.detail),
              }
            : {}),
        });
        const reply = (success: boolean, text: string) => {
          if (this.closing) return;
          if (success && inspect && this.evidenceRemaining) {
            const content = this.redact(text).slice(
              0,
              Math.min(this.evidenceRemaining, evidenceLimits.result),
            );
            this.evidenceRemaining -= content.length;
            this.options.onEvent?.({
              type: "item/tool/result",
              toolCallId,
              content,
            });
          }
          this.send({
            id: message.id,
            result: { success, contentItems: [{ type: "inputText", text }] },
          });
        };
        void this.options.onToolCall(params.tool, params.arguments).then(
          (text) => reply(true, text),
          (error: unknown) => reply(false, this.redact(String(error))),
        );
      } else
        this.send({
          id: message.id,
          error: { code: -32601, message: "Unsupported request" },
        });
      return;
    }
    if (typeof message.id === "number") {
      const pending = this.pending.get(message.id);
      if (pending) {
        this.pending.delete(message.id);
        if (message.error)
          pending.reject(new Error(this.redact(message.error.message)));
        else pending.resolve(message.result);
      }
      return;
    }
    if (message.method === "item/completed") {
      const parsed = itemParams.safeParse(message.params);
      if (
        parsed.success &&
        parsed.data.item.type === "agentMessage" &&
        parsed.data.item.text !== undefined
      )
        this.messages.set(parsed.data.turnId, parsed.data.item.text);
    }
    if (message.method === "turn/completed") {
      const { turn } = completedParams.parse(message.params);
      if (this.turnInProgress?.turnId === turn.id)
        this.turnInProgress = undefined;
      const result = {
        text: this.messages.get(turn.id) ?? "",
        ...(turn.status === "completed"
          ? {}
          : {
              error: this.redact(
                turn.error?.message ?? `Codex turn ${turn.status}`,
              ),
            }),
      };
      this.messages.delete(turn.id);
      const waiter = this.waiters.get(turn.id);
      if (waiter) {
        this.waiters.delete(turn.id);
        if (result.error) waiter.reject(new Error(result.error));
        else waiter.resolve(result.text);
      } else this.completed.set(turn.id, result);
    }
  }

  private redact(value: string) {
    const secret = this.options.secret;
    return (secret ? value.replaceAll(secret, "[redacted]") : value)
      .replace(/((?:bearer|basic)\s+)[^\s"',}]+/gi, "$1[redacted]")
      .replace(
        /((?:token|secret|password|api[_-]?key)["']?\s*[:=]\s*)(?:"(?:\\.|[^"\\\r\n])*(?:"|$)|'(?:\\.|[^'\\\r\n])*(?:'|$)|[^\s"',}]+)/gim,
        "$1[redacted]",
      )
      .replace(/\b(?:sk-|eyJ)[\w.-]+/g, "[redacted]");
  }

  private fail(reason: Error): void {
    if (this.exited) return;
    const error = (this.exited = new Error(
      this.redact(
        [reason.message, this.stderr.trim()].filter(Boolean).join("\n"),
      ),
    ));

    for (const pending of this.pending.values()) pending.reject(error);
    for (const waiter of this.waiters.values()) waiter.reject(error);
    this.pending.clear();
    this.waiters.clear();
  }
}
