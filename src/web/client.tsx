import { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";

export interface CatEntry {
  name: string;
  count: number;
}

export interface UploadAppConfig {
  username: string;
  trusted: boolean;
  cats: CatEntry[];
  defaultCat: string;
  maxMb: number;
  slots: number;
}

export interface CompletedUpload {
  id: number;
  cat: string;
  name: string;
  pending: boolean;
}

interface SlotState {
  file: File | null;
  name: string;
  status: string | null;
}

interface BatchResult {
  cat: string;
  added: CompletedUpload[];
  failed: { name: string; reason: string }[];
}

const DEFAULT_MIN = 50 * 1024;
const DEFAULT_MAX = 70 * 1024 * 1024;
const INITIAL_CHUNK = 1024 * 1024;
const TARGET_SECONDS = 15;
const RATE_SMOOTHING = 0.3;
const MAX_CONCURRENCY = 4;
const CHUNK_RETRIES = 3;

const delay = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

async function postJson<T>(url: string, body: unknown): Promise<T> {
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const data = (await res.json().catch(() => ({}))) as { detail?: unknown } & T;
  if (!res.ok) {
    throw new HttpError(res.status, typeof data.detail === "string" ? data.detail : `HTTP ${res.status}`);
  }
  return data;
}

export async function uploadFileChunked(
  cat: string,
  file: File,
  typedName: string,
  onStatus: (text: string) => void,
): Promise<CompletedUpload> {
  onStatus("starting...");
  const init = await postJson<{
    upload_id: string;
    chunk_min?: number;
    chunk_max?: number;
  }>("/upload/init", {
    cat,
    filename: file.name,
    name: typedName,
    size: file.size,
  });

  const uploadId = init.upload_id;
  const total = file.size;
  const chunkMin = init.chunk_min || DEFAULT_MIN;
  const chunkMax = init.chunk_max || DEFAULT_MAX;
  const clamp = (n: number) => Math.min(chunkMax, Math.max(chunkMin, Math.round(n)));

  // Chunk 0 always lands first so the server verifies the magic bytes before
  // parallel workers push the rest of the file.
  const gaps: [number, number][] = [[0, total]];
  let sent = 0;
  let rate: number | null = null;

  function takeChunk(want: number): { offset: number; length: number } | null {
    while (gaps.length) {
      const g = gaps[0]!;
      if (g[0] >= g[1]) {
        gaps.shift();
        continue;
      }
      let len = Math.min(clamp(want), g[1] - g[0]);
      if (len < chunkMin) len = Math.min(chunkMin, total - g[0]);
      const offset = g[0];
      g[0] += len;
      return { offset, length: len };
    }
    return null;
  }

  async function sendOneChunk(chunk: { offset: number; length: number }): Promise<void> {
    const { offset, length } = chunk;
    let attempt = 0;
    for (;;) {
      const started = performance.now();
      try {
        const qs = new URLSearchParams({
          upload_id: uploadId,
          offset: String(offset),
          length: String(length),
        });
        const res = await fetch(`/upload/chunk?${qs}`, {
          method: "POST",
          headers: { "content-type": "application/octet-stream" },
          body: file.slice(offset, offset + length),
        });
        if (!res.ok) {
          const data = (await res.json().catch(() => ({}))) as { detail?: unknown };
          throw new HttpError(res.status, typeof data.detail === "string" ? data.detail : `HTTP ${res.status}`);
        }
        const sec = (performance.now() - started) / 1000;
        const obs = sec > 0 ? length / sec : 0;
        rate = rate === null ? obs : RATE_SMOOTHING * obs + (1 - RATE_SMOOTHING) * rate;
        sent += length;
        onStatus(`uploading ${Math.min(100, Math.round((sent / total) * 100))}%`);
        return;
      } catch (err) {
        if (err instanceof HttpError && (err.status === 400 || err.status === 403 || err.status === 410)) {
          throw err;
        }
        if (++attempt >= CHUNK_RETRIES) {
          fetch(`/upload/abort?upload_id=${encodeURIComponent(uploadId)}`, { method: "POST" }).catch(() => {});
          throw err;
        }
        await delay(300 * attempt);
      }
    }
  }

  const first = takeChunk(INITIAL_CHUNK);
  if (first) await sendOneChunk(first);

  async function worker() {
    for (;;) {
      const want = rate && rate > 0 ? clamp(rate * TARGET_SECONDS) : INITIAL_CHUNK;
      const next = takeChunk(want);
      if (!next) return;
      await sendOneChunk(next);
    }
  }

  if (gaps.some((g) => g[0] < g[1])) {
    await Promise.all(Array.from({ length: MAX_CONCURRENCY }, () => worker()));
  }

  onStatus("finalizing...");
  for (;;) {
    const fin = await postJson<
      | { status: "finalizing"; retry_after_ms?: number }
      | { status: "done"; upload: CompletedUpload }
    >("/upload/finalize", { upload_id: uploadId });
    if (fin.status === "finalizing") {
      await delay(fin.retry_after_ms || 2000);
      continue;
    }
    onStatus("done");
    return fin.upload;
  }
}

export function UploadApp({ initial }: { initial: UploadAppConfig }) {
  const [cat, setCat] = useState(initial.defaultCat);
  const [cats, setCats] = useState<CatEntry[]>(initial.cats);
  const [slots, setSlots] = useState<SlotState[]>(() =>
    Array.from({ length: initial.slots }, () => ({ file: null, name: "", status: null })),
  );
  const [inputVersion, setInputVersion] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [results, setResults] = useState<BatchResult | null>(null);

  useEffect(() => {
    fetch("/api/state")
      .then((r) => (r.ok ? (r.json() as Promise<UploadAppConfig>) : null))
      .then((s) => {
        if (s) setCats(s.cats);
      })
      .catch(() => {});
  }, []);

  function updateSlot(index: number, patch: Partial<SlotState>) {
    setSlots((prev) => prev.map((s, i) => (i === index ? { ...s, ...patch } : s)));
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    const trimmedCat = cat.trim();
    if (!trimmedCat) {
      setError("Pick a cat name.");
      return;
    }
    const picked = slots
      .map((s, idx) => ({ ...s, idx }))
      .filter((s): s is SlotState & { file: File; idx: number } => s.file !== null);
    if (!picked.length) {
      setError("Pick at least one file.");
      return;
    }

    setBusy(true);
    const added: CompletedUpload[] = [];
    const failed: { name: string; reason: string }[] = [];

    for (const item of picked) {
      try {
        const up = await uploadFileChunked(trimmedCat, item.file, item.name, (txt) => {
          updateSlot(item.idx, { status: `${item.file.name}: ${txt}` });
        });
        added.push(up);
        updateSlot(item.idx, { file: null, name: "", status: `${item.file.name}: done` });
      } catch (err) {
        const reason = err instanceof Error ? err.message : "upload failed";
        updateSlot(item.idx, { status: `${item.file.name}: ${reason}` });
        failed.push({ name: item.file.name, reason });
      }
    }

    if (added.length) {
      const liveAdded = added.filter((a) => !a.pending).length;
      if (liveAdded > 0) {
        const targetCat = added[0]!.cat;
        setCats((prev) => {
          const exists = prev.some((c) => c.name === targetCat);
          if (exists) {
            return prev.map((c) => (c.name === targetCat ? { ...c, count: c.count + liveAdded } : c));
          }
          return [...prev, { name: targetCat, count: liveAdded }].sort((a, b) => a.name.localeCompare(b.name));
        });
      }
      setInputVersion((v) => v + 1);
    }

    setResults({
      cat: added[0]?.cat ?? trimmedCat.toLowerCase(),
      added,
      failed,
    });
    setBusy(false);
  }

  const live = results ? results.added.filter((a) => !a.pending) : [];
  const queued = results ? results.added.filter((a) => a.pending) : [];

  return (
    <>
      <header>
        <h1>Cat uploads</h1>
        <form method="post" action="/logout">
          <span className="muted">{initial.username}</span>{" "}
          <button className="link" type="submit">
            log out
          </button>
        </form>
      </header>
      {error && <p className="err">{error}</p>}
      {results && (
        <div className="card" style={{ marginBottom: "1rem" }}>
          {live.length > 0 && (
            <p className="ok">
              Added to {results.cat}: {live.map((x) => x.name).join(", ")}
            </p>
          )}
          {queued.length > 0 && (
            <p>
              Waiting for review ({results.cat}): {queued.map((x) => x.name).join(", ")}
            </p>
          )}
          {results.failed.length > 0 && (
            <>
              <p className="err">Skipped:</p>
              <ul>
                {results.failed.map((f, i) => (
                  <li key={i}>
                    {f.name}: {f.reason}
                  </li>
                ))}
              </ul>
            </>
          )}
        </div>
      )}
      <form className="card" method="post" action="/upload" encType="multipart/form-data" onSubmit={handleSubmit}>
        <label htmlFor="cat">Cat</label>
        <input
          id="cat"
          name="cat"
          type="text"
          list="cats"
          required
          value={cat}
          onChange={(e) => setCat(e.target.value)}
          pattern="[A-Za-z0-9][A-Za-z0-9_\-]{0,31}"
          title="letters, numbers, - and _ (new name makes a new cat)"
        />
        <datalist id="cats">
          {cats.map((c) => (
            <option key={c.name} value={c.name} />
          ))}
        </datalist>
        <label>Photos / videos</label>
        {slots.map((slot, i) => (
          <div className="row" key={`${inputVersion}-${i}`} data-slot={i}>
            <input
              name={`file${i}`}
              type="file"
              required={i === 0 && slots.every((s) => !s.file)}
              accept=".jpg,.jpeg,.png,.gif,.webp,.mp4,.mov,.webm,image/*,video/*"
              disabled={busy}
              onChange={(e) => updateSlot(i, { file: e.target.files?.[0] ?? null, status: null })}
            />
            <input
              name={`name${i}`}
              type="text"
              maxLength={80}
              placeholder="Name (optional, defaults to the filename)"
              disabled={busy}
              value={slot.name}
              onChange={(e) => updateSlot(i, { name: e.target.value })}
            />
            {slot.status && <div className="progress">{slot.status}</div>}
          </div>
        ))}
        <p className="muted">
          jpg, png, gif, webp, mp4, mov, webm. Up to {initial.maxMb} MB each.{" "}
          {initial.trusted ? "Your uploads go straight in." : "Uploads are added once an admin approves them."}
        </p>
        <button type="submit" disabled={busy}>
          {busy ? "Uploading..." : "Upload"}
        </button>
      </form>
      <h2 style={{ fontSize: "1.1rem", marginTop: "2rem" }}>Cats</h2>
      <ul>
        {cats.length > 0 ? (
          cats.map((c) => (
            <li key={c.name}>
              {c.name} <span className="muted">({c.count})</span>
            </li>
          ))
        ) : (
          <li className="muted">No cats yet.</li>
        )}
      </ul>
    </>
  );
}

if (typeof document !== "undefined") {
  const rootEl = document.getElementById("root");
  if (rootEl) {
    const raw = rootEl.getAttribute("data-props");
    const initial: UploadAppConfig = raw
      ? JSON.parse(raw)
      : { username: "", trusted: false, cats: [], defaultCat: "susan", maxMb: 10, slots: 5 };
    createRoot(rootEl).render(<UploadApp initial={initial} />);
  }
}
