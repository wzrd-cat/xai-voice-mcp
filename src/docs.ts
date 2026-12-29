import { INLINE_TAGS, WRAPPING_TAGS } from "./speech-tags.js";

export const TTS_LANGUAGES =
  "auto, en, ar-EG, ar-SA, ar-AE, bn, zh, fr, de, hi, id, it, ja, ko, pt-BR, pt-PT, ru, es-MX, es-ES, tr, vi";

export const DOCS = {
  "speech-tags": {
    title: "Speech tags: pauses, laughter, whispering, emphasis",
    text: `# Speech tags for text_to_speech

Write these directly in \`text\`. This is xAI's own markup, not SSML: \`<break>\`, \`<prosody>\` and \`<speak>\` are not supported.

## Inline tags: something happens at this point
| Kind | Tags |
|---|---|
| Pauses | \`[pause]\` \`[long-pause]\` |
| Laughing, crying | \`[laugh]\` \`[chuckle]\` \`[giggle]\` \`[cry]\` |
| Mouth sounds | \`[tsk]\` \`[tongue-click]\` \`[lip-smack]\` \`[hum-tune]\` |
| Breathing | \`[breath]\` \`[inhale]\` \`[exhale]\` \`[sigh]\` |

## Wrapping tags: change how a passage is spoken
Always close them: \`<whisper>It is a secret.</whisper>\`
| Kind | Tags |
|---|---|
| Volume, intensity | \`<soft>\` \`<whisper>\` \`<loud>\` \`<build-intensity>\` \`<decrease-intensity>\` |
| Pitch, speed | \`<higher-pitch>\` \`<lower-pitch>\` \`<slow>\` \`<fast>\` |
| Style | \`<sing-song>\` \`<singing>\` \`<emphasis>\` |

## Pauses
- No tag takes a duration. Use \`[pause]\` for a beat and \`[long-pause]\` for a dramatic stop.
- Commas, periods and question marks also set the pace, and a blank line between paragraphs gives a natural pause.
- For an exact silence, generate the parts separately and join them with an audio editor such as ffmpeg.

## Tips
- Put an inline tag where a person would really do it, next to punctuation: \`Really? [laugh] That's incredible!\`
- Wrap whole phrases, not single words.
- Styles nest: \`<slow><soft>Goodnight, sleep well.</soft></slow>\`
- Punctuation carries emotion: "That's amazing!" and "That's amazing." sound different.
- Use tags sparingly. For the pace of the whole clip use the \`speed\` parameter (0.7 to 1.5).

## Example
\`\`\`
So I walked in and [pause] there it was. [laugh] I honestly could not believe it!
<whisper>It was a secret the whole time.</whisper> Pretty cool, right?
\`\`\`
`,
  },
  "text-to-speech": {
    title: "Text to speech: voices, languages, formats, limits",
    text: `# text_to_speech

- **Voices**: \`list_voices\` returns the live list. The default is \`eve\`; others include ara, leo, rex, sal, luna, orion, atlas. Every voice speaks every language. IDs are case-insensitive. Custom voice IDs work the same way.
- **Languages**: ${TTS_LANGUAGES}. Others may work less accurately. Name the language when you know it; \`auto\` detects it.
- **Formats**: mp3 (default), wav (editing), pcm (raw 16-bit), mulaw and alaw (telephony, use 8000 Hz).
- **Sample rates**: 8000, 16000, 22050, 24000 (default), 44100, 48000. **MP3 bit rates**: 32000, 64000, 96000, 128000 (default), 192000.
- **Best quality**: mp3 at 44100 Hz and 192000 bps, or wav at 44100 or 48000 Hz.
- **Length**: 60,000 characters per REST request. Longer text goes over WebSocket automatically. An utterance may not exceed 240,000 characters after \`replace\`.
- **text_normalization**: reads numbers, symbols and abbreviations as words ("$5" as "five dollars"). Off by default.
- **optimize_streaming_latency**: 1 or 2 trade quality for a faster first chunk. Because this server saves whole files, leave it at 0.
- **with_timestamps**: per-character timings for captions or lip sync, saved next to the audio as JSON.

Text is billed per character, including what you send again. Test the voice and tags on a short sample before a long text.
`,
  },
  pronunciation: {
    title: "Pronunciation: the replace map and IPA",
    text: `# Fixing pronunciation

Pass \`replace\`, a map from the written phrase to how it should be said:

\`\`\`json
{ "Acme Mobile": "Acme Mobull", "nginx": "/ˈɛndʒɪn ˈɛks/" }
\`\`\`

- A value is a respelling or IPA. Slashes around IPA are only a convention and are never spoken. IPA also works directly in \`text\`.
- Matching ignores case and needs whole words: "Acme Mobile" does not match "Acme Mobiles". The longest match wins.
- Keys: letters, digits, apostrophes and spaces only, up to 100 characters. Values: up to 128 characters. At most 200 entries. Two keys that differ only in case or spacing are rejected.
- With timestamps on, the timed characters are the replaced ones.
- A wrong IPA symbol gives a wrong sound, not an error. Try the word without an entry first, and listen to each new entry.
`,
  },
  "speech-to-text": {
    title: "Speech to text: options, languages, redaction",
    text: `# speech_to_text and speech_to_text_stream

Use \`speech_to_text\` for files and URLs. Use \`speech_to_text_stream\` only for streaming behaviour: interim results, endpointing, Smart Turn, forced finalizing.

## Input
- Containers, auto-detected: wav, mp3, ogg, opus, flac, aac, mp4, m4a, mkv, webm, avi, mov. Up to 500 MB.
- Raw audio: set \`audio_format\` (pcm, mulaw, alaw) and \`sample_rate\`, plus \`channels\` when multichannel.
- Streaming takes a WAV (16-bit PCM, µ-law, A-law), an Ogg-Opus file, or raw audio with \`encoding\` and \`sample_rate\`. Convert others: \`ffmpeg -i in.mp3 -ar 16000 -ac 1 -c:a pcm_s16le out.wav\`

## Options
- **language**: optional, a hint. Codes: ar bs bg yue ca zh hr cs da nl en fil fi fr de el hi hu id it ja ko mk ms nb fa pl pt ro ru sk es sv th tr uk ur vi; regional es-ES, pt-PT, ar-AE, ar-SA.
- **format**: writes "one hundred dollars" as "$100". Needs \`language\`. Works in ar, zh, en, fr, de, ja, pt, ru, es, sv, vi.
- **diarize**: labels speakers. **multichannel**: transcribes each channel separately, better when each speaker has a channel.
- **keyterm**: up to 100 names or terms of up to 50 characters to listen for.
- **filler_words**: keep "uh" and "um". **vad_threshold**: 0 to 1, raise it to skip background noise.

## Redaction
\`redact\` replaces sensitive values with tags such as \`[NAME_1]\`. It costs $0.05 per hour of audio extra and is tuned for English, Spanish, French, German and Portuguese.
- **pii**: name, name_given, name_family, name_medical_professional, username, password, phone_number, email_address, ip_address, url, filename, location, location_address, location_city, location_state, location_zip, location_country, location_coordinate, ssn, passport_number, vehicle_id, healthcare_number, account_number, numerical_pii, dob, age, date, date_interval, time, duration, money, organization, organization_medical_facility, occupation, event, language, origin, religion, political_affiliation, marital_status, gender_sexuality, physical_attribute, zodiac_sign
- **pci**: credit_card, credit_card_expiration, cvv
- **phi**: condition, drug, dose, injury, blood_type, medical_process, statistics
- In no group: bank_account, routing_number, drivers_license, pin

\`pii\` leaves card, bank account and routing numbers in place. Add \`pci\`, \`bank_account\` and \`routing_number\` for those.

## Smart Turn (streaming)
\`smart_turn\` sets how sure the model must be that the speaker is done: 0.5 balanced, 0.7 for dictation and numbers, 0.9 very cautious. Set \`smart_turn_timeout\` (1 to 5000 ms) so silence cannot hold a turn open forever. \`endpointing\` is ignored when it is on.
`,
  },
  "custom-voices": {
    title: "Custom voices: cloning and recording advice",
    text: `# Custom voices

Clone a voice from a clip of up to 120 seconds, then use its 8-character ID as \`voice_id\`.

- Creating through the API needs an Enterprise plan (otherwise 403). Anyone eligible can create up to 30 for free at https://console.x.ai, then use, list, edit and delete them here.
- Available only in the United States, except Illinois.
- Only clone a voice whose owner agreed to it.

## Recording
- 90 to 120 seconds of one person, in a quiet, soft-furnished room, with no music.
- Best file: WAV, 24 kHz, 16-bit, mono.
- The clone copies delivery as well as sound, so record the kind of speech you want to generate.

Updating changes labels only. To change the sound, delete the voice and create it again.
`,
  },
} as const;

export type DocTopic = keyof typeof DOCS;
export const DOC_TOPICS = Object.keys(DOCS) as [DocTopic, ...DocTopic[]];

export const TAG_SUMMARY =
  `Inline tags: ${INLINE_TAGS.map((tag) => `[${tag}]`).join(" ")}. ` +
  `Wrapping tags, always closed: ${WRAPPING_TAGS.map((tag) => `<${tag}>`).join(" ")}, e.g. <whisper>a secret</whisper>.`;

export const INSTRUCTIONS = `Speech tools for the xAI (Grok) voice API: text to speech, speech to text and custom voices. Calls are billed to the user's xAI account.

To control pauses and delivery, put speech tags in the text. ${TAG_SUMMARY} SSML is not supported. Read get_voice_docs topic "speech-tags" before writing expressive speech; other topics cover pronunciation, transcription, redaction and voice cloning.

Audio is saved to a file and its path returned.`;
