import { setTimeout as sleep } from "node:timers/promises";
import { Agent, fetch, FormData, type Response } from "undici";
import WebSocket from "ws";

const MINUTE = 60_000;
export const CONNECT_TIMEOUT_MS = 30_000;

export function baseUrl(): string {
  return (process.env.XAI_BASE_URL || "https://api.grok.com/v1").replace(/\/+$/, "");
}

export function apiKey(): string {
  const key = process.env.XAI_API_KEY?.trim();
  if (!key) {
    throw new Error(
      "XAI_API_KEY is not set. Create a key at https://console.x.ai and put it in this MCP server's env configuration, then restart the server.",
    );
  }
  return key;
}

const HINTS: Record<number, string> = {
  401: "The API key is missing or invalid. Check XAI_API_KEY.",
  403: "This key or team is not allowed to do that. Check the key's permissions and the team's billing at https://console.x.ai.",
  404: "Not found. If a voice was named, check it with list_voices or list_custom_voices.",
  413: "The request is too large.",
  429: "Rate limited. Wait before trying again.",
  503: "The service is temporarily unavailable. Try again shortly.",
};

/** Hints that only hold for one endpoint. */
const ENDPOINT_HINTS: Record<string, string> = {
  "POST /custom-voices 403":
    "Creating custom voices through the API needs an Enterprise plan; the console at https://console.x.ai can create them without one.",
  "POST /stt 413": "The file is over the 500 MB limit.",
  "POST /stt 502": "If you gave a URL, xAI could not download the audio from it.",
  "POST /stt 503": "The service is temporarily unavailable, or redaction could not run. Try again shortly.",
};

export function describeHttpError(status: number, body: string, endpoint: string): string {
  let detail = body.trim();
  try {
    const json = JSON.parse(body);
    const error = json.error ?? json.message ?? json.detail;
    if (error) detail = typeof error === "string" ? error : (error.message ?? JSON.stringify(error));
  } catch {
    // Not JSON: use the raw body.
  }
  return [`xAI API error ${status}: ${detail.slice(0, 2000) || "(no details)"}`, ENDPOINT_HINTS[`${endpoint} ${status}`] ?? HINTS[status]]
    .filter(Boolean)
    .join("\n");
}

// Long syntheses can take up to 15 minutes, beyond the 5 minute default header timeout.
const dispatcher = new Agent({ headersTimeout: 31 * MINUTE, bodyTimeout: 31 * MINUTE });

interface RequestOptions {
  method?: string;
  json?: unknown;
  form?: FormData;
  timeoutMs?: number;
  /** Set false when repeating the request could create something twice. */
  retry?: boolean;
  signal?: AbortSignal;
}

export async function request(path: string, options: RequestOptions = {}): Promise<Response> {
  const { method = "GET", json, form, timeoutMs = CONNECT_TIMEOUT_MS, retry = true, signal } = options;
  const headers: Record<string, string> = { Authorization: `Bearer ${apiKey()}` };
  if (json !== undefined) headers["Content-Type"] = "application/json";
  const timeout = AbortSignal.timeout(timeoutMs);
  const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;

  for (let attempt = 1; ; attempt++) {
    let response: Response;
    try {
      response = await fetch(`${baseUrl()}${path}`, {
        method,
        headers,
        body: json !== undefined ? JSON.stringify(json) : form,
        signal: combined,
        dispatcher,
      });
    } catch (error) {
      if (signal?.aborted) throw new Error("Cancelled.");
      if (timeout.aborted) throw new Error(`No response from ${baseUrl()} within ${timeoutMs / 1000} s.`);
      const cause = (error as { cause?: Error }).cause;
      throw new Error(`Could not reach ${baseUrl()}: ${cause?.message ?? (error as Error).message}`);
    }
    if (response.ok) return response;
    const body = await response.text();
    if (!retry || attempt >= 3 || ![429, 500, 503].includes(response.status)) {
      throw new Error(describeHttpError(response.status, body, `${method} ${path}`));
    }
    const retryAfter = Number(response.headers.get("retry-after"));
    await sleep(retryAfter > 0 ? Math.min(retryAfter, 30) * 1000 : 500 * 2 ** attempt, undefined, {
      signal: combined,
    });
  }
}

export async function requestJson<T>(path: string, options?: RequestOptions): Promise<T> {
  return (await (await request(path, options)).json()) as T;
}

export type Query = Record<string, string | number | boolean | string[] | undefined>;

export type ServerEvent = { type: string; message?: string; [key: string]: unknown };

/**
 * Open a WebSocket and hand every JSON event to `onEvent` until it calls `finish`.
 * Rejects on handshake errors, `error` events, early closes, cancellation and idle timeouts.
 */
export async function runSocket(
  path: string,
  query: Query,
  handlers: {
    onOpen?: (ws: WebSocket) => void;
    onEvent: (event: ServerEvent, ws: WebSocket, finish: () => void, fail: (error: Error) => void) => void;
  },
  options: { idleTimeoutMs: number; signal?: AbortSignal },
): Promise<void> {
  const url = new URL(baseUrl().replace(/^http/, "ws") + path);
  for (const [name, value] of Object.entries(query)) {
    if (value === undefined) continue;
    for (const item of Array.isArray(value) ? value : [value]) url.searchParams.append(name, String(item));
  }
  const ws = new WebSocket(url, {
    headers: { Authorization: `Bearer ${apiKey()}` },
    handshakeTimeout: CONNECT_TIMEOUT_MS,
    maxPayload: 0,
  });

  await new Promise<void>((resolve, reject) => {
    let settled = false;
    let idle: NodeJS.Timeout | undefined;
    const settle = (error?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(idle);
      options.signal?.removeEventListener("abort", onAbort);
      if (error) {
        ws.terminate();
        reject(error);
      } else {
        ws.close();
        resolve();
      }
    };
    const onAbort = () => settle(new Error("Cancelled."));
    const touch = () => {
      clearTimeout(idle);
      idle = setTimeout(
        () => settle(new Error(`The xAI stream sent nothing for ${options.idleTimeoutMs / 1000} s.`)),
        options.idleTimeoutMs,
      );
    };

    ws.on("error", (error) => settle(new Error(`WebSocket error: ${error.message}`)));
    ws.on("close", (code, reason) =>
      settle(new Error(`xAI closed the stream early (code ${code}${reason.length ? `: ${reason}` : ""}).`)),
    );
    ws.on("unexpected-response", (_request, response) => {
      const chunks: Buffer[] = [];
      response.on("data", (chunk: Buffer) => chunks.push(chunk));
      const report = () =>
        settle(new Error(describeHttpError(response.statusCode ?? 0, Buffer.concat(chunks).toString("utf8"), `GET ${path}`)));
      response.on("end", report);
      response.on("error", report);
    });
    ws.on("open", () => {
      touch();
      handlers.onOpen?.(ws);
    });
    ws.on("message", (data, isBinary) => {
      if (settled || isBinary) return;
      touch();
      try {
        const event = JSON.parse(data.toString()) as ServerEvent;
        if (event.type === "error") {
          settle(new Error(`xAI stream error: ${event.message ?? "unknown"}`));
          return;
        }
        handlers.onEvent(event, ws, () => settle(), settle);
      } catch (error) {
        settle(error as Error);
      }
    });
    if (options.signal?.aborted) onAbort();
    else options.signal?.addEventListener("abort", onAbort, { once: true });
  });
}
