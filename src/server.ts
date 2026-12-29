import { openAsBlob } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult, ServerNotification, ServerRequest } from "@modelcontextprotocol/sdk/types.js";
import type { RequestHandlerExtra } from "@modelcontextprotocol/sdk/shared/protocol.js";
import { FormData } from "undici";
import { z } from "zod";
import { oggOpusPackets, parseWav, wordsFromChars } from "./audio.js";
import { apiKey, request, requestJson } from "./client.js";
import { DOC_TOPICS, DOCS, INSTRUCTIONS, TAG_SUMMARY, TTS_LANGUAGES } from "./docs.js";
import { AUDIO_EXTENSIONS, audioInput, prepareOutput, prepareTranscript, resolvePath, save, siblingName, timestampName } from "./files.js";
import { checkSpeechTags } from "./speech-tags.js";
import { audioMs, speakerTurns, type StreamAudio, type Transcript, transcribeSocket } from "./stt.js";
import { REST_TEXT_LIMIT, speakRest, speakSocket } from "./tts.js";

type Extra = RequestHandlerExtra<ServerRequest, ServerNotification>;

const SAMPLE_RATES = [8000, 16000, 22050, 24000, 44100, 48000] as const;
const sampleRate = z.union(SAMPLE_RATES.map((rate) => z.literal(rate)));
const bitRate = z.union([32000, 64000, 96000, 128000, 192000].map((rate) => z.literal(rate)));
const voiceId = z.string().regex(/^[A-Za-z0-9_-]+$/, "Voice IDs contain only letters, digits, - and _");

/** Accepted output extensions; the first is the default. */
const EXTENSIONS = { mp3: ["mp3"], wav: ["wav"], pcm: ["pcm", "raw"], mulaw: ["ulaw", "mulaw", "ul"], alaw: ["alaw", "al"] };
const MIME_TYPES = { mp3: "audio/mpeg", wav: "audio/wav", pcm: "audio/pcm", mulaw: "audio/basic", alaw: "audio/alaw" };
const INLINE_AUDIO_LIMIT = 5 * 1024 * 1024;
const INTERIM_LIMIT = 200;

const json = (value: unknown): CallToolResult => ({
  content: [{ type: "text", text: JSON.stringify(value, null, 2) }],
});

/** An error reply that still says where the usable part of the result is. */
const incomplete = (error: Error, value: object): CallToolResult => ({
  ...json({ error: hideKey(error.message), incomplete: true, ...value }),
  isError: true,
});

function hideKey(message: string): string {
  const key = process.env.XAI_API_KEY?.trim();
  return key ? message.replaceAll(key, "[XAI_API_KEY]") : message;
}

/** Turn failures into tool errors the model can read, never leaking the key. */
function guard<A>(handler: (args: A, extra: Extra) => Promise<CallToolResult>) {
  return async (args: A, extra: Extra): Promise<CallToolResult> => {
    try {
      return await handler(args, extra);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return { isError: true, content: [{ type: "text", text: hideKey(message) }] };
    }
  };
}

function progressReporter(extra: Extra) {
  const progressToken = extra._meta?.progressToken;
  let last = 0;
  return (progress: number, message: string, total?: number) => {
    if (progressToken === undefined || Date.now() - last < 1000) return;
    last = Date.now();
    extra
      .sendNotification({ method: "notifications/progress", params: { progressToken, progress, total, message } })
      .catch(() => {});
  };
}

const sttOptions = {
  model: z.string().optional().describe("Transcription model. Defaults to grok-voice-transcribe-2.0."),
  language: z.string().optional().describe("Language hint, e.g. en, fr, es-ES. Detected automatically when omitted. Required with format."),
  format: z.boolean().optional().describe('Write spoken numbers, currencies and units in written form ("$100"). Requires language.'),
  diarize: z.boolean().optional().describe("Label each speaker."),
  multichannel: z.boolean().optional().describe("Transcribe each audio channel separately."),
  channels: z.number().int().min(2).max(8).optional().describe("Channel count. Only for multichannel raw audio."),
  keyterm: z.array(z.string().min(1).max(50)).max(100).optional().describe("Names or terms to listen for."),
  filler_words: z.boolean().optional().describe('Keep "uh" and "um". Default false.'),
  vad_threshold: z.number().min(0).max(1).optional().describe("Skip audio less likely than this to be speech. Default 0 (off)."),
  redact: z.array(z.string().min(1)).optional().describe('Replace sensitive data with tags: "pii", "pci", "phi" or single types such as "ssn". Costs extra. Types are in get_voice_docs topic speech-to-text.'),
  include_words: z.boolean().default(false).describe("Return per-word timestamps in the reply. Can be long; output_path saves them to a file instead."),
  output_path: z.string().optional().describe("Also save the full transcript with word timestamps here. Must end in .json."),
  overwrite: z.boolean().default(false).describe("Allow replacing an existing transcript."),
};

function checkSttOptions(args: { format?: boolean; language?: string }) {
  if (args.format && !args.language) throw new Error("format needs language, e.g. language: \"en\".");
}

/** Shape a transcript for the reply: text first, bulky word lists only on request. */
function summarize(transcript: Transcript, options: { diarize?: boolean; words: boolean }) {
  const part = (item: { text: string; words?: Transcript["words"] }) => ({
    text: item.text,
    speakers: options.diarize && item.words ? speakerTurns(item.words) : undefined,
    words: options.words ? item.words : undefined,
  });
  return {
    ...part(transcript),
    language: transcript.language,
    duration: transcript.duration,
    channels: transcript.channels?.map((channel) => ({
      index: channel.index,
      language: channel.language,
      ...part(channel),
    })),
  };
}

const voiceLabels = {
  name: z.string().min(1),
  description: z.string().min(1),
  gender: z.enum(["male", "female", "neutral"]),
  accent: z.string().min(1).describe("e.g. British, American"),
  age: z.enum(["young", "middle-aged", "old"]),
  language: z.string().min(1).describe("e.g. en or en-US, region in capitals"),
  use_case: z.enum(["conversational", "narration", "characters", "educational", "advertisement", "social_media", "entertainment"]),
  tone: z.enum(["warm", "casual", "professional", "friendly", "authoritative", "expressive", "calm"]),
};

const readOnly = { readOnlyHint: true, openWorldHint: true };
const creates = { readOnlyHint: false, destructiveHint: false, openWorldHint: true };
/** For tools that can replace a file or clear a label. */
const replaces = { readOnlyHint: false, destructiveHint: true, openWorldHint: true };

export function createServer(): McpServer {
  const server = new McpServer({ name: "xai-voice", version: "1.0.0" }, { instructions: INSTRUCTIONS });

  server.registerTool(
    "text_to_speech",
    {
      title: "Text to speech",
      description: `Speak text in an xAI voice and save the audio to a file. Billed per character.\n\nControl pauses and delivery with speech tags in the text. ${TAG_SUMMARY} SSML is not supported. Example: "Wait. [long-pause] <whisper>Did you hear that?</whisper>"`,
      annotations: replaces,
      inputSchema: {
        text: z.string().optional().describe("Text to speak, with optional speech tags. Give this or text_file."),
        text_file: z.string().optional().describe("Path to a .txt or .md file to speak instead of text."),
        voice_id: voiceId.default("eve").describe("Built-in voice (see list_voices) or custom voice ID."),
        language: z.string().default("auto").describe(`Language code. Better set than left on auto. Supported: ${TTS_LANGUAGES}.`),
        codec: z.enum(["mp3", "wav", "pcm", "mulaw", "alaw"]).default("mp3"),
        sample_rate: sampleRate.optional().describe("Hz. Default 24000."),
        bit_rate: bitRate.optional().describe("MP3 only, bps. Default 128000."),
        speed: z.number().min(0.7).max(1.5).optional().describe("Overall pace. Default 1.0."),
        text_normalization: z.boolean().optional().describe('Read numbers and symbols as words ("$5" as "five dollars"). Default false.'),
        replace: z
          .record(z.string().min(1).max(100), z.string().max(128))
          .refine((map) => Object.keys(map).length <= 200, "At most 200 entries")
          .optional()
          .describe('Pronunciation fixes: phrase to respelling or IPA, e.g. {"nginx": "/ˈɛndʒɪn ˈɛks/"}.'),
        with_timestamps: z.boolean().default(false).describe("Also save per-character timings as JSON, and return word timings."),
        optimize_streaming_latency: z.number().int().min(0).max(2).optional().describe("0 best quality (default), 1 or 2 lower latency."),
        transport: z.enum(["auto", "rest", "websocket"]).default("auto").describe("auto uses REST, and WebSocket for text over 60,000 characters."),
        strict_tags: z.boolean().default(false).describe("Refuse text with unknown or unclosed speech tags before anything is billed, instead of only warning afterwards."),
        output_path: z.string().optional().describe("Where to save, with an extension that fits the codec. Relative paths go in the server's output folder. Default: a new file there."),
        overwrite: z.boolean().default(false).describe("Allow replacing an existing file."),
        include_audio: z.boolean().default(false).describe("Also return the audio itself in the reply (up to 5 MB). Uses a lot of context."),
      },
    },
    guard(async (args, extra) => {
      apiKey();
      if ((args.text === undefined) === (args.text_file === undefined)) throw new Error("Give either text or text_file.");
      let text = args.text;
      if (text === undefined) {
        const file = resolvePath(args.text_file!);
        if (![".txt", ".md"].includes(path.extname(file).toLowerCase())) throw new Error("text_file must be a .txt or .md file.");
        text = await readFile(file, "utf8");
      }
      if (!text.trim()) throw new Error("The text is empty.");
      if (args.bit_rate && args.codec !== "mp3") throw new Error("bit_rate only applies to mp3.");
      const characters = [...text].length;
      if (args.transport === "rest" && characters > REST_TEXT_LIMIT) {
        throw new Error(`REST takes up to ${REST_TEXT_LIMIT} characters; this text has ${characters}. Use transport auto.`);
      }
      const warnings = checkSpeechTags(text);
      if (args.strict_tags && warnings.length) throw new Error(`Nothing was generated. Fix the speech tags first:\n${warnings.join("\n")}`);
      const useSocket = args.transport === "websocket" || characters > REST_TEXT_LIMIT;

      const target = resolvePath(args.output_path ?? timestampName(`speech-${args.voice_id}`, EXTENSIONS[args.codec][0]!));
      const timingsFor = (audioFile: string) => `${audioFile}.timestamps.json`;
      await prepareOutput(target, args.overwrite, EXTENSIONS[args.codec]);
      if (args.with_timestamps) await prepareOutput(timingsFor(target), args.overwrite, ["json"]);

      const input = {
        text,
        voice_id: args.voice_id,
        language: args.language,
        codec: args.codec,
        sample_rate: args.sample_rate,
        bit_rate: args.bit_rate,
        speed: args.speed,
        text_normalization: args.text_normalization,
        with_timestamps: args.with_timestamps || undefined,
        optimize_streaming_latency: args.optimize_streaming_latency,
        replace: args.replace,
      };
      const progress = progressReporter(extra);
      const result = useSocket
        ? await speakSocket(input, (bytes) => progress(bytes, `Received ${Math.round(bytes / 1024)} KB of audio`), extra.signal)
        : await speakRest(input, extra.signal);
      if (!result.audio.length) throw new Error("xAI returned no audio.");
      // A partial result gets its own name, so it never replaces a complete one.
      const file = result.error
        ? await save(siblingName(target, "partial"), result.audio, false)
        : await save(target, result.audio, args.overwrite);
      const timingsFile =
        result.timestamps &&
        (await save(timingsFor(file), JSON.stringify({ duration: result.duration, ...result.timestamps }), args.overwrite));
      if (result.error) {
        return incomplete(result.error, { file, bytes: result.audio.length, duration: result.duration, timestamps_file: timingsFile });
      }
      if (file !== target) warnings.push(`${target} was taken by another call, so this was saved under a new name.`);

      const words = result.timestamps && wordsFromChars(result.timestamps);
      const tooBig = args.include_audio && result.audio.length > INLINE_AUDIO_LIMIT;
      if (tooBig) warnings.push("The audio is over 5 MB, so it is only in the file.");
      const reply = json({
        file,
        bytes: result.audio.length,
        characters,
        voice_id: args.voice_id,
        codec: args.codec,
        sample_rate: args.sample_rate ?? 24000,
        duration: result.duration,
        timestamps_file: timingsFile,
        words: words?.slice(0, 200),
        words_omitted: words && words.length > 200 ? words.length - 200 : undefined,
        trace_id: result.trace_id,
        warnings: warnings.length ? warnings : undefined,
      });
      if (args.include_audio && !tooBig) {
        reply.content.push({ type: "audio", data: result.audio.toString("base64"), mimeType: MIME_TYPES[args.codec] });
      }
      return reply;
    }),
  );

  server.registerTool(
    "speech_to_text",
    {
      title: "Speech to text",
      description:
        "Transcribe an audio or video file, or a public URL, with xAI. Supports speaker labels, per-channel transcripts, key terms, number formatting and redaction. Files are uploaded to xAI. Billed by audio length.",
      annotations: replaces,
      inputSchema: {
        file_path: z.string().optional().describe("Local audio or video file, up to 500 MB. Give this or url."),
        url: z.url({ protocol: /^https?$/ }).optional().describe("Public URL that xAI downloads itself."),
        audio_format: z.enum(["pcm", "mulaw", "alaw"]).optional().describe("Only for raw audio without a header."),
        sample_rate: sampleRate.optional().describe("Hz. Only for raw audio, where it is required."),
        show_redacted_text: z.boolean().optional().describe("With redact, return the original words next to each tag."),
        ...sttOptions,
      },
    },
    guard(async (args, extra) => {
      apiKey();
      checkSttOptions(args);
      if ((args.file_path === undefined) === (args.url === undefined)) throw new Error("Give either file_path or url.");
      if (args.audio_format && !args.sample_rate) throw new Error("Raw audio needs sample_rate.");
      if (args.audio_format && args.multichannel && !args.channels) throw new Error("Multichannel raw audio needs channels.");
      if (args.show_redacted_text && !args.redact?.length) throw new Error("show_redacted_text only works with redact.");

      const form = new FormData();
      const fields = {
        model: args.model,
        audio_format: args.audio_format,
        sample_rate: args.sample_rate,
        language: args.language,
        format: args.format,
        multichannel: args.multichannel,
        channels: args.channels,
        diarize: args.diarize,
        filler_words: args.filler_words,
        vad_threshold: args.vad_threshold,
        show_redacted_text: args.show_redacted_text,
        url: args.url,
      };
      for (const [name, value] of Object.entries(fields)) if (value !== undefined) form.append(name, String(value));
      for (const term of args.keyterm ?? []) form.append("keyterm", term);
      for (const type of args.redact ?? []) form.append("redact", type);
      if (args.file_path !== undefined) {
        const file = await audioInput(args.file_path, args.audio_format !== undefined);
        // The API ignores options sent after the file, so it goes last.
        form.append("file", await openAsBlob(file), path.basename(file));
      }

      const target = args.output_path && resolvePath(args.output_path);
      if (target) await prepareTranscript(target, args.overwrite);
      const transcript = await requestJson<Transcript>("/stt", {
        method: "POST",
        form,
        timeoutMs: 30 * 60_000,
        signal: extra.signal,
      });
      const output = target && (await save(target, JSON.stringify(transcript, null, 2), args.overwrite));
      return json({
        ...summarize(transcript, { diarize: args.diarize, words: args.include_words || !!args.show_redacted_text }),
        output_file: output,
      });
    }),
  );

  server.registerTool(
    "speech_to_text_stream",
    {
      title: "Streaming speech to text",
      description:
        "Transcribe a local file through xAI's real-time endpoint, to get or test streaming behaviour: interim results, endpointing, Smart Turn, forced finalizing. For ordinary transcription use speech_to_text, which is faster. By default this takes as long as the recording. Takes WAV (16-bit PCM, µ-law, A-law), Ogg-Opus (.opus, .ogg) or raw audio.",
      annotations: replaces,
      inputSchema: {
        file_path: z.string().describe("Local audio file."),
        encoding: z.enum(["pcm", "mulaw", "alaw"]).optional().describe("Only for raw audio without a header."),
        sample_rate: sampleRate.optional().describe("Hz. Only for raw audio, where it is required."),
        interim_results: z.boolean().default(false).describe("Also collect the changing partial results. Not sent with redact."),
        endpointing: z.number().int().min(0).max(5000).optional().describe("Extra silence in ms that ends an utterance. Default 400. Ignored with smart_turn."),
        smart_turn: z.number().min(0).max(1).optional().describe("End turns by model confidence: 0.5 balanced, 0.7 for dictation, 0.9 very cautious."),
        smart_turn_timeout: z.number().int().min(1).max(5000).optional().describe("Longest silence in ms before a turn ends anyway. Needs smart_turn."),
        finalize_at: z
          .array(z.object({ at_ms: z.number().min(0), channel: z.number().int().min(0).max(7).optional() }))
          .optional()
          .describe("Force the utterance to end at these points in the audio, as push-to-talk does."),
        pace: z.number().min(0.5).max(20).default(1).describe("Sending speed. 1 is real time, as xAI recommends; higher is quicker but may be less reliable."),
        ...sttOptions,
      },
    },
    guard(async (args, extra) => {
      apiKey();
      checkSttOptions(args);
      if (args.smart_turn_timeout !== undefined && args.smart_turn === undefined) throw new Error("smart_turn_timeout needs smart_turn.");
      if (args.encoding && !args.sample_rate) throw new Error("Raw audio needs sample_rate.");

      const audio = await loadStreamAudio(args);
      if (args.multichannel && audio.encoding === "opus") throw new Error("Opus streaming is mono only. Use speech_to_text for multichannel.");
      if (args.multichannel && audio.channels < 2) throw new Error("multichannel needs audio with at least 2 channels.");
      if (!args.multichannel && audio.channels > 1) {
        throw new Error(`This audio has ${audio.channels} channels. Set multichannel: true, or convert it to mono: ffmpeg -i in.wav -ac 1 out.wav`);
      }
      const target = args.output_path && resolvePath(args.output_path);
      if (target) await prepareTranscript(target, args.overwrite);

      const totalMs = audioMs(audio);
      const progress = progressReporter(extra);
      const { assembler, error } = await transcribeSocket(
        audio,
        {
          model: args.model,
          encoding: audio.encoding,
          sample_rate: audio.encoding === "opus" ? undefined : audio.sampleRate,
          interim_results: args.interim_results,
          endpointing: args.endpointing,
          language: args.language,
          format: args.format,
          diarize: args.diarize,
          filler_words: args.filler_words,
          multichannel: args.multichannel,
          channels: args.multichannel ? audio.channels : undefined,
          keyterm: args.keyterm,
          smart_turn: args.smart_turn,
          smart_turn_timeout: args.smart_turn_timeout,
          vad_threshold: args.vad_threshold,
          redact: args.redact,
        },
        {
          multichannel: args.multichannel ?? false,
          pace: args.pace,
          finalizeAt: args.finalize_at ?? [],
          onProgress: (sent) => progress(sent, `Sent ${Math.round(sent / 1000)} of ${Math.round(totalMs / 1000)} s`, totalMs),
          signal: extra.signal,
        },
      );
      const transcript = assembler.result(args.multichannel ?? false);
      let output: string | undefined;
      if (target) {
        const full = { ...transcript, utterances: assembler.utterances, interim: args.interim_results ? assembler.interim : undefined };
        const text = JSON.stringify(full, null, 2);
        output = error ? await save(siblingName(target, "partial"), text, false) : await save(target, text, args.overwrite);
      }
      const reply = {
        ...summarize(transcript, { diarize: args.diarize, words: args.include_words }),
        utterances: assembler.utterances.map(({ words: _words, ...utterance }) => utterance),
        interim: args.interim_results
          ? assembler.interim.slice(0, INTERIM_LIMIT).map((event) => ({
              channel: event.channel_index,
              start: event.start,
              duration: event.duration,
              text: event.text,
              end_of_turn_confidence: event.end_of_turn_confidence,
            }))
          : undefined,
        interim_omitted:
          args.interim_results && assembler.interim.length > INTERIM_LIMIT ? assembler.interim.length - INTERIM_LIMIT : undefined,
        output_file: output,
      };
      return error ? incomplete(error, reply) : json(reply);
    }),
  );

  server.registerTool(
    "list_voices",
    {
      title: "List built-in voices",
      description: "List xAI's built-in voices. Custom voices are separate: see list_custom_voices.",
      annotations: readOnly,
      inputSchema: {},
    },
    guard(async (_args, extra) => json(await requestJson("/tts/voices", { signal: extra.signal }))),
  );

  server.registerTool(
    "get_voice",
    {
      title: "Get a built-in voice",
      description: "Get one built-in voice by ID, for example to check that it exists.",
      annotations: readOnly,
      inputSchema: { voice_id: voiceId },
    },
    guard(async ({ voice_id }, extra) => json(await requestJson(`/tts/voices/${voice_id}`, { signal: extra.signal }))),
  );

  server.registerTool(
    "list_custom_voices",
    {
      title: "List custom voices",
      description: "List the team's cloned voices, one page at a time.",
      annotations: readOnly,
      inputSchema: {
        limit: z.number().int().min(1).max(1000).optional().describe("Page size. Default 100."),
        pagination_token: z.string().optional().describe("From the previous page."),
      },
    },
    guard(async (args, extra) => {
      const query = new URLSearchParams();
      if (args.limit) query.set("limit", String(args.limit));
      if (args.pagination_token) query.set("pagination_token", args.pagination_token);
      return json(await requestJson(`/custom-voices${query.size ? `?${query}` : ""}`, { signal: extra.signal }));
    }),
  );

  server.registerTool(
    "get_custom_voice",
    {
      title: "Get a custom voice",
      description: "Get one cloned voice's details.",
      annotations: readOnly,
      inputSchema: { voice_id: voiceId },
    },
    guard(async ({ voice_id }, extra) => json(await requestJson(`/custom-voices/${voice_id}`, { signal: extra.signal }))),
  );

  server.registerTool(
    "create_custom_voice",
    {
      title: "Clone a voice",
      description:
        "Clone a voice from a recording of up to 120 seconds (90 or more is best). Only clone a voice whose owner has agreed. Needs an xAI Enterprise plan; without one, create the voice at console.x.ai and use its ID here. See get_voice_docs topic custom-voices.",
      annotations: creates,
      inputSchema: { file_path: z.string().describe("Local recording, ideally WAV, 24 kHz, mono."), ...z.object(voiceLabels).partial().shape },
    },
    guard(async ({ file_path, ...labels }, extra) => {
      apiKey();
      const file = await audioInput(file_path, false);
      const form = new FormData();
      for (const [name, value] of Object.entries(labels)) if (value !== undefined) form.append(name, value);
      form.append("file", await openAsBlob(file), path.basename(file));
      return json(
        await requestJson("/custom-voices", { method: "POST", form, timeoutMs: 5 * 60_000, retry: false, signal: extra.signal }),
      );
    }),
  );

  server.registerTool(
    "update_custom_voice",
    {
      title: "Edit a custom voice",
      description: "Change a cloned voice's labels. Omitted fields stay; null clears a field. The sound cannot be changed.",
      annotations: { ...replaces, idempotentHint: true },
      inputSchema: {
        voice_id: voiceId,
        name: voiceLabels.name.nullable().optional(),
        description: voiceLabels.description.nullable().optional(),
        gender: voiceLabels.gender.nullable().optional(),
        accent: voiceLabels.accent.nullable().optional(),
        age: voiceLabels.age.nullable().optional(),
        language: voiceLabels.language.nullable().optional(),
        use_case: voiceLabels.use_case.nullable().optional(),
        tone: voiceLabels.tone.nullable().optional(),
      },
    },
    guard(async ({ voice_id, ...changes }, extra) => {
      if (Object.values(changes).every((value) => value === undefined)) throw new Error("Nothing to change.");
      return json(await requestJson(`/custom-voices/${voice_id}`, { method: "PATCH", json: changes, signal: extra.signal }));
    }),
  );

  server.registerTool(
    "delete_custom_voice",
    {
      title: "Delete a custom voice",
      description: "Permanently delete a cloned voice and its recording. This cannot be undone: confirm with the user first.",
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
      inputSchema: { voice_id: voiceId },
    },
    guard(async ({ voice_id }, extra) =>
      json(await requestJson(`/custom-voices/${voice_id}`, { method: "DELETE", signal: extra.signal })),
    ),
  );

  server.registerTool(
    "download_custom_voice_audio",
    {
      title: "Download a custom voice's recording",
      description: "Save the reference recording a cloned voice was made from.",
      annotations: replaces,
      inputSchema: {
        voice_id: voiceId,
        output_path: z.string().optional().describe("Default: a new file in the server's output folder."),
        overwrite: z.boolean().default(false),
      },
    },
    guard(async ({ voice_id, output_path, overwrite }, extra) => {
      const allowed = [...AUDIO_EXTENSIONS, "audio"];
      // Check a given path before downloading.
      if (output_path !== undefined) await prepareOutput(resolvePath(output_path), overwrite, allowed);
      const response = await request(`/custom-voices/${voice_id}/audio`, { timeoutMs: 5 * 60_000, signal: extra.signal });
      const type = response.headers.get("content-type")?.split(";")[0] ?? "";
      const extension =
        { "audio/wav": "wav", "audio/x-wav": "wav", "audio/mpeg": "mp3", "audio/flac": "flac", "audio/ogg": "ogg", "audio/mp4": "m4a", "audio/aac": "aac" }[type] ?? "audio";
      const target = resolvePath(output_path ?? timestampName(`reference-${voice_id}`, extension));
      await prepareOutput(target, overwrite, allowed);
      const audio = Buffer.from(await response.arrayBuffer());
      const file = await save(target, audio, overwrite);
      return json({ file, bytes: audio.length, content_type: type });
    }),
  );

  server.registerTool(
    "get_voice_docs",
    {
      title: "Voice documentation",
      description: `Read how to use the voice tools. Free, no API call. Topics: ${DOC_TOPICS.map((topic) => `${topic} (${DOCS[topic].title})`).join("; ")}.`,
      annotations: { readOnlyHint: true, openWorldHint: false },
      inputSchema: { topic: z.enum(DOC_TOPICS).default("speech-tags") },
    },
    async ({ topic }) => ({ content: [{ type: "text", text: DOCS[topic].text }] }),
  );

  for (const topic of DOC_TOPICS) {
    server.registerResource(
      topic,
      `xai-voice://docs/${topic}`,
      { title: DOCS[topic].title, mimeType: "text/markdown" },
      async (uri) => ({ contents: [{ uri: uri.href, mimeType: "text/markdown", text: DOCS[topic].text }] }),
    );
  }

  return server;
}

async function loadStreamAudio(args: {
  file_path: string;
  encoding?: "pcm" | "mulaw" | "alaw";
  sample_rate?: number;
  channels?: number;
}): Promise<StreamAudio> {
  const file = await audioInput(args.file_path, args.encoding !== undefined);
  const extension = path.extname(file).toLowerCase();
  if (!args.encoding && ![".wav", ".opus", ".ogg"].includes(extension)) {
    throw new Error("Streaming takes WAV, Ogg-Opus or raw audio. Convert first (ffmpeg -i in.mp3 -ar 16000 -ac 1 -c:a pcm_s16le out.wav) or use speech_to_text.");
  }
  const data = await readFile(file);
  if (args.encoding) {
    return { encoding: args.encoding, sampleRate: args.sample_rate!, channels: args.channels ?? 1, data };
  }
  if (extension !== ".wav") return { encoding: "opus", sampleRate: 48000, channels: 1, data: oggOpusPackets(data) };
  const wav = parseWav(data);
  if (!(SAMPLE_RATES as readonly number[]).includes(wav.sampleRate)) {
    throw new Error(`Unsupported sample rate ${wav.sampleRate} Hz. Resample first: ffmpeg -i in.wav -ar 16000 out.wav`);
  }
  if (wav.channels > 8) throw new Error("At most 8 channels are supported.");
  return wav;
}

