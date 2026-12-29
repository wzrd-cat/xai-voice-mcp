import { type CharTimestamps, wrapWav } from "./audio.js";
import { request, runSocket } from "./client.js";

export interface SpeechRequest {
  text: string;
  voice_id?: string;
  language: string;
  codec: "mp3" | "wav" | "pcm" | "mulaw" | "alaw";
  sample_rate?: number;
  bit_rate?: number;
  speed?: number;
  optimize_streaming_latency?: number;
  text_normalization?: boolean;
  with_timestamps?: boolean;
  replace?: Record<string, string>;
}

export interface SpeechResult {
  audio: Buffer;
  duration?: number;
  timestamps?: CharTimestamps;
  trace_id?: string;
  /** Set when the stream broke off, so `audio` is only the first part. */
  error?: Error;
}

export const REST_TEXT_LIMIT = 60_000;
const DELTA_SIZE = 5_000;

export async function speakRest(input: SpeechRequest, signal?: AbortSignal): Promise<SpeechResult> {
  const { codec, sample_rate, bit_rate, ...rest } = input;
  const response = await request("/tts", {
    method: "POST",
    json: { ...rest, output_format: { codec, sample_rate, bit_rate } },
    timeoutMs: 15 * 60_000,
    signal,
  });
  if (!input.with_timestamps) return { audio: Buffer.from(await response.arrayBuffer()) };
  const body = (await response.json()) as { audio: string; duration: number; audio_timestamps?: CharTimestamps };
  return { audio: Buffer.from(body.audio, "base64"), duration: body.duration, timestamps: body.audio_timestamps };
}

/** Split text for sending, never inside a surrogate pair. */
export function splitText(text: string, size = DELTA_SIZE): string[] {
  const parts: string[] = [];
  for (let start = 0; start < text.length; ) {
    let end = Math.min(start + size, text.length);
    if (end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1]!)) end--;
    parts.push(text.slice(start, end));
    start = end;
  }
  return parts;
}

export async function speakSocket(
  input: SpeechRequest,
  onProgress: (bytes: number) => void,
  signal?: AbortSignal,
): Promise<SpeechResult> {
  const { text, voice_id, codec, replace, ...options } = input;
  const chunks: Buffer[] = [];
  const timestamps: CharTimestamps = { graph_chars: [], graph_times: [] };
  let bytes = 0;
  let duration = 0;
  let trace_id: string | undefined;
  let failure: Error | undefined;

  await runSocket(
    "/tts",
    // A streamed WAV cannot know its length up front, so ask for PCM and write the header here.
    { ...options, voice: voice_id, codec: codec === "wav" ? "pcm" : codec },
    {
      onOpen(ws) {
        if (replace) ws.send(JSON.stringify({ type: "session.update", replace }));
        for (const delta of splitText(text)) ws.send(JSON.stringify({ type: "text.delta", delta }));
        ws.send(JSON.stringify({ type: "text.done" }));
      },
      onEvent(event, _ws, finish) {
        if (event.type === "audio.delta") {
          const chunk = Buffer.from(event.delta as string, "base64");
          chunks.push(chunk);
          bytes += chunk.length;
          onProgress(bytes);
          duration += (event.audio_duration as number | undefined) ?? 0;
          const times = event.audio_timestamps as CharTimestamps | undefined;
          if (times) {
            for (const char of times.graph_chars) timestamps.graph_chars.push(char);
            for (const time of times.graph_times) timestamps.graph_times.push(time);
          }
        } else if (event.type === "audio.done") {
          trace_id = event.trace_id as string | undefined;
          finish();
        }
      },
    },
    { idleTimeoutMs: 120_000, signal },
  ).catch((error: Error) => {
    // Audio that already arrived may have been billed, so hand it back with the error.
    if (!bytes) throw error;
    failure = error;
  });

  const raw = Buffer.concat(chunks);
  return {
    audio: codec === "wav" ? wrapWav(raw, input.sample_rate ?? 24_000) : raw,
    duration: input.with_timestamps ? duration : undefined,
    timestamps: input.with_timestamps ? timestamps : undefined,
    trace_id,
    error: failure,
  };
}
