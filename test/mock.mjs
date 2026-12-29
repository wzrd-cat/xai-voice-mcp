import { createServer } from "node:http";
import { WebSocketServer } from "ws";

/** A stand-in for the xAI voice API that follows the documented protocol and records requests. */
export async function startMock() {
  const requests = [];
  const sockets = [];
  let failures = []; // statuses to answer with before succeeding

  const http = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks);
    const url = new URL(req.url, "http://mock");
    const type = req.headers["content-type"] ?? "";
    const entry = { method: req.method, path: url.pathname, query: url.searchParams, auth: req.headers.authorization };
    if (type.includes("json")) entry.json = JSON.parse(body);
    if (type.includes("multipart")) {
      entry.fields = [...(await new Response(body, { headers: { "content-type": type } }).formData()).entries()];
    }
    requests.push(entry);
    const send = (status, value) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(value));
    };
    if (failures.length) return send(failures.shift(), { error: "mock failure" });
    if (req.headers.authorization !== "Bearer test-key") return send(401, { error: `bad key ${req.headers.authorization}` });

    const route = `${req.method} ${url.pathname}`;
    if (route === "POST /v1/tts") {
      if (!entry.json.with_timestamps) {
        res.writeHead(200, { "content-type": "audio/mpeg" });
        return res.end("MP3DATA");
      }
      const chars = [...entry.json.text];
      return send(200, {
        audio: Buffer.from("TIMED").toString("base64"),
        content_type: "audio/mpeg",
        duration: chars.length,
        audio_timestamps: { graph_chars: chars, graph_times: chars.map((_, i) => (i % 2 ? [i, i + 1] : { start: i, end: i + 1 })) },
      });
    }
    if (route === "POST /v1/stt") {
      const word = (text, start, speaker) => ({ text, start, end: start + 1, speaker });
      return send(200, { text: "Hi there. Hello.", language: "en", duration: 3, words: [word("Hi", 0, 0), word("there.", 1, 0), word("Hello.", 2, 1)] });
    }
    if (route === "GET /v1/tts/voices") return send(200, { voices: [{ voice_id: "eve", name: "Eve", language: "en" }] });
    if (route === "GET /v1/custom-voices") return send(200, { voices: [], pagination_token: null });
    if (route === "POST /v1/custom-voices") return send(201, { voice_id: "nlbqfwie" });
    if (route === "PATCH /v1/custom-voices/nlbqfwie") return send(200, { voice_id: "nlbqfwie", ...entry.json });
    if (route === "DELETE /v1/custom-voices/nlbqfwie") return send(200, { deleted: true });
    if (route === "GET /v1/custom-voices/nlbqfwie/audio") {
      res.writeHead(200, { "content-type": "audio/wav" });
      return res.end("REFERENCE");
    }
    return send(404, { error: "not found" });
  });

  const wss = new WebSocketServer({ noServer: true });
  http.on("upgrade", (req, socket, head) => {
    const url = new URL(req.url, "http://mock");
    if (url.searchParams.get("voice") === "missing") {
      const body = '{"error":"unknown voice"}';
      return socket.end(`HTTP/1.1 404 Not Found\r\nContent-Length: ${body.length}\r\nConnection: close\r\n\r\n${body}`);
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      const session = { path: url.pathname, query: url.searchParams, auth: req.headers.authorization, messages: [], frames: [] };
      sockets.push(session);
      const send = (value) => ws.send(JSON.stringify(value));
      if (url.pathname === "/v1/stt") send({ type: "transcript.created", id: "1" });
      ws.on("message", (data, binary) => {
        if (binary) return session.frames.push(data);
        const message = JSON.parse(data);
        session.messages.push(message);
        if (message.type === "text.done") {
          if (url.searchParams.get("voice") === "drops") {
            send({ type: "audio.delta", delta: Buffer.from([1, 0]).toString("base64") });
            return ws.close(1011, "mid-stream");
          }
          send({ type: "audio.delta", delta: Buffer.from([1, 0, 2, 0]).toString("base64"), audio_duration: 0.5, audio_timestamps: { graph_chars: ["H", "i"], graph_times: [[0, 0.2], [0.2, 0.5]] } });
          send({ type: "audio.delta", delta: Buffer.from([3, 0]).toString("base64"), audio_duration: 0.25, audio_timestamps: { graph_chars: ["!"], graph_times: [[0.5, 0.75]] } });
          send({ type: "audio.done", trace_id: "trace" });
        }
        if (message.type === "audio.done") {
          const partial = (text, is_final, speech_final, start, extra) =>
            send({ type: "transcript.partial", text, words: [{ text, start, end: start + 1 }], is_final, speech_final, start, duration: 1, ...extra });
          if (url.searchParams.get("model") === "drops") {
            partial("first", true, true, 0);
            partial("second", true, false, 1);
            return ws.close(1011, "mid-stream");
          }
          if (url.searchParams.get("model") === "chatty") for (let i = 0; i < 249; i++) partial("um", false, false, 0);
          if (url.searchParams.get("multichannel") === "true") {
            partial("agent", true, true, 0, { channel_index: 0 });
            partial("customer", true, true, 0, { channel_index: 1 });
            send({ type: "transcript.done", text: "", words: [], duration: 2, channel_index: 0 });
            send({ type: "transcript.done", text: "", words: [], duration: 2, channel_index: 1 });
          } else {
            partial("one", false, false, 0);
            partial("one", true, false, 0);
            partial("one two", true, true, 0); // repeats the locked chunk
            partial("three", true, false, 2); // never reaches utterance final
            send({ type: "transcript.done", text: "", words: [], duration: 3 });
          }
        }
      });
    });
  });

  await new Promise((resolve) => http.listen(0, "127.0.0.1", resolve));
  return {
    url: `http://127.0.0.1:${http.address().port}/v1`,
    requests,
    sockets,
    failNext: (...statuses) => { failures = statuses; },
    close: () => { http.close(); http.closeAllConnections(); },
  };
}
