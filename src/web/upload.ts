import { MEDIA_EXTENSIONS } from "../commands/cat";
import { normaliseCatName } from "../catLinks";
import { config } from "../config";
import {
  abortChunkedUpload,
  buildReviewMessage,
  type ChunkedInitResult,
  cleanUploadName,
  countPendingFor,
  createUpload,
  finalizeChunkedUpload,
  getUploaderStatus,
  initChunkedUpload,
  setReviewMessage,
  uploadChunkToFiles,
  uploadToFiles,
} from "../catUploads";
import { logger } from "../logger";
import { REST, Routes } from "discord.js";
import type { CatUploadRow } from "../db";

export function extensionOf(filename: string): string | null {
  const dot = filename.lastIndexOf(".");
  if (dot === -1) return null;
  const ext = filename.slice(dot).toLowerCase();
  if (ext === ".jpeg") return ".jpg";
  return MEDIA_EXTENSIONS.has(ext) ? ext : null;
}

const CONTENT_TYPES: Record<string, string> = {
  ".jpg": "image/jpeg",
  ".png": "image/png",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".mp4": "video/mp4",
  ".mov": "video/quicktime",
  ".webm": "video/webm",
};

// Cheap content check so a renamed .exe doesn't get stored. Only looks
// at the magic bytes for the formats we accept.
export function looksLikeMedia(ext: string, head: Uint8Array): boolean {
  const at = (offset: number, sig: number[]) => sig.every((b, i) => head[offset + i] === b);
  const ascii = (offset: number, s: string) => at(offset, [...s].map((c) => c.charCodeAt(0)));
  switch (ext) {
    case ".jpg":
      return at(0, [0xff, 0xd8, 0xff]);
    case ".png":
      return at(0, [0x89, 0x50, 0x4e, 0x47]);
    case ".gif":
      return ascii(0, "GIF8");
    case ".webp":
      return ascii(0, "RIFF") && ascii(8, "WEBP");
    case ".mp4":
    case ".mov":
      return ascii(4, "ftyp") || ascii(4, "moov") || ascii(4, "mdat") || ascii(4, "wide");
    case ".webm":
      return at(0, [0x1a, 0x45, 0xdf, 0xa3]);
    default:
      return false;
  }
}

// Name shown on /cat posts: what the uploader typed, else the filename minus extension.
export function uploadName(typed: string, filename: string): string {
  const fromFile = filename.replace(/\.[^.]*$/, "").replace(/[_-]+/g, " ");
  return cleanUploadName(typed) || cleanUploadName(fromFile) || "untitled";
}

export interface Uploader {
  id: string;
  displayName: string;
  trusted: boolean;
}

export type SaveResult =
  | { ok: true; upload: CatUploadRow }
  | { ok: false; name: string; reason: string };

const rest = new REST().setToken(config.discordToken);

async function postForReview(row: CatUploadRow): Promise<void> {
  const channelId = config.web.reviewChannelId;
  if (!channelId) return;
  try {
    const { embeds, components, allowedMentions } = buildReviewMessage(row);
    const msg = (await rest.post(Routes.channelMessages(channelId), {
      body: {
        embeds: embeds.map((e) => e.toJSON()),
        components: components.map((c) => c.toJSON()),
        allowed_mentions: allowedMentions,
      },
    })) as { id: string };
    setReviewMessage(row.id, channelId, msg.id);
  } catch (err) {
    logger.warn({ err, uploadId: row.id }, "Couldn't post cat upload for review");
  }
}

export async function saveUpload(cat: string, file: File, typedName: string, uploader: Uploader): Promise<SaveResult> {
  const ext = extensionOf(file.name);
  if (!ext) return { ok: false, name: file.name, reason: "unsupported file type" };
  if (file.size === 0) return { ok: false, name: file.name, reason: "empty file" };
  if (file.size > config.cats.maxUploadBytes) {
    const mb = Math.floor(config.cats.maxUploadBytes / 1024 / 1024);
    return { ok: false, name: file.name, reason: `over ${mb} MB` };
  }
  if (!uploader.trusted && countPendingFor(uploader.id) >= config.web.maxPendingPerUser) {
    return { ok: false, name: file.name, reason: "too many uploads waiting for review" };
  }
  const bytes = new Uint8Array(await file.arrayBuffer());
  if (!looksLikeMedia(ext, bytes.subarray(0, 16))) {
    return { ok: false, name: file.name, reason: "contents don't match the extension" };
  }

  const name = uploadName(typedName, file.name);
  const contentType = CONTENT_TYPES[ext]!;
  let stored: { id: number; rawUrl: string };
  try {
    // Stored under a generated name; the display name lives in our DB/links.txt.
    stored = await uploadToFiles(bytes, `cat-${cat}-${Date.now()}-${uploader.id}${ext}`, contentType);
  } catch (err) {
    logger.error({ err }, "Upload to files server failed");
    return { ok: false, name: file.name, reason: "storage upload failed" };
  }

  const row = createUpload({
    cat,
    name,
    uploaderId: uploader.id,
    uploaderName: uploader.displayName,
    fileId: stored.id,
    url: stored.rawUrl,
    contentType,
    status: uploader.trusted ? "approved" : "pending",
  });
  await postForReview(row);
  return { ok: true, upload: row };
}

// ---- chunked upload proxy ----
// The client runs file-upload's protocol-2 chunked upload against our
// /upload/{init,chunk,finalize} routes. We validate metadata and magic bytes,
// hold the session in memory bound to the Discord user, and forward chunks
// as streams with CAT_FILES_API_KEY attached so the key never leaves the server.

const CHUNK_SESSION_TTL_MS = 2 * 3600_000;

export interface PendingChunkSession {
  userId: string;
  displayName: string;
  cat: string;
  name: string;
  filename: string;
  ext: string;
  contentType: string;
  size: number;
  headVerified: boolean;
  finalizing: boolean;
  result?: CatUploadRow;
  expires: number;
}

export const chunkSessions = new Map<string, PendingChunkSession>();

export function sweepExpiredChunkSessions(now = Date.now()): void {
  for (const [id, s] of chunkSessions) {
    if (s.expires <= now) chunkSessions.delete(id);
  }
}

export function countInFlightFor(userId: string): number {
  let n = 0;
  const now = Date.now();
  for (const s of chunkSessions.values()) {
    if (s.userId === userId && s.expires > now && !s.result) n++;
  }
  return n;
}

export interface StartChunkedArgs {
  cat: string;
  filename: string;
  typedName: string;
  size: number;
  uploader: Uploader;
}

export type StartChunkedOutcome =
  | { ok: true; init: ChunkedInitResult }
  | { ok: false; status: number; reason: string };

export async function startChunkedUpload(args: StartChunkedArgs): Promise<StartChunkedOutcome> {
  const cat = normaliseCatName(args.cat);
  if (!cat) return { ok: false, status: 400, reason: "Cat name must be letters, numbers, - or _ (max 32)." };

  const ext = extensionOf(args.filename);
  if (!ext) return { ok: false, status: 400, reason: "unsupported file type" };

  if (!Number.isSafeInteger(args.size) || args.size <= 0) {
    return { ok: false, status: 400, reason: "empty file" };
  }
  if (args.size > config.cats.maxUploadBytes) {
    const mb = Math.floor(config.cats.maxUploadBytes / 1024 / 1024);
    return { ok: false, status: 413, reason: `over ${mb} MB` };
  }
  if (
    !args.uploader.trusted &&
    countPendingFor(args.uploader.id) + countInFlightFor(args.uploader.id) >= config.web.maxPendingPerUser
  ) {
    return { ok: false, status: 429, reason: "too many uploads waiting for review" };
  }

  const name = uploadName(args.typedName, args.filename);
  const contentType = CONTENT_TYPES[ext]!;
  let init: ChunkedInitResult;
  try {
    init = await initChunkedUpload(
      `cat-${cat}-${Date.now()}-${args.uploader.id}${ext}`,
      contentType,
      args.size,
    );
  } catch (err) {
    logger.error({ err }, "Chunked init on files server failed");
    return { ok: false, status: 502, reason: "storage upload init failed" };
  }

  chunkSessions.set(init.upload_id, {
    userId: args.uploader.id,
    displayName: args.uploader.displayName,
    cat,
    name,
    filename: args.filename,
    ext,
    contentType,
    size: args.size,
    headVerified: false,
    finalizing: false,
    expires: Date.now() + CHUNK_SESSION_TTL_MS,
  });
  return { ok: true, init };
}

// Peeks the first `need` bytes from a request stream so we can check magic
// bytes on chunk 0 without buffering the rest of the chunk in memory.
export async function peekStreamHead(
  stream: ReadableStream<Uint8Array>,
  need = 16,
): Promise<{ head: Uint8Array; stream: ReadableStream<Uint8Array> }> {
  const reader = stream.getReader();
  const buffered: Uint8Array[] = [];
  let total = 0;
  try {
    while (total < need) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value && value.byteLength > 0) {
        buffered.push(value);
        total += value.byteLength;
      }
    }
  } catch (err) {
    reader.releaseLock();
    throw err;
  }

  const head = new Uint8Array(Math.min(total, need));
  let pos = 0;
  for (const part of buffered) {
    const take = Math.min(part.byteLength, head.byteLength - pos);
    if (take <= 0) break;
    head.set(part.subarray(0, take), pos);
    pos += take;
  }

  const reassembled = new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (buffered.length > 0) {
        controller.enqueue(buffered.shift()!);
        return;
      }
      const { done, value } = await reader.read();
      if (done) controller.close();
      else controller.enqueue(value);
    },
    cancel(reason) {
      return reader.cancel(reason);
    },
  });

  return { head, stream: reassembled };
}

export async function proxyUploadChunk(
  uploadId: string,
  userId: string,
  offset: number,
  length: number,
  body: ReadableStream<Uint8Array> | null,
): Promise<Response> {
  const session = chunkSessions.get(uploadId);
  if (!session || session.expires <= Date.now()) {
    chunkSessions.delete(uploadId);
    return Response.json({ detail: "upload session expired or not found" }, { status: 410 });
  }
  if (session.userId !== userId) {
    return Response.json({ detail: "not your upload session" }, { status: 403 });
  }
  if (!body) {
    return Response.json({ detail: "missing chunk body" }, { status: 400 });
  }
  if (
    !Number.isSafeInteger(offset) ||
    !Number.isSafeInteger(length) ||
    offset < 0 ||
    length <= 0 ||
    offset + length > session.size
  ) {
    return Response.json({ detail: "invalid chunk range" }, { status: 400 });
  }

  let forwardBody: ReadableStream<Uint8Array> = body;
  if (offset === 0) {
    const { head, stream } = await peekStreamHead(body, 16);
    if (!looksLikeMedia(session.ext, head)) {
      chunkSessions.delete(uploadId);
      void abortChunkedUpload(uploadId);
      return Response.json({ detail: "contents don't match the extension" }, { status: 400 });
    }
    session.headVerified = true;
    forwardBody = stream;
  }

  try {
    const upstream = await uploadChunkToFiles(uploadId, offset, length, forwardBody);
    const text = await upstream.text();
    return new Response(text, {
      status: upstream.status,
      headers: { "content-type": upstream.headers.get("content-type") ?? "application/json" },
    });
  } catch (err) {
    logger.error({ err, uploadId, offset, length }, "Chunk proxy to files server failed");
    return Response.json({ detail: "storage chunk upload failed" }, { status: 502 });
  }
}

export async function completeChunkedUpload(uploadId: string, userId: string): Promise<Response> {
  const session = chunkSessions.get(uploadId);
  if (!session || session.expires <= Date.now()) {
    chunkSessions.delete(uploadId);
    return Response.json({ detail: "upload session expired or not found" }, { status: 410 });
  }
  if (session.userId !== userId) {
    return Response.json({ detail: "not your upload session" }, { status: 403 });
  }
  if (session.result) {
    return Response.json({
      status: "done",
      upload: {
        id: session.result.id,
        cat: session.result.cat,
        name: session.result.name,
        pending: session.result.status === "pending",
      },
    });
  }
  if (!session.headVerified) {
    return Response.json({ detail: "first chunk missing or unverified" }, { status: 409 });
  }
  if (session.finalizing) {
    return Response.json({ status: "finalizing", retry_after_ms: 1500 }, { status: 202 });
  }

  const uploaderStatus = getUploaderStatus(userId);
  if (uploaderStatus === "denied") {
    chunkSessions.delete(uploadId);
    void abortChunkedUpload(uploadId);
    return Response.json({ detail: "not allowed to upload" }, { status: 403 });
  }
  const trusted = uploaderStatus === "allowed";
  if (!trusted && countPendingFor(userId) >= config.web.maxPendingPerUser) {
    chunkSessions.delete(uploadId);
    void abortChunkedUpload(uploadId);
    return Response.json({ detail: "too many uploads waiting for review" }, { status: 429 });
  }

  session.finalizing = true;
  try {
    const res = await finalizeChunkedUpload(uploadId);
    if (res.status === "finalizing") {
      return Response.json({ status: "finalizing", retry_after_ms: res.retry_after_ms }, { status: 202 });
    }
    const row = createUpload({
      cat: session.cat,
      name: session.name,
      uploaderId: session.userId,
      uploaderName: session.displayName,
      fileId: res.file.id,
      url: res.file.rawUrl,
      contentType: session.contentType,
      status: trusted ? "approved" : "pending",
    });
    session.result = row;
    await postForReview(row);
    logger.info({ userId, cat: session.cat, uploadId: row.id, size: session.size, trusted }, "Cat chunked upload");
    return Response.json({
      status: "done",
      upload: { id: row.id, cat: row.cat, name: row.name, pending: row.status === "pending" },
    });
  } catch (err) {
    logger.error({ err, uploadId }, "Chunked finalize on files server failed");
    return Response.json({ detail: "storage finalize failed" }, { status: 502 });
  } finally {
    session.finalizing = false;
  }
}

export async function cancelChunkedUpload(uploadId: string, userId: string): Promise<Response> {
  const session = chunkSessions.get(uploadId);
  if (!session) return Response.json({ status: "aborted" });
  if (session.userId !== userId) {
    return Response.json({ detail: "not your upload session" }, { status: 403 });
  }
  if (session.result) {
    return Response.json({ detail: "upload already finalized" }, { status: 409 });
  }
  chunkSessions.delete(uploadId);
  await abortChunkedUpload(uploadId);
  return Response.json({ status: "aborted" });
}
