import { randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { access, mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";

export function outputDir(): string {
  const configured = process.env.XAI_OUTPUT_DIR;
  // An app may pass its placeholder through unfilled when the optional folder setting is empty.
  return resolvePath(!configured || configured.startsWith("${") ? "~/xai-voice" : configured, homedir());
}

/** Expand ~ and resolve relative paths against `base`. */
export function resolvePath(input: string, base = outputDir()): string {
  const expanded = input === "~" || input.startsWith("~/") ? path.join(homedir(), input.slice(1)) : input;
  return path.resolve(base, expanded);
}

const uniqueSuffix = () => randomBytes(4).toString("hex");

export function timestampName(prefix: string, extension: string): string {
  const stamp = new Date().toISOString().replace(/[-:]/g, "").replace("T", "-").replace(".", "-").replace("Z", "");
  // Parallel calls can start in the same millisecond, so the time alone is not unique.
  return `${prefix}-${stamp}-${uniqueSuffix()}.${extension}`;
}

/** Put a label before the extension: speech.mp3 becomes speech.partial-1a2b3c4d.mp3. */
export function siblingName(file: string, label: string): string {
  const { dir, name, ext } = path.parse(file);
  return path.join(dir, `${name}.${label}-${uniqueSuffix()}${ext}`);
}

/**
 * Check a destination before paying for the result that goes there. Only the given extensions
 * are accepted, so a wrong path cannot replace a script or a dotfile.
 */
export async function prepareOutput(file: string, overwrite: boolean, extensions: readonly string[]): Promise<void> {
  if (!extensions.includes(path.extname(file).slice(1).toLowerCase())) {
    throw new Error(`The output file must end in ${extensions.map((extension) => `.${extension}`).join(" or ")}: ${file}`);
  }
  const existing = await stat(file).catch(() => undefined);
  if (existing?.isDirectory()) throw new Error(`${file} is a folder. Give a file name.`);
  if (existing && !overwrite) throw new Error(`${file} already exists. Pass overwrite: true or choose another path.`);
  await mkdir(path.dirname(file), { recursive: true });
  await access(path.dirname(file), constants.W_OK);
}

/** As prepareOutput, for transcripts. Replaces only earlier transcripts, never other JSON such as settings. */
export async function prepareTranscript(file: string, overwrite: boolean): Promise<void> {
  await prepareOutput(file, overwrite, ["json"]);
  const existing = await readFile(file, "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  if (!existing) return;
  let value: { text?: unknown; duration?: unknown } | null = null;
  try {
    value = JSON.parse(existing);
  } catch {
    // Not JSON, so not a transcript.
  }
  if (typeof value?.text !== "string" || typeof value.duration !== "number") {
    throw new Error(`${file} is not a transcript, so it will not be replaced. Choose another path.`);
  }
}

/**
 * Save a result that may have been paid for and return where it went. If another call took the
 * name in the meantime, a new name is used instead of losing the result.
 */
export async function save(file: string, data: Buffer | string, overwrite: boolean): Promise<string> {
  try {
    await writeFile(file, data, { flag: overwrite ? "w" : "wx" });
    return file;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    const renamed = siblingName(file, "copy");
    await writeFile(renamed, data, { flag: "wx" });
    return renamed;
  }
}

export const AUDIO_EXTENSIONS = [
  "wav", "mp3", "ogg", "opus", "flac", "aac", "mp4", "m4a", "mkv", "webm", "avi", "mov",
];

/** Resolve an input file, refusing anything that is not audio so other files are never uploaded. */
export async function audioInput(input: string, raw: boolean, maxBytes = 500 * 1024 * 1024): Promise<string> {
  const file = resolvePath(input);
  const info = await stat(file).catch(() => undefined);
  if (!info?.isFile()) throw new Error(`No such file: ${file}. Use an absolute path.`);
  if (info.size === 0) throw new Error(`${file} is empty.`);
  if (info.size > maxBytes) throw new Error(`${file} is over the ${Math.round(maxBytes / 1024 / 1024)} MB limit.`);
  const extension = path.extname(file).slice(1).toLowerCase();
  const allowed = raw ? ["pcm", "raw", "ulaw", "mulaw", "alaw", "ul", "al", "sln", "bin"] : AUDIO_EXTENSIONS;
  if (!allowed.includes(extension)) {
    throw new Error(`Unsupported file type ".${extension}" for ${raw ? "raw" : "container"} audio. Expected: ${allowed.join(", ")}.`);
  }
  return file;
}
