import type { Message, User } from "discord.js";
import { MessageReferenceType } from "discord.js";
import type { ImageAttachment, ReactionInfo } from "./types";
import { compressImage, encodeUncompressed } from "./utils/imageProcessor";
import {
  attachmentsList,
  fetchFileText,
  isImageAttachment,
  isTextAttachment,
  sanitizeLabel,
  toFileAttachment,
  type FileAttachment,
} from "./utils/fileText";
import type { Logger } from "./utils/logger";
import type { CommandMetadataStore } from "./stores/commandMetadataStore";

export interface HistoryMessage {
  id: string;
  role: "user" | "assistant";
  content: string;
  createdAt: Date;
  member?: User | null;
  reactions?: ReactionInfo[];
  system?: boolean;
}

export interface ReferencedMessageInfo {
  text: string;
  images: ImageAttachment[];
  files: FileAttachment[];
}

export interface FormattedMessage {
  id: string;
  role: "user" | "assistant";
  content: string;
  createdAt: Date;
  reactions?: ReactionInfo[];
  system?: boolean;
}

const MAX_SYSTEM_MESSAGES = 5;

// rich = webhook/bot embeds, not link previews. fields and footers skipped
function embedText(msg: Message): string {
  return msg.embeds
    .filter((e) => e.data.type === "rich")
    .map((e) => [e.title, e.description].filter(Boolean).join("\n"))
    .filter(Boolean)
    .join("\n\n");
}

function authorDisplayName(msg: Message): string {
  return msg.member?.displayName || msg.author.displayName || msg.author.username;
}

function forwardText(msg: Message): string {
  return [...msg.messageSnapshots.values()]
    .map((raw) => {
      const snap = raw as unknown as Message;
      const body = [snap.content, embedText(snap), attachmentsList(snap.attachments.values())].filter(Boolean).join("\n");
      const origin = snap.author.bot ? ", a bot" : "";
      return `[Forwarded message from @${authorDisplayName(snap)} (${snap.author.username}${origin}): ${body}]`;
    })
    .join("\n");
}

function pollText(msg: Message): string {
  const poll = msg.poll;
  if (!poll) return "";
  const answers = [...poll.answers.values()].map((a, i) => {
    const label = a.text ?? a.emoji?.toString() ?? `option ${i + 1}`;
    const votes = a.voteCount ?? 0;
    return `${label} (${votes} vote${votes === 1 ? "" : "s"})`;
  });
  const state = poll.resultsFinalized ? " - final results" : "";
  return `[Poll: ${poll.question.text ?? ""} - ${answers.join(", ")}${state}]`;
}

export function describeMessageSignals(msg: Message, opts: { attachments?: boolean } = {}): string {
  const parts = [embedText(msg), forwardText(msg), pollText(msg)];
  if (opts.attachments !== false) parts.push(attachmentsList(msg.attachments.values()));
  if (msg.stickers.size > 0) {
    const names = [...msg.stickers.values()].map((s) => `"${s.name}"`).join(", ");
    parts.push(`Sent sticker: ${names}`);
  }
  return parts.filter(Boolean).join("\n");
}

export function formatSpeaker(user: User, member?: { displayName?: string | null } | null): string {
  const username = user.username || "unknown";
  const displayName = member?.displayName || user.displayName || username;
  return `${displayName} (${username} - ${user.id})`;
}

export const SYSTEM_MESSAGE_PREFIX = "[SYSTEM MESSAGE: ";

export function resolveMentions(
  content: string,
  message: Message,
  memberNames?: Map<string, string>,
): string {
  const guild = message.guild;
  const cacheMember = (id: string) => {
    const m = guild?.members.cache.get(id);
    return m ? m.displayName || m.user.displayName || m.user.username : undefined;
  };
  return content
    .replace(/<@!?(\d+)>/g, (raw, id: string) => {
      const name = memberNames?.get(id) ?? cacheMember(id);
      return name ? `@${name}` : raw;
    })
    .replace(/<@&(\d+)>/g, (raw, id: string) => {
      const name = guild?.roles.cache.get(id)?.name;
      return name ? `@${name}` : raw;
    })
    .replace(/<#(\d+)>/g, (raw, id: string) => {
      const channel = message.client.channels.cache.get(id) as { name?: unknown } | undefined;
      return typeof channel?.name === "string" && channel.name ? `#${channel.name}` : raw;
    });
}

// clamp to discord's 100 message fetch limit. fuck that api.
export async function fetchMessageHistory(
  log: Logger,
  metadataStore: CommandMetadataStore,
  message: Message,
  limit: number,
  botId: string | null,
): Promise<HistoryMessage[]> {
  const clampedLimit = Math.min(Math.max(limit || 50, 1), 100);
  try {
    const fetched = await message.channel.messages.fetch({ limit: clampedLimit });

    // drop the trigger message itself, the caller appends it separately so we force a reply to it
    const filtered = Array.from(fetched.values()).filter((msg) => msg.id !== message.id);
    const sorted = filtered.sort((a, b) => a.createdTimestamp - b.createdTimestamp);

    const mentionPattern = /<@!?(\d+)>/g;
    const allMentionIds = new Set<string>();
    for (const msg of sorted) {
      for (const match of msg.content.matchAll(mentionPattern)) allMentionIds.add(match[1]!);
    }

    const memberNameMap = new Map<string, string>();
    if (message.guild && allMentionIds.size > 0) {
      await Promise.all(
        [...allMentionIds].map(async (userId) => {
          const cached = message.guild!.members.cache.get(userId);
          if (cached) {
            memberNameMap.set(userId, cached.displayName || cached.user.displayName || cached.user.username);
            return;
          }
          try {
            const member = await message.guild!.members.fetch(userId);
            memberNameMap.set(userId, member.displayName || member.user.displayName || member.user.username);
          } catch {
            log.debug(`Could not resolve mention for user ${userId}`);
          }
        }),
      );
    }

    const systemKept = new Set<string>();
    for (let i = sorted.length - 1, kept = 0; i >= 0 && kept < MAX_SYSTEM_MESSAGES; i--) {
      const msg = sorted[i]!;
      if (msg.system) {
        systemKept.add(msg.id);
        kept++;
      }
    }

    const processed = await Promise.all(
      sorted.map(async (msg) => {
        if (msg.system) {
          if (!systemKept.has(msg.id)) return null;
          const line = msg.content.trim();
          return line
            ? ({
                id: msg.id,
                role: "user",
                content: line,
                createdAt: msg.createdAt,
                member: null,
                system: true,
              } as HistoryMessage)
            : null;
        }

        const signals = describeMessageSignals(msg);
        const text = [msg.content, signals].filter(Boolean).join("\n");
        if (msg.author.bot && text.trim() === "") return null;

        const isBotMessage = msg.author.bot && botId != null && msg.author.id === botId;
        const reactions: ReactionInfo[] = Array.from(msg.reactions.cache.values()).map((reaction) => ({
          emoji: reaction.emoji?.toString() ?? "",
          userIds: [],
          userNames: [],
        }));

        return {
          id: msg.id,
          role: (isBotMessage ? "assistant" : "user") as "user" | "assistant",
          content: resolveMentions(text, message, memberNameMap),
          createdAt: msg.createdAt,
          member: msg.author,
          reactions: reactions.length > 0 ? reactions : undefined,
        } as HistoryMessage;
      }),
    );

    const result = processed.filter((m): m is HistoryMessage => m !== null);

    const activeIds = new Set(result.map((m) => m.id));
    await metadataStore.cleanupByChannel(message.channelId, activeIds);

    return result;
  } catch (error) {
    log.error("Error fetching message history:", error);
    return [];
  }
}

export function formatMessagesForAI(messages: HistoryMessage[]): FormattedMessage[] {
  return messages.map((msg) => {
    if (msg.system)
      return {
        id: msg.id,
        role: "user",
        content: `${SYSTEM_MESSAGE_PREFIX}${msg.content}]`,
        createdAt: msg.createdAt,
        system: true,
      };
    let content = msg.content;
    if (msg.role === "user") content = `${msg.member ? formatSpeaker(msg.member) : "unknown"}: ${content}`;
    return {
      id: msg.id,
      role: msg.role,
      content,
      createdAt: msg.createdAt,
      reactions: msg.reactions,
    };
  });
}

async function downloadAndEncodeImage(log: Logger, url: string, contentType: string): Promise<string | null> {
  try {
    const res = await fetch(url);
    if (!res.ok) {
      log.warn(`Failed to download image from ${url}: ${res.statusText}`);
      return null;
    }
    const originalBuffer = Buffer.from(await res.arrayBuffer());
    const compressed = await compressImage(log, originalBuffer);
    if (compressed) {
      log.debug(
        `Image compressed: ${(compressed.originalSize / 1024).toFixed(0)}KB -> ${(compressed.compressedSize / 1024).toFixed(0)}KB`,
      );
      return compressed.base64DataUrl;
    }
    log.debug(`No image backend available for ${url}, using original (${(originalBuffer.length / 1024).toFixed(0)}KB)`);
    return encodeUncompressed(originalBuffer, contentType);
  } catch (error) {
    log.error(`Error encoding image from ${url}:`, error);
    return null;
  }
}

export async function extractImagesFromMessage(log: Logger, message: Message): Promise<ImageAttachment[]> {
  const results = await Promise.all(
    Array.from(message.attachments.values())
      .filter(isImageAttachment)
      .map(async (attachment) => {
        const { url, contentType } = attachment;
        if (!url || !contentType) return null;
        const base64 = await downloadAndEncodeImage(log, url, contentType);
        return base64 ? { url, contentType: "image/jpeg", base64 } : null;
      }),
  );
  return results.filter((img): img is ImageAttachment => img !== null);
}

export async function extractFilesFromMessage(log: Logger, message: Message): Promise<FileAttachment[]> {
  const candidates = Array.from(message.attachments.values()).filter(isTextAttachment);
  const results = await Promise.all(
    candidates.map(async (attachment): Promise<FileAttachment | null> => {
      const name = sanitizeLabel(attachment.name || "unnamed file");
      const type = (attachment.contentType || "").split(";")[0]!.trim().toLowerCase();
      const meta = { name, contentType: type, size: attachment.size };
      const outcome = attachment.url ? await fetchFileText(attachment.url) : ({ ok: false, reason: "no url" } as const);
      if (!outcome.ok) {
        log.debug(`Attachment ${name} not readable: ${outcome.reason}`);
        return { ...meta, size: attachment.size ?? 0, text: "[file could not be read]", omittedChars: 0 };
      }
      return toFileAttachment(meta, outcome.text);
    }),
  );
  return results.filter((f): f is FileAttachment => f !== null);
}

export async function fetchReferencedMessage(
  log: Logger,
  message: Message,
): Promise<ReferencedMessageInfo | null> {
  if (!message.reference || !message.reference.messageId) return null;
  // a forward is rendered from its in-payload snapshot, there is nothing to fetch
  if (message.reference.type === MessageReferenceType.Forward) return null;
  try {
    const referenced = await message.channel.messages.fetch(message.reference.messageId);
    if (!referenced) return null;

    const signals = describeMessageSignals(referenced);
    const text = `[{{user}} is replying to]
    ---------------------
    ${[referenced.content, signals].filter(Boolean).join("\n")}
     (by @${authorDisplayName(referenced)})
    --------------------- 
    `;

    const [images, files, stickerImages] = await Promise.all([
      extractImagesFromMessage(log, referenced),
      extractFilesFromMessage(log, referenced),
      extractStickerImagesFromMessage(log, referenced),
    ]);
    return { text, images: [...images, ...stickerImages], files };
  } catch (error) {
    log.error("Error fetching referenced message:", error);
    return null;
  }
}

export async function extractStickerImagesFromMessage(log: Logger, message: Message): Promise<ImageAttachment[]> {
  const results = await Promise.all(
    Array.from(message.stickers.values())
      .filter((s) => s.format !== 3) // 3 == lottie json animation, not raster
      .map(async (sticker) => {
        if (!sticker.url) return null;
        const contentType = sticker.format === 2 ? "image/apng" : "image/png";
        const base64 = await downloadAndEncodeImage(log, sticker.url, contentType);
        return base64 ? { url: sticker.url, contentType: "image/jpeg", base64 } : null;
      }),
  );
  return results.filter((img): img is ImageAttachment => img !== null);
}
