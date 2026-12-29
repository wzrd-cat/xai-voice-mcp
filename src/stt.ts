import { setTimeout as sleep } from "node:timers/promises";
import type WebSocket from "ws";
import { opusPacketMs } from "./audio.js";
import { type Query, runSocket } from "./client.js";

export interface Word {
  text: string;
  start: number;
  end: number;
  speaker?: number;
  redacted_text?: string;
}

export interface Transcript {
  text: string;
  language?: string;
  duration: number;
  words?: Word[];
  channels?: { index: number; language?: string; text: string; words?: Word[] }[];
}

/** Join consecutive words by the same speaker into turns. */
export function speakerTurns(words: Word[]) {
  const turns: { speaker?: number; start: number; end: number; text: string }[] = [];
  for (const word of words) {
    const last = turns.at(-1);
    if (last && last.speaker === word.speaker) {
      last.text += ` ${word.text}`;
      last.end = word.end;
    } else {
      turns.push({ speaker: word.speaker, start: word.start, end: word.end, text: word.text });
    }
  }
  return turns;
}

interface PartialEvent {
  type: string;
  text: string;
  words?: Word[];
  is_final: boolean;
  speech_final: boolean;
  start: number;
  duration: number;
  channel_index?: number;
  end_of_turn_confidence?: number;
}

export interface Utterance {
  channel?: number;
  start: number;
  duration: number;
  text: string;
  end_of_turn_confidence?: number;
  words?: Word[];
}

/**
 * Builds the transcript from stream events. An utterance-final event repeats the chunk-final
 * text before it, and `transcript.done` may be empty, so both have to be reconciled here.
 */
export class TranscriptAssembler {
  readonly utterances: Utterance[] = [];
  readonly interim: PartialEvent[] = [];
  private readonly pending = new Map<number, PartialEvent[]>();
  private readonly done = new Map<number, { text: string; words?: Word[]; duration: number }>();

  add(event: PartialEvent): void {
    const channel = event.channel_index ?? 0;
    if (event.type === "transcript.done") {
      this.flush(channel, event.channel_index);
      this.done.set(channel, event);
    } else if (!event.is_final) {
      this.interim.push(event);
    } else if (event.speech_final) {
      const chunks = this.pending.get(channel) ?? [];
      this.pending.delete(channel);
      if (event.text) this.push(event);
      else if (chunks.length) this.pushChunks(chunks, event.channel_index);
    } else if (event.text) {
      this.pending.set(channel, [...(this.pending.get(channel) ?? []), event]);
    }
  }

  get doneCount(): number {
    return this.done.size;
  }

  private push(event: PartialEvent): void {
    this.utterances.push({
      channel: event.channel_index,
      start: event.start,
      duration: event.duration,
      text: event.text,
      end_of_turn_confidence: event.end_of_turn_confidence,
      words: event.words,
    });
  }

  private pushChunks(chunks: PartialEvent[], channel?: number): void {
    const first = chunks[0]!;
    const last = chunks.at(-1)!;
    this.utterances.push({
      channel,
      start: first.start,
      duration: last.start + last.duration - first.start,
      text: chunks.map((chunk) => chunk.text.trim()).join(" "),
      words: chunks.flatMap((chunk) => chunk.words ?? []),
    });
  }

  private flush(channel: number, index?: number): void {
    const chunks = this.pending.get(channel);
    this.pending.delete(channel);
    if (chunks?.length) this.pushChunks(chunks, index);
  }

  /** Keep what was finalized when the stream breaks off. */
  abandon(): void {
    for (const [channel, chunks] of this.pending) if (chunks.length) this.pushChunks(chunks, chunks[0]!.channel_index);
    this.pending.clear();
  }

  result(multichannel: boolean): Transcript {
    const indexes = new Set([...this.done.keys(), ...this.utterances.map((utterance) => utterance.channel ?? 0)]);
    const channels = [...indexes].sort((a, b) => a - b).map((index) => {
      const own = this.utterances.filter((utterance) => (utterance.channel ?? 0) === index);
      const done = this.done.get(index);
      const assembled = own.map((utterance) => utterance.text.trim()).join(" ");
      return done && done.text.length > assembled.length
        ? { index, text: done.text, words: done.words }
        : { index, text: assembled, words: own.flatMap((utterance) => utterance.words ?? []) };
    });
    const ends = this.done.size
      ? [...this.done.values()].map((done) => done.duration)
      : this.utterances.map((utterance) => utterance.start + utterance.duration);
    const duration = Math.max(0, ...ends);
    if (multichannel) {
      return { text: channels.map((channel) => channel.text).filter(Boolean).join("\n"), duration, channels };
    }
    return { text: channels[0]?.text ?? "", words: channels[0]?.words, duration };
  }
}

export interface StreamAudio {
  encoding: "pcm" | "mulaw" | "alaw" | "opus";
  sampleRate: number;
  channels: number;
  /** Raw bytes, or for Opus one buffer per packet. */
  data: Buffer | Buffer[];
}

interface Frame {
  data: Buffer;
  ms: number;
}

const FRAME_MS = 100;

export function* audioFrames(audio: StreamAudio): Generator<Frame> {
  if (Array.isArray(audio.data)) {
    for (const packet of audio.data) yield { data: packet, ms: opusPacketMs(packet) };
    return;
  }
  const bytesPerMs = (audio.sampleRate * audio.channels * (audio.encoding === "pcm" ? 2 : 1)) / 1000;
  const size = bytesPerMs * FRAME_MS;
  for (let offset = 0; offset < audio.data.length; offset += size) {
    const data = audio.data.subarray(offset, offset + size);
    yield { data, ms: data.length / bytesPerMs };
  }
}

export interface Finalize {
  at_ms: number;
  channel?: number;
}

export async function transcribeSocket(
  audio: StreamAudio,
  query: Query,
  options: {
    multichannel: boolean;
    pace: number;
    finalizeAt: Finalize[];
    onProgress: (sentMs: number) => void;
    signal?: AbortSignal;
  },
): Promise<{ assembler: TranscriptAssembler; error?: Error }> {
  const assembler = new TranscriptAssembler();
  const expectedDone = options.multichannel ? audio.channels : 1;
  const stop = new AbortController();

  const send = async (ws: WebSocket) => {
    const finalizes = [...options.finalizeAt].sort((a, b) => a.at_ms - b.at_ms);
    const sendDueFinalizes = (ms: number) => {
      while (finalizes[0] && finalizes[0].at_ms <= ms) {
        ws.send(JSON.stringify({ type: "finalize", channel: finalizes.shift()!.channel }));
      }
    };
    const started = performance.now();
    let sentMs = 0;
    for (const frame of audioFrames(audio)) {
      const wait = started + sentMs / options.pace - performance.now();
      if (wait > 0) await sleep(wait, undefined, { signal: stop.signal });
      if (stop.signal.aborted) return;
      ws.send(frame.data);
      sentMs += frame.ms;
      sendDueFinalizes(sentMs);
      options.onProgress(sentMs);
    }
    ws.send(JSON.stringify({ type: "audio.done" }));
  };

  try {
    await runSocket(
      "/stt",
      query,
      {
        onEvent(event, ws, finish, fail) {
          if (event.type === "transcript.created") {
            send(ws).catch((error: Error) => {
              if (!stop.signal.aborted) fail(error);
            });
          } else if (event.type === "transcript.partial" || event.type === "transcript.done") {
            assembler.add(event as unknown as PartialEvent);
            if (assembler.doneCount >= expectedDone) finish();
          }
        },
      },
      // Silence produces no events, so allow the whole paced recording to pass quietly.
      { idleTimeoutMs: audioMs(audio) / options.pace + 120_000, signal: options.signal },
    );
  } catch (error) {
    // Speech already transcribed may have been billed, so hand it back with the error.
    assembler.abandon();
    if (!assembler.utterances.length) throw error;
    return { assembler, error: error as Error };
  } finally {
    stop.abort();
  }
  return { assembler };
}

export function audioMs(audio: StreamAudio): number {
  if (Array.isArray(audio.data)) return audio.data.reduce((sum, packet) => sum + opusPacketMs(packet), 0);
  return audio.data.length / ((audio.sampleRate * audio.channels * (audio.encoding === "pcm" ? 2 : 1)) / 1000);
}
