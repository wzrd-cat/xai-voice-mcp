import { findSpeechTags } from "./speech-tags.js";

export interface WavInfo {
  encoding: "pcm" | "mulaw" | "alaw";
  channels: number;
  sampleRate: number;
  data: Buffer;
}

/** Read a WAV file that the streaming endpoint can take: 16-bit PCM, µ-law or A-law. */
export function parseWav(file: Buffer): WavInfo {
  let format: { tag: number; channels: number; sampleRate: number; bits: number } | undefined;
  for (let offset = 12; offset + 8 <= file.length; ) {
    const id = file.toString("latin1", offset, offset + 4);
    const size = file.readUInt32LE(offset + 4);
    const start = offset + 8;
    if (id === "fmt " && start + 16 <= file.length) {
      let tag = file.readUInt16LE(start);
      // WAVE_FORMAT_EXTENSIBLE keeps the real format in its sub-format GUID.
      if (tag === 0xfffe && size >= 26 && start + 26 <= file.length) tag = file.readUInt16LE(start + 24);
      format = {
        tag,
        channels: file.readUInt16LE(start + 2),
        sampleRate: file.readUInt32LE(start + 4),
        bits: file.readUInt16LE(start + 14),
      };
    } else if (id === "data" && format) {
      const { tag, channels, sampleRate, bits } = format;
      const encoding = tag === 1 && bits === 16 ? "pcm" : tag === 7 ? "mulaw" : tag === 6 ? "alaw" : undefined;
      if (!encoding) {
        throw new Error(
          `This WAV is not 16-bit PCM, µ-law or A-law (format ${tag}, ${bits} bit). Convert it first: ffmpeg -i in.wav -c:a pcm_s16le out.wav`,
        );
      }
      // Recorders that stream their output leave the size at 0: the audio then runs to the end.
      const data = file.subarray(start, size === 0 ? file.length : Math.min(start + size, file.length));
      if (!data.length) break;
      return { encoding, channels, sampleRate, data };
    }
    offset = start + size + (size % 2);
  }
  throw new Error("This WAV file has no readable audio data.");
}

/** Wrap 16-bit mono PCM in a WAV header. */
export function wrapWav(pcm: Buffer, sampleRate: number): Buffer {
  const header = Buffer.alloc(44);
  header.write("RIFF", 0, "latin1");
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write("WAVEfmt ", 8, "latin1");
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36, "latin1");
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

/** Pull the raw Opus packets out of an Ogg-Opus file; the stream takes one packet per frame. */
export function oggOpusPackets(file: Buffer): Buffer[] {
  const packets: Buffer[] = [];
  let partial: Buffer[] = [];
  let offset = 0;
  while (offset + 27 <= file.length) {
    if (file.toString("latin1", offset, offset + 4) !== "OggS") throw new Error("Damaged Ogg file.");
    const segments = file[offset + 26]!;
    let position = offset + 27 + segments;
    for (let i = 0; i < segments; i++) {
      const length = file[offset + 27 + i]!;
      partial.push(file.subarray(position, position + length));
      position += length;
      if (length < 255) {
        packets.push(Buffer.concat(partial));
        partial = [];
      }
    }
    offset = position;
  }
  if (packets[0]?.toString("latin1", 0, 8) !== "OpusHead") throw new Error("This Ogg file does not hold Opus audio.");
  const channels = packets[0][9] ?? 1;
  if (channels > 1) {
    throw new Error(
      `Opus streaming is mono only and this file has ${channels} channels. Use speech_to_text, or convert it: ffmpeg -i in.opus -ac 1 out.opus`,
    );
  }
  return packets.slice(2).filter((packet) => packet.length > 0);
}

/** Duration of one Opus packet in milliseconds, from its TOC byte (RFC 6716, section 3.1). */
export function opusPacketMs(packet: Buffer): number {
  const toc = packet[0]!;
  const config = toc >> 3;
  const frameMs =
    config < 12
      ? [10, 20, 40, 60][config & 3]!
      : config < 16
        ? [10, 20][config & 1]!
        : [2.5, 5, 10, 20][config & 3]!;
  const code = toc & 3;
  const frames = code === 0 ? 1 : code < 3 ? 2 : (packet[1] ?? 1) & 63;
  return frameMs * frames;
}

export interface TimedWord {
  text: string;
  start: number;
  end: number;
}

export interface CharTimestamps {
  graph_chars: string[];
  /** The guide documents [start, end] pairs and the API reference {start, end} objects. */
  graph_times: ([number, number] | { start: number; end: number })[];
}

/** Group timed characters into words, leaving out speech tags. */
export function wordsFromChars(timestamps: CharTimestamps): TimedWord[] {
  const words: TimedWord[] = [];
  let current: TimedWord | undefined;
  const tags = findSpeechTags(timestamps.graph_chars.join(""));
  let position = 0;
  timestamps.graph_chars.forEach((char, i) => {
    const at = position;
    position += char.length;
    while (tags[0] && tags[0].end <= at) tags.shift();
    if (tags[0] && at >= tags[0].start) {
      // [pause] separates words; <emphasis> can sit inside one.
      if (tags[0].inline) current = undefined;
      return;
    }
    const time = timestamps.graph_times[i];
    if (!time || /^\s*$/.test(char)) {
      current = undefined;
      return;
    }
    const [start, end] = Array.isArray(time) ? time : [time.start, time.end];
    if (current) {
      current.text += char;
      current.end = end;
    } else {
      current = { text: char, start, end };
      words.push(current);
    }
  });
  return words;
}
