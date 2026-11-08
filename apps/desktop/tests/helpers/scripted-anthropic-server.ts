import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

/** One request as an Anthropic Messages endpoint received it. */
export interface ScriptedAnthropicRequest {
  /** The parsed JSON body, exactly as pi sent it (cache_control and all). */
  readonly body: {
    readonly system?: unknown;
    readonly messages?: readonly { readonly role: string; readonly content: unknown }[];
    readonly tools?: readonly unknown[];
    readonly max_tokens?: number;
  };
  /** The text of the last user message. */
  readonly lastUserText: string;
  /** Whether this is pi's compaction summary request (its own system prompt, no tools). */
  readonly summary: boolean;
  readonly receivedAt: number;
}

export interface ScriptedAnthropicReply {
  readonly text: string;
  /** Usage the reply reports: tokens read from and written to the prompt cache. */
  readonly cacheRead?: number;
  readonly cacheWrite?: number;
  /** Start streaming, then send nothing more until this settles: a reply still running. */
  readonly hold?: Promise<void>;
}

export interface ScriptedAnthropicServer {
  readonly baseUrl: string;
  readonly requests: readonly ScriptedAnthropicRequest[];
  readonly close: () => Promise<void>;
}

/**
 * A streaming Anthropic Messages endpoint whose replies a test scripts from the request, so a
 * real pi session sends real requests (with its cache_control breakpoints) and reads the usage
 * the test chooses. Nothing leaves the machine.
 */
export async function startScriptedAnthropicServer(
  reply: (request: ScriptedAnthropicRequest) => ScriptedAnthropicReply,
): Promise<ScriptedAnthropicServer> {
  const requests: ScriptedAnthropicRequest[] = [];
  const server = createServer((request, response) => {
    let raw = "";
    request.on("data", (chunk: Buffer) => {
      raw += chunk.toString("utf8");
    });
    const respond = async () => {
      const body = JSON.parse(raw || "{}") as ScriptedAnthropicRequest["body"];
      const lastUser = [...(body.messages ?? [])].reverse().find((m) => m.role === "user");
      const scripted: ScriptedAnthropicRequest = {
        body,
        lastUserText: lastUser ? contentText(lastUser.content) : "",
        summary: contentText(body.system).includes("context summarization assistant"),
        receivedAt: Date.now(),
      };
      requests.push(scripted);
      const next = reply(scripted);
      response.writeHead(200, { "Content-Type": "text/event-stream" });
      const send = (event: string, data: unknown) =>
        response.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      send("message_start", {
        type: "message_start",
        message: {
          id: `msg_${requests.length}`,
          type: "message",
          role: "assistant",
          model: "scripted",
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: {
            input_tokens: 10,
            cache_read_input_tokens: next.cacheRead ?? 0,
            cache_creation_input_tokens: next.cacheWrite ?? 0,
            output_tokens: 1,
          },
        },
      });
      if (next.hold) await next.hold;
      send("content_block_start", {
        type: "content_block_start",
        index: 0,
        content_block: { type: "text", text: "" },
      });
      send("content_block_delta", {
        type: "content_block_delta",
        index: 0,
        delta: { type: "text_delta", text: next.text },
      });
      send("content_block_stop", { type: "content_block_stop", index: 0 });
      send("message_delta", {
        type: "message_delta",
        delta: { stop_reason: "end_turn", stop_sequence: null },
        usage: { output_tokens: 5 },
      });
      send("message_stop", { type: "message_stop" });
      response.end();
    };
    request.on("end", () => {
      respond().catch((error: unknown) => {
        console.error("[scripted-anthropic-server]", error);
        response.destroy();
      });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    requests,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

function contentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return (content as unknown[])
    .map((block) => {
      if (!block || typeof block !== "object") return "";
      const text = (block as { text?: unknown }).text;
      return typeof text === "string" ? text : "";
    })
    .join("");
}

/** Every cache_control marker in a request body, wherever pi placed it. */
export function cacheControls(body: unknown): { type: string; ttl?: string }[] {
  const found: { type: string; ttl?: string }[] = [];
  const visit = (value: unknown) => {
    if (Array.isArray(value)) {
      value.forEach(visit);
      return;
    }
    if (!value || typeof value !== "object") return;
    for (const [key, child] of Object.entries(value)) {
      if (key === "cache_control" && child && typeof child === "object") {
        found.push(child as { type: string; ttl?: string });
      } else visit(child);
    }
  };
  visit(body);
  return found;
}
