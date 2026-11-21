import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { config } from "../src/config";
import { formatLinkLine, listLinks, normaliseCatName, parseLinkLine } from "../src/catLinks";
import { createUpload, getUploaderStatus, reviewUpload, setUploaderStatus } from "../src/catUploads";
import { linkContent } from "../src/commands/cat";
import { authorizeUrl } from "../src/web/oauth";
import { escapeHtml, getClientBundle, uploadPage } from "../src/web/pages";
import {
  cancelChunkedUpload,
  chunkSessions,
  completeChunkedUpload,
  extensionOf,
  looksLikeMedia,
  peekStreamHead,
  proxyUploadChunk,
  startChunkedUpload,
  uploadName,
} from "../src/web/upload";

const mediaDir = mkdtempSync(join(tmpdir(), "cats-"));
(config.cats as { mediaDir: string }).mediaDir = mediaDir;
afterAll(() => rmSync(mediaDir, { recursive: true, force: true }));

describe("cat links", () => {
  test("cat names are normalised and can't escape the media dir", () => {
    expect(normaliseCatName(" Susan ")).toBe("susan");
    expect(normaliseCatName("mr-whiskers_2")).toBe("mr-whiskers_2");
    expect(normaliseCatName("../etc")).toBeNull();
    expect(normaliseCatName("a/b")).toBeNull();
    expect(normaliseCatName("")).toBeNull();
    expect(normaliseCatName("x".repeat(33))).toBeNull();
  });

  test("bare-URL lines still parse; metadata round-trips", () => {
    expect(parseLinkLine("https://x/a.jpg")).toEqual({ url: "https://x/a.jpg" });
    const link = { url: "https://x/raw", name: "sleepy\tsusan", uploaderId: "123" };
    expect(parseLinkLine(formatLinkLine(link))).toEqual({ ...link, name: "sleepy susan" });
    expect(parseLinkLine("https://x\tname\tnot-an-id")).toEqual({ url: "https://x", name: "name" });
  });

  test("caption shows name and uploader, escaped", () => {
    expect(linkContent({ url: "u" })).toBe("u");
    expect(linkContent({ url: "u", name: "*bold*", uploaderId: "42" })).toBe("\\*bold\\* from <@42>\nu");
  });
});

describe("upload review", () => {
  const base = {
    cat: "susan",
    name: "nap",
    uploaderId: "111",
    uploaderName: "lewis",
    fileId: 1,
    url: "https://files.example/api/file/a/raw",
    contentType: "image/png",
  };

  test("trusted uploads go straight into links.txt", () => {
    createUpload({ ...base, status: "approved" });
    expect(listLinks("susan")).toEqual([{ url: base.url, name: "nap", uploaderId: "111" }]);
  });

  test("pending uploads are added once, on the first review only", () => {
    const row = createUpload({ ...base, cat: "nova", url: "https://f/b/raw", status: "pending" });
    expect(listLinks("nova")).toEqual([]);
    const approved = reviewUpload(row.id, "approved", "999", { name: "renamed", cat: "nova" });
    expect(approved?.name).toBe("renamed");
    expect(reviewUpload(row.id, "denied", "998")).toBeNull();
    expect(readFileSync(join(mediaDir, "nova", "links.txt"), "utf8")).toBe("https://f/b/raw\trenamed\t111\n");
  });

  test("denied uploads never reach links.txt", () => {
    const row = createUpload({ ...base, cat: "ghost", status: "pending" });
    expect(reviewUpload(row.id, "denied", "999")?.status).toBe("denied");
    expect(listLinks("ghost")).toEqual([]);
  });

  test("uploader allow/deny/reset", () => {
    expect(getUploaderStatus("222")).toBe("review");
    setUploaderStatus("222", "allowed", "1");
    expect(getUploaderStatus("222")).toBe("allowed");
    setUploaderStatus("222", "denied", "1");
    expect(getUploaderStatus("222")).toBe("denied");
    setUploaderStatus("222", "review", "1");
    expect(getUploaderStatus("222")).toBe("review");
  });
});

describe("web upload helpers", () => {
  test("extensions are whitelisted", () => {
    expect(extensionOf("cat.JPEG")).toBe(".jpg");
    expect(extensionOf("cat.webm")).toBe(".webm");
    expect(extensionOf("cat.exe")).toBeNull();
    expect(extensionOf("cat")).toBeNull();
  });

  test("magic bytes must match the extension", () => {
    expect(looksLikeMedia(".jpg", new Uint8Array([0xff, 0xd8, 0xff, 0xe0]))).toBe(true);
    expect(looksLikeMedia(".png", new Uint8Array([0x89, 0x50, 0x4e, 0x47]))).toBe(true);
    expect(looksLikeMedia(".png", new Uint8Array([0xff, 0xd8, 0xff, 0xe0]))).toBe(false);
    expect(looksLikeMedia(".mp4", new TextEncoder().encode("\0\0\0\x18ftypisom"))).toBe(true);
  });

  test("upload name falls back to the filename", () => {
    expect(uploadName("  Box  time ", "IMG_001.jpg")).toBe("Box time");
    expect(uploadName("", "sleepy_susan-2.png")).toBe("sleepy susan 2");
    expect(uploadName("a\tb\nc", "x.png")).toBe("a b c");
  });

  test("escapeHtml", () => {
    expect(escapeHtml(`<a href="x">'&`)).toBe("&lt;a href=&quot;x&quot;&gt;&#39;&amp;");
  });

  test("React client bundle builds cleanly and uploadPage embeds initial props", async () => {
    const html = uploadPage({
      username: "lewis",
      trusted: true,
      cats: [{ name: "susan", count: 5 }],
      defaultCat: "susan",
      maxMb: 10,
      slots: 5,
    });
    expect(html).toContain('id="root"');
    expect(html).toContain('src="/app.js"');
    const js = await getClientBundle();
    expect(js.length).toBeGreaterThan(1000);
    expect(js).toContain("/upload/init");
    expect(js).toContain("/upload/chunk");
    expect(js).toContain("/upload/finalize");
  });

  test("Discord authorize URL", () => {
    const u = new URL(authorizeUrl({ clientId: "cid", clientSecret: "s", redirectUri: "https://cats.example/callback" }, "st"));
    expect(u.origin + u.pathname).toBe("https://discord.com/oauth2/authorize");
    expect(u.searchParams.get("scope")).toBe("identify");
    expect(u.searchParams.get("state")).toBe("st");
    expect(u.searchParams.get("redirect_uri")).toBe("https://cats.example/callback");
  });

  test("peekStreamHead inspects first bytes without losing stream payload", async () => {
    const first = new Uint8Array([0x89, 0x50]);
    const second = new Uint8Array([0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const input = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(first);
        c.enqueue(second);
        c.close();
      },
    });
    const { head, stream } = await peekStreamHead(input, 4);
    expect(Array.from(head)).toEqual([0x89, 0x50, 0x4e, 0x47]);
    const full = new Uint8Array(await new Response(stream).arrayBuffer());
    expect(Array.from(full)).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  });
});

describe("chunked upload proxy", () => {
  test("proxies init, chunk stream with magic-byte check, and finalize with API key", async () => {
    const receivedChunks: { offset: number; length: number; bytes: Uint8Array; auth: string | null }[] = [];
    let aborted = false;
    let finalizeCalls = 0;

    const fakeCdn = Bun.serve({
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        const auth = req.headers.get("authorization");
        if (url.pathname === "/api/files/upload/init") {
          const body = (await req.json()) as { total_size: number; chunk_protocol: number };
          expect(auth).toBe("Bearer test-secret-key");
          expect(body.chunk_protocol).toBe(2);
          return Response.json({
            upload_id: `tok-${Date.now()}-${Math.random()}`,
            chunk_size: 1024,
            num_chunks: 1,
            total: body.total_size,
            protocol: 2,
            chunk_min: 4,
            chunk_max: 4096,
          });
        }
        if (url.pathname === "/api/files/upload/chunk") {
          const offset = Number(url.searchParams.get("offset"));
          const length = Number(url.searchParams.get("length"));
          const bytes = new Uint8Array(await req.arrayBuffer());
          receivedChunks.push({ offset, length, bytes, auth });
          return Response.json({ offset, length });
        }
        if (url.pathname === "/api/files/upload/finalize") {
          finalizeCalls++;
          if (finalizeCalls === 1) {
            return Response.json({ status: "finalizing", retry_after_ms: 10 }, { status: 202 });
          }
          return Response.json({ file_id: 77, raw_url: "https://cdn.example/file/abc/raw" });
        }
        if (url.pathname === "/api/files/upload" && req.method === "DELETE") {
          aborted = true;
          return Response.json({ status: "aborted" });
        }
        return new Response("not found", { status: 404 });
      },
    });

    const prevBase = config.web.filesBase;
    const prevKey = config.web.filesApiKey;
    (config.web as { filesBase: string; filesApiKey: string }).filesBase = `http://127.0.0.1:${fakeCdn.port}`;
    (config.web as { filesBase: string; filesApiKey: string }).filesApiKey = "test-secret-key";

    try {
      setUploaderStatus("555", "allowed", "1");
      const uploader = { id: "555", displayName: "tester", trusted: true };

      // 1. Rejects unsupported extension or oversized file before hitting CDN
      const badExt = await startChunkedUpload({ cat: "susan", filename: "bad.exe", typedName: "", size: 100, uploader });
      expect(badExt.ok).toBe(false);

      // 2. Valid init
      const payload = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4, 5, 6, 7, 8]);
      const started = await startChunkedUpload({
        cat: "susan",
        filename: "kitty.png",
        typedName: "Chunky Kitty",
        size: payload.byteLength,
        uploader,
      });
      expect(started.ok).toBe(true);
      if (!started.ok) return;
      const uploadId = started.init.upload_id;

      // 3. Another user cannot push chunks to this upload_id
      const wrongUserRes = await proxyUploadChunk(
        uploadId,
        "999",
        0,
        4,
        new Blob([payload.subarray(0, 4)]).stream(),
      );
      expect(wrongUserRes.status).toBe(403);

      // 4. Cannot finalize before chunk 0 is verified
      const earlyFin = await completeChunkedUpload(uploadId, "555");
      expect(earlyFin.status).toBe(409);

      // 5. Stream chunk 0 and chunk 1
      const c0 = await proxyUploadChunk(uploadId, "555", 0, 6, new Blob([payload.subarray(0, 6)]).stream());
      expect(c0.status).toBe(200);
      const c1 = await proxyUploadChunk(uploadId, "555", 6, 6, new Blob([payload.subarray(6, 12)]).stream());
      expect(c1.status).toBe(200);
      expect(receivedChunks).toHaveLength(2);
      expect(receivedChunks[0]?.auth).toBe("Bearer test-secret-key");
      expect(Array.from(receivedChunks[0]!.bytes)).toEqual([0x89, 0x50, 0x4e, 0x47, 1, 2]);
      expect(Array.from(receivedChunks[1]!.bytes)).toEqual([3, 4, 5, 6, 7, 8]);

      // 6. Finalize: first call returns 202 finalizing, second call returns 200 done
      const fin1 = await completeChunkedUpload(uploadId, "555");
      expect(fin1.status).toBe(202);
      const fin2 = await completeChunkedUpload(uploadId, "555");
      expect(fin2.status).toBe(200);
      const finJson = (await fin2.json()) as { status: string; upload: { name: string; pending: boolean } };
      expect(finJson.status).toBe("done");
      expect(finJson.upload.name).toBe("Chunky Kitty");
      expect(finJson.upload.pending).toBe(false);

      // 7. Bad magic bytes on chunk 0 aborts the session on CDN
      const badMagicStart = await startChunkedUpload({
        cat: "susan",
        filename: "fake.png",
        typedName: "",
        size: 8,
        uploader,
      });
      expect(badMagicStart.ok).toBe(true);
      if (!badMagicStart.ok) return;
      const badChunkRes = await proxyUploadChunk(
        badMagicStart.init.upload_id,
        "555",
        0,
        8,
        new Blob([new Uint8Array([0, 1, 2, 3, 4, 5, 6, 7])]).stream(),
      );
      expect(badChunkRes.status).toBe(400);
      expect(chunkSessions.has(badMagicStart.init.upload_id)).toBe(false);

      // 8. Explicit cancel
      const cancelStart = await startChunkedUpload({
        cat: "susan",
        filename: "cancel.png",
        typedName: "",
        size: 8,
        uploader,
      });
      if (cancelStart.ok) {
        const cancelRes = await cancelChunkedUpload(cancelStart.init.upload_id, "555");
        expect(cancelRes.status).toBe(200);
        expect(aborted).toBe(true);
      }
    } finally {
      (config.web as { filesBase: string; filesApiKey: string }).filesBase = prevBase;
      (config.web as { filesBase: string; filesApiKey: string }).filesApiKey = prevKey;
      fakeCdn.stop(true);
    }
  });
});
