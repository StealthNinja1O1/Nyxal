const MAX_FILE_BYTES = 2 * 1024 * 1024;
const DOWNLOAD_TIMEOUT_MS = 15_000;
const SNIFF_BYTES = 4096;

const TEXT_TYPES = new Set([
  "application/json",
  "application/ld+json",
  "application/x-ndjson",
  "application/xml",
  "application/yaml",
  "application/x-yaml",
  "application/toml",
  "application/javascript",
  "application/x-javascript",
  "application/ecmascript",
  "application/x-python",
  "application/x-sh",
  "application/x-shellscript",
  "application/sql",
  "application/markdown",
  "application/graphql",
  "application/x-httpd-php",
]);

const TEXT_EXTENSIONS = new Set([
  "txt", "md", "markdown", "rst", "log", "json", "jsonl", "ndjson", "json5", "jsonc", "yaml", "yml", "toml", "ini",
  "cfg", "conf", "config", "env", "xml", "svg", "csv", "tsv", "html", "htm", "xhtml", "css", "scss", "less", "js",
  "mjs", "cjs", "jsx", "ts", "mts", "cts", "tsx", "py", "rb", "php", "java", "kt", "kts", "go", "rs", "c", "h", "cpp",
  "hpp", "cc", "cs", "swift", "m", "sh", "bash", "zsh", "fish", "ps1", "bat", "cmd", "sql", "graphql", "gql", "lua",
  "r", "dart", "ex", "exs", "erl", "hs", "ml", "clj", "scala", "gradle", "properties", "gitignore", "dockerfile",
  "makefile", "nix", "tex", "bib", "srt", "vtt", "ass", "pem", "crt", "ics", "muttrc", "editorconfig", "lock",
]);

const LANGUAGE_HINTS: Record<string, string> = {
  json: "json", jsonl: "json", json5: "json", jsonc: "json", ndjson: "json",
  md: "markdown", markdown: "markdown", yml: "yaml", yaml: "yaml", toml: "toml", xml: "xml", html: "html", htm: "html",
  svg: "xml", css: "css", scss: "scss", less: "less", js: "javascript", mjs: "javascript", cjs: "javascript",
  jsx: "jsx", ts: "typescript", mts: "typescript", cts: "typescript", tsx: "tsx", py: "python", rb: "ruby",
  php: "php", java: "java", kt: "kotlin", kts: "kotlin", go: "go", rs: "rust", c: "c", h: "c", cpp: "cpp",
  hpp: "cpp", cc: "cpp", cs: "csharp", swift: "swift", sh: "bash", bash: "bash", zsh: "bash", fish: "bash",
  ps1: "powershell", sql: "sql", graphql: "graphql", gql: "graphql", lua: "lua", r: "r", dart: "dart",
  ex: "elixir", exs: "elixir", hs: "haskell", ml: "ocaml", clj: "clojure", scala: "scala", nix: "nix", tex: "latex",
  ini: "ini", cfg: "ini", conf: "ini", properties: "ini", csv: "csv", tsv: "csv", txt: "text", log: "text",
};

const BIDI_RE =
  /[\u061C\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\uFEFF]/g;

export interface AttachmentLike {
  url?: string | null;
  name?: string | null;
  contentType?: string | null;
  size?: number | null;
}

export interface FileAttachment {
  name: string;
  contentType: string;
  size: number;
  text: string;
  omittedChars: number;
}

export interface LoggerLike {
  debug: (...args: unknown[]) => void;
  warn: (...args: unknown[]) => void;
  error: (...args: unknown[]) => void;
}

function extensionOf(name: string): string {
  const base = name.split(/[\\/]/).pop() ?? name;
  const dot = base.lastIndexOf(".");
  if (dot <= 0 || dot === base.length - 1) return "";
  return base.slice(dot + 1).toLowerCase();
}

export function isImageAttachment(a: AttachmentLike): boolean {
  const type = (a.contentType || "").split(";")[0]!.trim().toLowerCase();
  return type.startsWith("image/") && type !== "image/svg+xml";
}

export function isTextAttachment(a: AttachmentLike): boolean {
  const type = (a.contentType || "").split(";")[0]!.trim().toLowerCase();
  if (isImageAttachment(a)) return false;
  if (type === "image/svg+xml") return true;
  if (type.startsWith("text/")) return true;
  if (TEXT_TYPES.has(type)) return true;
  if (type !== "" && type !== "application/octet-stream") return false;
  // unknown type: trust a text extension
  return TEXT_EXTENSIONS.has(extensionOf(a.name || ""));
}

export function isVoiceMessageAttachment(a: AttachmentLike): boolean {
  return (a.contentType || "").toLowerCase() === "audio/ogg" && /voice-message/i.test(a.name || "");
}

export function attachmentLabel(a: AttachmentLike): string {
  const name = sanitizeLabel(a.name || "unnamed file");
  if (isVoiceMessageAttachment(a)) return `${name} (voice message, not transcribed)`;
  if (isImageAttachment(a)) return `${name} (image)`;
  if (isTextAttachment(a)) return `${name} (file)`;
  return `${name} (unsupported file)`;
}

export function sanitizeLabel(name: string): string {
  return name.replace(/[\[\]\r\n]/g, "_").slice(0, 80);
}

function isAllowedDownloadUrl(raw: string): boolean {
  try {
    const url = new URL(raw);
    if (url.protocol !== "https:") return false;
    const host = url.hostname.toLowerCase();
    return host === "discordapp.com" || host.endsWith(".discordapp.com") || host === "discordapp.net" || host.endsWith(".discordapp.net");
  } catch {
    return false;
  }
}

function looksBinary(text: string): boolean {
  let controls = 0;
  const sample = text.slice(0, SNIFF_BYTES);
  for (const ch of sample) {
    const code = ch.charCodeAt(0);
    if (code === 0) return true;
    if (code < 32 && code !== 9 && code !== 10 && code !== 13 && code !== 12 && code !== 11) controls++;
  }
  return controls / Math.max(1, sample.length) > 0.1;
}

function decodeText(bytes: Uint8Array): string | null {
  let body = bytes;
  const utf16 =
    (bytes[0] === 0xff && bytes[1] === 0xfe) || (bytes[0] === 0xfe && bytes[1] === 0xff);
  if (utf16) {
    try {
      // the byte order mark decides the endianness; both labels are whatwg-standard
      const label = bytes[0] === 0xff ? "utf-16le" : "utf-16be";
      return new TextDecoder(label as "utf-16", { fatal: true })
        .decode(bytes.subarray(2))
        .replace(BIDI_RE, "");
    } catch {
      return null;
    }
  }
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) body = bytes.subarray(3);
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(body).replace(BIDI_RE, "");
  } catch {
    return null;
  }
}

async function downloadCapped(url: string, maxBytes: number): Promise<Uint8Array | null> {
  const res = await fetch(url, { signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS), redirect: "error" });
  if (!res.ok || !res.body) return null;
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let received = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) {
      received += value.byteLength;
      if (received > maxBytes) {
        await reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(value);
    }
  }
  const out = new Uint8Array(received);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

export interface ReadFileResult {
  ok: true;
  text: string;
  truncated: boolean;
}
export type ReadFileOutcome = ReadFileResult | { ok: false; reason: string };

export async function fetchFileText(url: string, maxBytes = MAX_FILE_BYTES): Promise<ReadFileOutcome> {
  if (!isAllowedDownloadUrl(url)) return { ok: false, reason: "not a Discord CDN URL" };
  try {
    const bytes = await downloadCapped(url, maxBytes);
    if (!bytes) return { ok: false, reason: "download failed or file exceeds size limit" };
    // decode first: utf-16 text is full of NUL bytes and would fail a byte sniff
    const decoded = decodeText(bytes);
    if (decoded === null) return { ok: false, reason: "not valid text" };
    if (looksBinary(decoded)) return { ok: false, reason: "binary content" };
    if (!decoded.trim()) return { ok: false, reason: "empty file" };
    return { ok: true, text: decoded, truncated: false };
  } catch (err) {
    return { ok: false, reason: `download error: ${err instanceof Error ? err.message : String(err)}` };
  }
}

export const MAX_FILE_CHARS = 60_000;

export function truncateText(text: string, maxChars: number): { text: string; omittedChars: number } {
  if (text.length <= maxChars) return { text, omittedChars: 0 };
  const newline = text.lastIndexOf("\n", maxChars);
  let at = newline >= 0 && maxChars - newline <= 200 ? newline : maxChars;
  const code = text.charCodeAt(at - 1);
  if (code >= 0xd800 && code <= 0xdbff) at--;
  return { text: text.slice(0, at), omittedChars: text.length - at };
}

/** shrink one file body until its whole formatted block fits the budget.
 *  returns null when even an empty block does not fit. */
function fitFileToTokens(
  f: FileAttachment,
  format: (file: FileAttachment) => string,
  countTokens: (text: string) => number,
  maxTokens: number,
): FileAttachment | null {
  const cut = (chars: number): FileAttachment => {
    const t = truncateText(f.text, chars);
    return { ...f, text: t.text, omittedChars: f.omittedChars + t.omittedChars };
  };
  const measure = (chars: number) => countTokens(format(cut(chars)));
  if (measure(f.text.length) <= maxTokens) return f;
  if (measure(0) > maxTokens) return null;
  let lo = 0;
  let hi = f.text.length - 1;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (measure(mid) <= maxTokens) lo = mid;
    else hi = mid - 1;
  }
  return cut(lo);
}

/** token budget for the file blocks of one request, shared across files in order.
 *  `format` is what the prompt will actually send, so the budget is exact. */
export function capFilesToTokens(
  files: FileAttachment[],
  format: (file: FileAttachment) => string,
  countTokens: (text: string) => number,
  maxTokens: number,
): FileAttachment[] {
  let remaining = maxTokens;
  const out: FileAttachment[] = [];
  for (const f of files) {
    const fitted = fitFileToTokens(f, format, countTokens, remaining);
    if (!fitted) break;
    remaining -= countTokens(format(fitted));
    out.push(fitted);
  }
  return out;
}

/** file body -> attachment record, or null when it is unreadable. the char backstop
 *  runs before anything tokenizes the text. */
export function toFileAttachment(
  meta: AttachmentLike,
  text: string,
): FileAttachment | null {
  const t = truncateText(text, MAX_FILE_CHARS);
  if (!t.text.trim()) return null;
  return {
    name: sanitizeLabel(meta.name || "unnamed file"),
    contentType: (meta.contentType || "").split(";")[0]!.trim().toLowerCase() || "unknown type",
    size: meta.size ?? 0,
    text: t.text,
    omittedChars: t.omittedChars,
  };
}

/** emit one fenced block per file. the fence grows past any backtick run in the content. */
export function formatFileBlock(f: FileAttachment): string {
  const lang = LANGUAGE_HINTS[extensionOf(f.name)] || "";
  const marker =
    f.omittedChars > 0
      ? `\n[... ${f.omittedChars.toLocaleString("en-US")} characters truncated to fit the context budget ...]`
      : "";
  const runs = f.text.match(/`{3,}/g) ?? [];
  const fence = "`".repeat(Math.max(3, ...runs.map((r) => r.length + 1)));
  const kb = (f.size / 1024).toFixed(1);
  return `[Attached file: ${f.name} (${f.contentType}, ${kb} KB)]\n${fence}${lang}\n${f.text}${marker}\n${fence}`;
}

export function formatFiles(files: FileAttachment[]): string {
  return files.map(formatFileBlock).join("\n\n");
}

export function attachmentsList(att: Iterable<AttachmentLike>): string {
  const items = Array.from(att, attachmentLabel);
  return items.length > 0 ? `[Attachments: ${items.join(", ")}]` : "";
}
