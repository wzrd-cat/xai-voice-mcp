# xAI Voice MCP server

[![CI](https://github.com/wzrd-cat/xai-voice-mcp/actions/workflows/ci.yml/badge.svg)](https://github.com/wzrd-cat/xai-voice-mcp/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

Lets an AI assistant use the xAI (Grok) voice API: text to speech, speech to text and custom voices. Works with Claude Code and any other [MCP](https://modelcontextprotocol.io) client that runs local servers.

This is an unofficial project, not affiliated with or endorsed by xAI. API calls are billed to your own xAI account.

## Install in the Claude app

1. Download **[xai-voice.mcpb](https://github.com/wzrd-cat/xai-voice-mcp/releases/latest/download/xai-voice.mcpb)**.
2. Double-click it, or drag it into **Settings → Extensions** in the Claude desktop app.
3. Click **Install** and paste your API key from [console.x.ai](https://console.x.ai).

The extension is not signed, so the app may warn you before installing. It is [built on GitHub](.github/workflows/release.yml) from this repository.

## Install in Claude Code or another MCP client

You need Node 20.18.1 or newer and an API key from [console.x.ai](https://console.x.ai).

```bash
git clone https://github.com/wzrd-cat/xai-voice-mcp.git
```

```bash
cd xai-voice-mcp
```

```bash
npm ci
```

```bash
npm run build
```

Add it to Claude Code. Run this in your own terminal from the project folder, with your key in place of `YOUR_KEY`:

```bash
claude mcp add xai-voice --scope user --env XAI_API_KEY=YOUR_KEY -- node "$PWD/dist/index.js"
```

Other MCP clients take the same thing as JSON, with the full path to the project:

```json
{
  "mcpServers": {
    "xai-voice": {
      "command": "node",
      "args": ["/path/to/xai-voice-mcp/dist/index.js"],
      "env": { "XAI_API_KEY": "YOUR_KEY" }
    }
  }
}
```

| Variable | Default | Purpose |
|---|---|---|
| `XAI_API_KEY` | none, required | Your xAI key |
| `XAI_OUTPUT_DIR` | `~/xai-voice` | Where audio goes when no path is given |
| `XAI_BASE_URL` | `https://api.grok.com/v1` | API address, as given in xAI's current docs |

## Try it

- "List the xAI voices."
- "Say 'So I walked in and [pause] there it was' with the voice ara."
- "Transcribe ~/Downloads/meeting.m4a and label the speakers."

## Tools

| Tool | What it does |
|---|---|
| `text_to_speech` | Speaks text and saves the audio. Every API option: voice, language, format, speed, pronunciation map, timestamps. Long text switches to WebSocket |
| `speech_to_text` | Transcribes a file or URL. Speaker labels, channels, key terms, number formatting, redaction |
| `speech_to_text_stream` | Sends a file through the real-time endpoint: interim results, endpointing, Smart Turn |
| `list_voices`, `get_voice` | Built-in voices |
| `list_custom_voices`, `get_custom_voice`, `create_custom_voice`, `update_custom_voice`, `delete_custom_voice`, `download_custom_voice_audio` | Cloned voices. Creating one through the API needs an xAI Enterprise plan |
| `get_voice_docs` | Built-in guide: speech tags, voices and formats, pronunciation, transcription, voice cloning |

## Speech tags

Pauses and delivery are controlled by tags in the text. The assistant sees this list automatically.

- **At a point:** `[pause]` `[long-pause]` `[hum-tune]` `[laugh]` `[chuckle]` `[giggle]` `[cry]` `[tsk]` `[tongue-click]` `[lip-smack]` `[breath]` `[inhale]` `[exhale]` `[sigh]`
- **Around text:** `<soft>` `<whisper>` `<loud>` `<build-intensity>` `<decrease-intensity>` `<higher-pitch>` `<lower-pitch>` `<slow>` `<fast>` `<sing-song>` `<singing>` `<emphasis>`, each closed like `<whisper>this</whisper>`

SSML such as `<break time="1s"/>` is not supported. The server warns about unknown or unclosed tags; with `strict_tags` it refuses them before anything is billed.

## Files and privacy

- Audio and text you pass to a tool are sent to xAI. Input files are limited by extension: audio and video, plus `.txt` and `.md` for text to speech.
- Existing files are kept unless `overwrite` is set. Even then, audio only goes to audio file names, and a transcript only replaces an earlier transcript.
- If a stream breaks off, what already arrived is saved as `name.partial-….ext` and the error says where.
- Your key is read from the environment, sent only to `XAI_BASE_URL`, and removed from error messages.
- Only clone a voice whose owner has agreed to it.

## Not included

Live speech-to-speech conversations, their client tokens, and phone numbers and calls. They need an open microphone or phone line, which a tool call cannot provide.

## Development

`npm test` builds the server and runs it against a mock of the xAI API, so it needs no key and costs nothing.

`npm run bundle` builds `xai-voice.mcpb` and runs the same tests against the packaged server. Pushing a tag such as `v1.0.0` that matches the version in `package.json` publishes it as a release.

## License

[MIT](LICENSE)
