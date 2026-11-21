export function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) =>
    c === "&" ? "&amp;" : c === "<" ? "&lt;" : c === ">" ? "&gt;" : c === '"' ? "&quot;" : "&#39;",
  );
}

const STYLE = `
  :root { color-scheme: light dark; --fg:#222; --bg:#faf7f2; --muted:#777; --accent:#b4632d; --card:#fff; }
  @media (prefers-color-scheme: dark) { :root { --fg:#eee; --bg:#1b1a19; --muted:#999; --card:#262422; } }
  * { box-sizing: border-box; }
  body { font: 16px/1.5 system-ui, sans-serif; color: var(--fg); background: var(--bg); margin: 0; }
  main { max-width: 560px; margin: 3rem auto; padding: 0 1rem; }
  h1 { font-size: 1.5rem; margin: 0 0 .25rem; }
  p.muted, .muted { color: var(--muted); }
  .card { background: var(--card); border-radius: 10px; padding: 1.25rem; box-shadow: 0 1px 3px #0002; }
  label { display: block; font-weight: 600; margin: 1rem 0 .3rem; }
  input[type=text], input[type=file] { width: 100%; padding: .5rem; font: inherit; }
  button, .button { background: var(--accent); color: #fff; border: 0; border-radius: 6px;
    padding: .55rem 1.1rem; font: inherit; cursor: pointer; text-decoration: none; display: inline-block; }
  button.link { background: none; color: var(--muted); padding: 0; text-decoration: underline; }
  header { display: flex; justify-content: space-between; align-items: baseline; margin-bottom: 1.5rem; }
  ul { padding-left: 1.2rem; }
  .row { display: grid; gap: .3rem; margin-bottom: .8rem; }
  .ok { color: #3a8d3a; } .err { color: #c0392b; }
  .progress { font-size: .85rem; color: var(--muted); }
`;

function layout(title: string, body: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(title)}</title><style>${STYLE}</style></head>
<body><main>${body}</main></body></html>`;
}

export function loginPage(error?: string): string {
  return layout(
    "Cat uploads",
    `<h1>Cat uploads</h1>
<p class="muted">Add photos and videos to the pool <code>/cat</code> draws from.</p>
${error ? `<p class="err">${escapeHtml(error)}</p>` : ""}
<p><a class="button" href="/login">Log in with Discord</a></p>`,
  );
}

export interface UploadPageOpts {
  username: string;
  trusted: boolean;
  cats: { name: string; count: number }[];
  defaultCat: string;
  results?: {
    added: { name: string; pending: boolean }[];
    failed: { name: string; reason: string }[];
    cat: string;
  };
  error?: string;
  maxMb: number;
  slots: number;
}

export function uploadPage(o: UploadPageOpts): string {
  const options = o.cats.map((c) => `<option value="${escapeHtml(c.name)}">`).join("");
  const counts = o.cats.length
    ? o.cats.map((c) => `<li>${escapeHtml(c.name)} <span class="muted">(${c.count})</span></li>`).join("")
    : `<li class="muted">No cats yet.</li>`;

  let results = "";
  if (o.results) {
    const { added, failed, cat } = o.results;
    const live = added.filter((a) => !a.pending);
    const queued = added.filter((a) => a.pending);
    const names = (xs: { name: string }[]) => xs.map((x) => escapeHtml(x.name)).join(", ");
    results = `<div class="card" style="margin-bottom:1rem">
${live.length ? `<p class="ok">Added to ${escapeHtml(cat)}: ${names(live)}</p>` : ""}
${queued.length ? `<p>Waiting for review (${escapeHtml(cat)}): ${names(queued)}</p>` : ""}
${failed.length ? `<p class="err">Skipped:</p><ul>${failed.map((f) => `<li>${escapeHtml(f.name)}: ${escapeHtml(f.reason)}</li>`).join("")}</ul>` : ""}
</div>`;
  }

  const rows = Array.from(
    { length: o.slots },
    (_, i) => `<div class="row" data-slot="${i}">
    <input name="file${i}" type="file" ${i === 0 ? "required" : ""}
      accept=".jpg,.jpeg,.png,.gif,.webp,.mp4,.mov,.webm,image/*,video/*">
    <input name="name${i}" type="text" maxlength="80" placeholder="Name (optional, defaults to the filename)">
    <div class="progress" data-progress="${i}" hidden></div>
  </div>`,
  ).join("");

  return layout(
    "Cat uploads",
    `<header><h1>Cat uploads</h1>
<form method="post" action="/logout"><span class="muted">${escapeHtml(o.username)}</span>
<button class="link" type="submit">log out</button></form></header>
${o.error ? `<p class="err">${escapeHtml(o.error)}</p>` : ""}
<div id="live-results">${results}</div>
<form id="upload-form" class="card" method="post" action="/upload" enctype="multipart/form-data">
  <label for="cat">Cat</label>
  <input id="cat" name="cat" type="text" list="cats" required value="${escapeHtml(o.defaultCat)}"
    pattern="[A-Za-z0-9][A-Za-z0-9_\\-]{0,31}" title="letters, numbers, - and _ (new name makes a new cat)">
  <datalist id="cats">${options}</datalist>
  <label>Photos / videos</label>
  ${rows}
  <p class="muted">jpg, png, gif, webp, mp4, mov, webm. Up to ${o.maxMb} MB each.
  ${o.trusted ? "Your uploads go straight in." : "Uploads are added once an admin approves them."}</p>
  <button id="upload-btn" type="submit">Upload</button>
</form>
<h2 style="font-size:1.1rem;margin-top:2rem">Cats</h2>
<ul>${counts}</ul>
<script src="/upload.js" defer></script>`,
  );
}

// Browser-side protocol-2 chunked uploader (ported from file-upload's
// uploadCore.ts / chunkPlanner.ts). Sends chunks through our /upload/* proxy
// routes so CAT_FILES_API_KEY stays on the server and full files are never
// buffered in server RAM.
export const UPLOAD_CLIENT_JS = `(() => {
  const form = document.getElementById("upload-form");
  if (!form) return;
  const btn = document.getElementById("upload-btn");
  const liveResults = document.getElementById("live-results");

  const DEFAULT_MIN = 50 * 1024;
  const DEFAULT_MAX = 70 * 1024 * 1024;
  const INITIAL_CHUNK = 1024 * 1024;
  const TARGET_SECONDS = 15;
  const RATE_SMOOTHING = 0.3;
  const MAX_CONCURRENCY = 4;
  const CHUNK_RETRIES = 3;

  const delay = (ms) => new Promise((r) => setTimeout(r, ms));
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) =>
    c === "&" ? "&amp;" : c === "<" ? "&lt;" : c === ">" ? "&gt;" : c === '"' ? "&quot;" : "&#39;");

  async function postJson(url, body) {
    const res = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const err = new Error(typeof data.detail === "string" ? data.detail : "HTTP " + res.status);
      err.status = res.status;
      throw err;
    }
    return data;
  }

  async function uploadFileChunked(cat, file, typedName, onStatus) {
    onStatus("starting...");
    const init = await postJson("/upload/init", {
      cat,
      filename: file.name,
      name: typedName,
      size: file.size,
    });

    const uploadId = init.upload_id;
    const total = file.size;
    const chunkMin = init.chunk_min || DEFAULT_MIN;
    const chunkMax = init.chunk_max || DEFAULT_MAX;
    const clamp = (n) => Math.min(chunkMax, Math.max(chunkMin, Math.round(n)));

    // First chunk always starts at offset 0 so the server can verify magic bytes
    // before any parallel workers push the rest of the file.
    const gaps = [[0, total]];
    let sent = 0;
    let rate = null;

    function takeChunk(want) {
      while (gaps.length) {
        const g = gaps[0];
        if (g[0] >= g[1]) { gaps.shift(); continue; }
        let len = Math.min(clamp(want), g[1] - g[0]);
        if (len < chunkMin) len = Math.min(chunkMin, total - g[0]);
        const offset = g[0];
        g[0] += len;
        return { offset, length: len };
      }
      return null;
    }

    async function sendOneChunk(chunk) {
      let { offset, length } = chunk;
      let attempt = 0;
      for (;;) {
        const started = performance.now();
        try {
          const qs = new URLSearchParams({ upload_id: uploadId, offset: String(offset), length: String(length) });
          const res = await fetch("/upload/chunk?" + qs, {
            method: "POST",
            headers: { "content-type": "application/octet-stream" },
            body: file.slice(offset, offset + length),
          });
          if (!res.ok) {
            const data = await res.json().catch(() => ({}));
            const err = new Error(typeof data.detail === "string" ? data.detail : "HTTP " + res.status);
            err.status = res.status;
            throw err;
          }
          const sec = (performance.now() - started) / 1000;
          const obs = sec > 0 ? length / sec : 0;
          rate = rate === null ? obs : RATE_SMOOTHING * obs + (1 - RATE_SMOOTHING) * rate;
          sent += length;
          onStatus("uploading " + Math.min(100, Math.round((sent / total) * 100)) + "%");
          return;
        } catch (err) {
          if (err.status === 400 || err.status === 403 || err.status === 410) throw err;
          if (++attempt >= CHUNK_RETRIES) {
            fetch("/upload/abort?upload_id=" + encodeURIComponent(uploadId), { method: "POST" }).catch(() => {});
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
      const fin = await postJson("/upload/finalize", { upload_id: uploadId });
      if (fin.status === "finalizing") {
        await delay(fin.retry_after_ms || 2000);
        continue;
      }
      onStatus("done");
      return fin.upload;
    }
  }

  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    const cat = document.getElementById("cat").value.trim();
    const slots = form.querySelectorAll("[data-slot]");
    const entries = [];
    slots.forEach((row) => {
      const i = row.getAttribute("data-slot");
      const fileInput = row.querySelector('input[type="file"]');
      const nameInput = row.querySelector('input[type="text"]');
      const prog = row.querySelector("[data-progress]");
      if (fileInput && fileInput.files && fileInput.files[0]) {
        entries.push({ file: fileInput.files[0], name: nameInput ? nameInput.value : "", prog, fileInput, nameInput });
      }
    });
    if (!entries.length) return;

    btn.disabled = true;
    const added = [];
    const failed = [];

    for (const item of entries) {
      if (item.prog) item.prog.hidden = false;
      try {
        const up = await uploadFileChunked(cat, item.file, item.name, (txt) => {
          if (item.prog) item.prog.textContent = item.file.name + ": " + txt;
        });
        added.push(up);
        item.fileInput.value = "";
        if (item.nameInput) item.nameInput.value = "";
      } catch (err) {
        const reason = err && err.message ? err.message : "upload failed";
        if (item.prog) item.prog.textContent = item.file.name + ": " + reason;
        failed.push({ name: item.file.name, reason });
      }
    }

    const live = added.filter((a) => !a.pending);
    const queued = added.filter((a) => a.pending);
    const names = (xs) => xs.map((x) => esc(x.name)).join(", ");
    const catLabel = esc((added[0] && added[0].cat) || cat);
    liveResults.innerHTML = '<div class="card" style="margin-bottom:1rem">' +
      (live.length ? '<p class="ok">Added to ' + catLabel + ": " + names(live) + "</p>" : "") +
      (queued.length ? "<p>Waiting for review (" + catLabel + "): " + names(queued) + "</p>" : "") +
      (failed.length ? '<p class="err">Skipped:</p><ul>' + failed.map((f) => "<li>" + esc(f.name) + ": " + esc(f.reason) + "</li>").join("") + "</ul>" : "") +
      "</div>";
    btn.disabled = false;
  });
})();`;
