import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { oggOpusPackets, opusPacketMs, parseWav, wordsFromChars, wrapWav } from "../dist/audio.js";
import { describeHttpError } from "../dist/client.js";
import { outputDir, save } from "../dist/files.js";
import { checkSpeechTags } from "../dist/speech-tags.js";
import { splitText } from "../dist/tts.js";
import { startMock } from "./mock.mjs";

// scripts/bundle.sh points this at the packaged server.
const entry = process.env.XAI_TEST_ENTRY || fileURLToPath(new URL("../dist/index.js", import.meta.url));
const dir = mkdtempSync(path.join(tmpdir(), "xai-voice-"));
const at = (name) => path.join(dir, name);
let mock;
let client;

async function connect(env) {
  const connected = new Client({ name: "test", version: "1" });
  await connected.connect(new StdioClientTransport({ command: process.execPath, args: [entry], env, stderr: "ignore" }));
  return connected;
}
const raw = (name, args = {}, from = client) => from.callTool({ name, arguments: args });
async function call(name, args) {
  const result = await raw(name, args);
  assert.ok(!result.isError, result.content[0].text);
  return JSON.parse(result.content[0].text);
}
async function fails(name, args, pattern) {
  const result = await raw(name, args);
  assert.ok(result.isError, "expected an error");
  assert.match(result.content[0].text, pattern);
}

before(async () => {
  mock = await startMock();
  client = await connect({ XAI_API_KEY: "test-key", XAI_BASE_URL: mock.url, XAI_OUTPUT_DIR: dir });
  writeFileSync(at("mono.wav"), wrapWav(Buffer.alloc(16000 * 2), 16000)); // 1 s
  const stereo = wrapWav(Buffer.alloc(16000 * 2), 16000);
  stereo.writeUInt16LE(2, 22);
  writeFileSync(at("stereo.wav"), stereo);
});
after(async () => {
  await client.close();
  mock.close();
  rmSync(dir, { recursive: true });
});

test("lists every tool and serves the docs as tool and resources", async () => {
  const { tools } = await client.listTools();
  assert.equal(tools.length, 12);
  assert.match(tools.find((tool) => tool.name === "text_to_speech").description, /\[long-pause\].*<whisper>/s);
  assert.match(client.getInstructions(), /\[pause\]/);
  assert.match((await raw("get_voice_docs")).content[0].text, /\[long-pause\]/);
  const { resources } = await client.listResources();
  assert.equal(resources.length, 5);
  for (const { uri } of resources) assert.ok((await client.readResource({ uri })).contents[0].text.length > 200);
});

test("the extension manifest matches the server", async () => {
  const read = (name) => JSON.parse(readFileSync(new URL(`../${name}`, import.meta.url), "utf8"));
  const manifest = read("manifest.json");
  const { tools } = await client.listTools();
  assert.deepEqual(manifest.tools.map((tool) => tool.name).sort(), tools.map((tool) => tool.name).sort());
  assert.equal(manifest.version, read("package.json").version);
  assert.equal(manifest.version, client.getServerVersion().version);
});

test("an unfilled output folder setting falls back to the default", () => {
  const before = process.env.XAI_OUTPUT_DIR;
  process.env.XAI_OUTPUT_DIR = "${user_config.output_dir}";
  try {
    assert.equal(outputDir(), path.join(homedir(), "xai-voice"));
  } finally {
    if (before === undefined) delete process.env.XAI_OUTPUT_DIR;
    else process.env.XAI_OUTPUT_DIR = before;
  }
});

test("text_to_speech passes every option and saves the audio", async () => {
  const replace = { nginx: "/ˈɛndʒɪn ˈɛks/" };
  const result = await call("text_to_speech", {
    text: "Hi [pause] nginx", voice_id: "ara", language: "en", sample_rate: 44100, bit_rate: 192000, speed: 1.2,
    text_normalization: true, optimize_streaming_latency: 1, replace, output_path: "out.mp3", include_audio: false,
  });
  assert.equal(readFileSync(at("out.mp3"), "utf8"), "MP3DATA");
  assert.equal(result.file, at("out.mp3"));
  assert.equal(result.warnings, undefined);
  const { json, auth } = mock.requests.at(-1);
  assert.equal(auth, "Bearer test-key");
  assert.deepEqual(json, {
    text: "Hi [pause] nginx", voice_id: "ara", language: "en", speed: 1.2, text_normalization: true,
    optimize_streaming_latency: 1, replace, output_format: { codec: "mp3", sample_rate: 44100, bit_rate: 192000 },
  });
});

test("text_to_speech never overwrites or spends money unless told to", async () => {
  writeFileSync(at("keep.mp3"), "mine");
  const count = mock.requests.length;
  await fails("text_to_speech", { text: "x", output_path: "keep.mp3" }, /already exists/);
  await fails("text_to_speech", { text: "  " }, /empty/);
  await fails("text_to_speech", { text: "x", codec: "wav", bit_rate: 64000 }, /only applies to mp3/);
  assert.equal(mock.requests.length, count);
  assert.equal(readFileSync(at("keep.mp3"), "utf8"), "mine");
  await call("text_to_speech", { text: "x", output_path: "keep.mp3", overwrite: true });
  assert.equal(readFileSync(at("keep.mp3"), "utf8"), "MP3DATA");
});

test("text_to_speech returns timestamps in both documented shapes, and inline audio", async () => {
  const result = await raw("text_to_speech", { text: "ab cd", with_timestamps: true, output_path: "t.mp3", include_audio: true });
  const body = JSON.parse(result.content[0].text);
  assert.deepEqual(body.words, [{ text: "ab", start: 0, end: 2 }, { text: "cd", start: 3, end: 5 }]);
  assert.equal(JSON.parse(readFileSync(body.timestamps_file)).graph_chars.length, 5);
  assert.equal(Buffer.from(result.content[1].data, "base64").toString(), "TIMED");
});

test("text over 60,000 characters goes over WebSocket", async () => {
  const text = `${"word ".repeat(12_000)}the end`;
  writeFileSync(at("long.txt"), text);
  const result = await call("text_to_speech", { text_file: at("long.txt"), codec: "wav", with_timestamps: true, replace: { a: "b" }, output_path: "long.wav" });
  const session = mock.sockets.at(-1);
  assert.equal(session.auth, "Bearer test-key");
  assert.equal(session.query.get("codec"), "pcm");
  assert.equal(session.query.get("voice"), "eve");
  assert.deepEqual(session.messages[0], { type: "session.update", replace: { a: "b" } });
  assert.equal(session.messages.filter((message) => message.type === "text.delta").map((message) => message.delta).join(""), text);
  assert.deepEqual([...parseWav(readFileSync(at("long.wav"))).data], [1, 0, 2, 0, 3, 0]);
  assert.equal(result.duration, 0.75);
  assert.deepEqual(result.words, [{ text: "Hi!", start: 0, end: 0.75 }]);
});

test("parallel calls each keep their audio", async () => {
  const results = await Promise.all(Array.from({ length: 8 }, () => call("text_to_speech", { text: "x" })));
  assert.equal(new Set(results.map((result) => result.file)).size, 8);
  const same = await Promise.all([1, 2].map(() => raw("text_to_speech", { text: "x", output_path: "same.mp3" })));
  const files = same.filter((result) => !result.isError).map((result) => JSON.parse(result.content[0].text).file);
  assert.ok(files.length >= 1);
  assert.equal(new Set(files).size, files.length);
});

test("saving never loses a result to a name taken in the meantime", async () => {
  writeFileSync(at("taken.mp3"), "theirs");
  const file = await save(at("taken.mp3"), "ours", false);
  assert.notEqual(file, at("taken.mp3"));
  assert.match(file, /\.mp3$/);
  assert.equal(readFileSync(file, "utf8"), "ours");
  assert.equal(readFileSync(at("taken.mp3"), "utf8"), "theirs");
});

test("a dropped speech stream keeps the audio that arrived", async () => {
  writeFileSync(at("whole.mp3"), "complete");
  const result = await raw("text_to_speech", { text: "x", voice_id: "drops", transport: "websocket", output_path: "whole.mp3", overwrite: true });
  assert.ok(result.isError);
  const body = JSON.parse(result.content[0].text);
  assert.equal(body.incomplete, true);
  assert.match(body.error, /closed the stream early/);
  assert.match(path.basename(body.file), /^whole\.partial-.*\.mp3$/);
  assert.deepEqual([...readFileSync(body.file)], [1, 0]);
  assert.equal(readFileSync(at("whole.mp3"), "utf8"), "complete");
});

test("a dropped transcription stream keeps the finished text", async () => {
  const result = await raw("speech_to_text_stream", { file_path: at("mono.wav"), model: "drops", pace: 20, output_path: "dropped.json" });
  assert.ok(result.isError);
  const body = JSON.parse(result.content[0].text);
  assert.equal(body.text, "first second");
  assert.equal(body.duration, 2);
  assert.equal(JSON.parse(readFileSync(body.output_file)).text, "first second");
  assert.ok(!existsSync(at("dropped.json")));
});

test("outputs only replace files of their own kind", async () => {
  writeFileSync(at("settings.json"), '{"theme":"dark"}');
  writeFileSync(at(".zshrc"), "mine");
  const count = mock.requests.length;
  await fails("text_to_speech", { text: "x", output_path: ".zshrc", overwrite: true }, /must end in \.mp3/);
  await fails("text_to_speech", { text: "x", codec: "wav", output_path: "a.mp3" }, /must end in \.wav/);
  await fails("speech_to_text", { file_path: at("mono.wav"), output_path: ".zshrc", overwrite: true }, /must end in \.json/);
  await fails("speech_to_text", { file_path: at("mono.wav"), output_path: "settings.json", overwrite: true }, /not a transcript/);
  await fails("download_custom_voice_audio", { voice_id: "nlbqfwie", output_path: ".zshrc", overwrite: true }, /must end in/);
  assert.equal(mock.requests.length, count);
  assert.equal(readFileSync(at(".zshrc"), "utf8"), "mine");
  for (let i = 0; i < 2; i++) await call("speech_to_text", { file_path: at("mono.wav"), output_path: "again.json", overwrite: true });
});

test("tools that can replace files say so", async () => {
  const { tools } = await client.listTools();
  const destructive = tools.filter((tool) => tool.annotations.destructiveHint).map((tool) => tool.name).sort();
  assert.deepEqual(destructive, [
    "delete_custom_voice", "download_custom_voice_audio", "speech_to_text", "speech_to_text_stream", "text_to_speech", "update_custom_voice",
  ]);
});

test("strict_tags stops bad markup before it is billed", async () => {
  const count = mock.requests.length;
  await fails("text_to_speech", { text: "<break/> hi", strict_tags: true }, /Nothing was generated.*SSML/s);
  assert.equal(mock.requests.length, count);
  assert.equal((await call("text_to_speech", { text: "<break/> hi" })).warnings.length, 1);
  await call("text_to_speech", { text: "[pause] hi", strict_tags: true });
});

test("word timings leave out speech tags", () => {
  const words = (text) => {
    const chars = [...text];
    return wordsFromChars({ graph_chars: chars, graph_times: chars.map((_, i) => [i, i + 1]) }).map((word) => word.text);
  };
  assert.deepEqual(words("Wait. [long-pause] <whisper>Did you hear?</whisper> 😀 ok"), ["Wait.", "Did", "you", "hear?", "😀", "ok"]);
  assert.deepEqual(words("a[pause]b <emphasis>un</emphasis>real [1] <b>"), ["a", "b", "unreal", "[1]", "<b>"]);
});

test("hints fit the endpoint that failed", () => {
  assert.doesNotMatch(describeHttpError(403, "", "POST /tts"), /Enterprise/);
  assert.match(describeHttpError(403, "", "POST /custom-voices"), /Enterprise/);
  assert.doesNotMatch(describeHttpError(502, "", "POST /tts"), /URL/);
});

test("WAV files with an unset data size are read to the end", () => {
  const wav = wrapWav(Buffer.alloc(3200, 1), 16000);
  for (const size of [0, 0xffffffff]) {
    wav.writeUInt32LE(size, 40);
    assert.equal(parseWav(wav).data.length, 3200);
  }
  assert.throws(() => parseWav(wrapWav(Buffer.alloc(0), 16000)), /no readable audio/);
});

test("a rejected WebSocket handshake reports the API's reason", async () => {
  await fails("text_to_speech", { text: "x", voice_id: "missing", transport: "websocket" }, /404: unknown voice/);
});

test("speech_to_text sends options before the file and groups speakers", async () => {
  const result = await call("speech_to_text", {
    file_path: at("mono.wav"), language: "en", format: true, diarize: true, keyterm: ["xAI", "Grok"], redact: ["pii", "pci"],
    filler_words: true, vad_threshold: 0.2, output_path: "transcript.json",
  });
  const { fields } = mock.requests.at(-1);
  assert.equal(fields.at(-1)[0], "file");
  assert.equal(fields.at(-1)[1].size, 32044);
  assert.deepEqual(fields.slice(0, -1), [
    ["language", "en"], ["format", "true"], ["diarize", "true"], ["filler_words", "true"], ["vad_threshold", "0.2"],
    ["keyterm", "xAI"], ["keyterm", "Grok"], ["redact", "pii"], ["redact", "pci"],
  ]);
  assert.deepEqual(result.speakers.map(({ speaker, text }) => [speaker, text]), [[0, "Hi there."], [1, "Hello."]]);
  assert.equal(result.words, undefined);
  assert.equal(JSON.parse(readFileSync(at("transcript.json"))).words.length, 3);
});

test("speech_to_text takes URLs and refuses bad input", async () => {
  await call("speech_to_text", { url: "https://example.com/a.mp3" });
  assert.deepEqual(mock.requests.at(-1).fields, [["url", "https://example.com/a.mp3"]]);
  writeFileSync(at("secret.env"), "KEY=1");
  await fails("speech_to_text", { file_path: at("secret.env") }, /Unsupported file type/);
  await fails("speech_to_text", { file_path: at("mono.wav"), format: true }, /needs language/);
  await fails("speech_to_text", {}, /either file_path or url/);
});

test("speech_to_text_stream rebuilds the transcript without repeats", async () => {
  const started = Date.now();
  const result = await call("speech_to_text_stream", {
    file_path: at("mono.wav"), interim_results: true, smart_turn: 0.7, smart_turn_timeout: 3000, keyterm: ["a", "b"],
    pace: 5, finalize_at: [{ at_ms: 500 }],
  });
  assert.ok(Date.now() - started >= 170, "frames should be paced");
  assert.equal(result.text, "one two three");
  assert.deepEqual(result.utterances.map((utterance) => utterance.text), ["one two", "three"]);
  assert.deepEqual(result.interim.map((event) => event.text), ["one"]);
  const session = mock.sockets.at(-1);
  assert.equal(Buffer.concat(session.frames).length, 32000);
  assert.equal(session.frames[0].length, 3200);
  assert.deepEqual(session.messages, [{ type: "finalize" }, { type: "audio.done" }]);
  assert.deepEqual(session.query.getAll("keyterm"), ["a", "b"]);
  assert.equal(session.query.get("smart_turn_timeout"), "3000");
  assert.equal(session.query.get("sample_rate"), "16000");
});

test("speech_to_text_stream says when interim results are cut", async () => {
  const result = await call("speech_to_text_stream", { file_path: at("mono.wav"), model: "chatty", interim_results: true, pace: 20 });
  assert.equal(result.interim.length, 200);
  assert.equal(result.interim_omitted, 50);
});

test("speech_to_text_stream keeps channels apart", async () => {
  await fails("speech_to_text_stream", { file_path: at("stereo.wav") }, /2 channels/);
  const result = await call("speech_to_text_stream", { file_path: at("stereo.wav"), multichannel: true, pace: 20 });
  assert.deepEqual(result.channels.map(({ index, text }) => [index, text]), [[0, "agent"], [1, "customer"]]);
  assert.equal(mock.sockets.at(-1).query.get("channels"), "2");
});

test("voice management", async () => {
  assert.equal((await call("list_voices")).voices[0].voice_id, "eve");
  await call("list_custom_voices", { limit: 5, pagination_token: "a b" });
  assert.equal(mock.requests.at(-1).query.get("pagination_token"), "a b");
  await call("create_custom_voice", { file_path: at("mono.wav"), name: "Me", tone: "warm" });
  assert.deepEqual(mock.requests.at(-1).fields.slice(0, 2), [["name", "Me"], ["tone", "warm"]]);
  await call("update_custom_voice", { voice_id: "nlbqfwie", tone: null, name: "New" });
  assert.deepEqual(mock.requests.at(-1).json, { tone: null, name: "New" });
  const { file } = await call("download_custom_voice_audio", { voice_id: "nlbqfwie" });
  assert.equal(readFileSync(file, "utf8"), "REFERENCE");
  assert.ok(file.endsWith(".wav"));
  assert.deepEqual(await call("delete_custom_voice", { voice_id: "nlbqfwie" }), { deleted: true });
  await fails("get_voice", { voice_id: "nobody" }, /404/);
  await fails("get_voice", { voice_id: "../custom-voices" }, /Voice IDs contain only/);
});

test("retries temporary errors, but never repeats a voice creation", async () => {
  mock.failNext(503);
  await call("list_voices");
  mock.failNext(500);
  const count = mock.requests.length;
  await fails("create_custom_voice", { file_path: at("mono.wav") }, /500/);
  assert.equal(mock.requests.length, count + 1);
  mock.failNext(400);
  await fails("list_voices", {}, /400: mock failure/);
});

test("key problems are explained and the key is never shown", async () => {
  const none = await connect({ XAI_BASE_URL: mock.url, XAI_OUTPUT_DIR: dir });
  assert.match((await raw("list_voices", {}, none)).content[0].text, /XAI_API_KEY is not set/);
  assert.ok(!(await raw("get_voice_docs", { topic: "pronunciation" }, none)).isError);
  await none.close();
  const wrong = await connect({ XAI_API_KEY: "wrong-secret", XAI_BASE_URL: mock.url });
  const { text } = (await raw("list_voices", {}, wrong)).content[0];
  assert.match(text, /401/);
  assert.doesNotMatch(text, /wrong-secret/);
  await wrong.close();
});

test("speech tag checks", () => {
  assert.deepEqual(checkSpeechTags("Wait [pause] <slow><soft>hi</soft></slow> 3 < 4 [1] a <b"), []);
  assert.match(checkSpeechTags('<break time="1s"/>')[0], /\[pause\]/);
  assert.match(checkSpeechTags("[whisper] hi")[0], /wrapping tag/);
  assert.match(checkSpeechTags("<whisper>hi")[0], /never closed/);
});

test("splitting never breaks a character", () => {
  const text = "a" + "😀".repeat(50);
  const parts = splitText(text, 10);
  assert.equal(parts.join(""), text);
  for (const part of parts) assert.ok(part.isWellFormed());
});

test("Ogg-Opus packets are unpacked, including across pages", () => {
  const page = (lacing, body) => Buffer.concat([Buffer.from("OggS"), Buffer.alloc(22), Buffer.from([lacing.length, ...lacing]), body]);
  const big = Buffer.alloc(300, 7);
  const file = Buffer.concat([
    page([8], Buffer.from("OpusHead")), page([8], Buffer.from("OpusTags")),
    page([3, 255], Buffer.concat([Buffer.from([0x78, 1, 2]), big.subarray(0, 255)])), page([45], big.subarray(255)),
  ]);
  const packets = oggOpusPackets(file);
  assert.deepEqual(packets.map((packet) => packet.length), [3, 300]);
  assert.equal(opusPacketMs(packets[0]), 20);
  const stereo = Buffer.concat([page([10], Buffer.from("OpusHead\x01\x02")), page([8], Buffer.from("OpusTags"))]);
  assert.throws(() => oggOpusPackets(stereo), /mono only/);
});
