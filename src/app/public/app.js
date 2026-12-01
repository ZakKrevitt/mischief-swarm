// mischief swarm page. Plain browser JavaScript, no build step.
// Reads /api/config, posts a run, then polls /api/runs/:id until every clip has settled.

const $ = (id) => document.getElementById(id);
const els = {
  form: $("form"), file: $("file"), drop: $("drop"), dropText: $("drop-text"),
  imageError: $("image-error"), note: $("note"), duration: $("duration"), resolution: $("resolution"),
  run: $("run"), runError: $("run-error"), runsField: $("runs-field"), runs: $("runs"),
  frames: $("frames"), bill: $("bill"), sceneNote: $("scene-note"), mode: $("mode"), spend: $("spend"),
  finish: $("finish"), finishText: $("finish-text"), finishButton: $("finish-button"), finishError: $("finish-error"),
  final: $("final"), finalVideo: $("final-video"), finalCaption: $("final-caption"),
  confirm: $("confirm"), confirmText: $("confirm-text"),
};

let config;
let image = null; // { dataUrl }
let run = null;
let pollTimer = null;
let busy = false;

const usd = (n) => `$${n < 0.1 ? n.toFixed(3) : n.toFixed(2)}`;
const secs = (ms) => (ms >= 60_000 ? `${Math.floor(ms / 60_000)}m ${Math.round((ms % 60_000) / 1000)}s` : `${(ms / 1000).toFixed(1)} s`);

async function api(path, body) {
  const res = await fetch(path, body === undefined ? {} : {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({ error: `The server answered ${res.status}.` }));
  if (!res.ok) throw Object.assign(new Error(data.error || `The server answered ${res.status}.`), { data, status: res.status });
  return data;
}

// Options

function segmented(container, name, values, format, initial) {
  container.replaceChildren(...values.map((v) => {
    const label = document.createElement("label");
    const input = Object.assign(document.createElement("input"), { type: "radio", name, value: String(v), checked: v === initial });
    const span = document.createElement("span");
    span.textContent = format(v);
    input.addEventListener("change", updateRunButton);
    label.append(input, span);
    return label;
  }));
}
const picked = (name) => els.form.querySelector(`input[name=${name}]:checked`).value;

function updateRunButton() {
  if (busy) return;
  const n = config.moves.length;
  const each = Number(picked("duration")) * config.pricePerSecondUsd[picked("resolution")];
  els.run.textContent = `Run ${n} camera moves · ${config.mock ? "free in mock mode" : usd(n * each)}`;
  if (!run) renderFrames();
}

// Start image: crop to 16:9 in the browser, since mischief only makes 16:9 clips

async function useFile(file) {
  els.imageError.hidden = true;
  if (!file) return;
  if (!/^image\/(jpeg|png|webp)$/.test(file.type)) return showImageError("Use a JPEG, PNG or WebP image.");
  try {
    const bitmap = await createImageBitmap(file);
    const targetRatio = 16 / 9;
    let sw = bitmap.width, sh = bitmap.height, sx = 0, sy = 0;
    if (sw / sh > targetRatio) { sw = Math.round(sh * targetRatio); sx = Math.round((bitmap.width - sw) / 2); }
    else { sh = Math.round(sw / targetRatio); sy = Math.round((bitmap.height - sh) / 2); }
    const w = Math.min(1280, sw), h = Math.round(w / targetRatio);
    const canvas = Object.assign(document.createElement("canvas"), { width: w, height: h });
    canvas.getContext("2d").drawImage(bitmap, sx, sy, sw, sh, 0, 0, w, h);
    setImage(canvas.toDataURL("image/jpeg", 0.9), bitmap.width / bitmap.height);
  } catch {
    showImageError("That image could not be read. Try another file.");
  }
}

function setImage(dataUrl, sourceRatio) {
  image = { dataUrl };
  let preview = els.drop.querySelector("img");
  if (!preview) {
    preview = Object.assign(document.createElement("img"), { alt: "" });
    els.drop.prepend(preview);
  }
  preview.src = dataUrl;
  els.drop.classList.add("has-image");
  els.dropText.textContent = Math.abs(sourceRatio - 16 / 9) > 0.02 ? "Cropped to 16:9 · change" : "Change";
  if (!run) renderFrames();
}

function showImageError(text) {
  els.imageError.textContent = text;
  els.imageError.hidden = false;
}

els.file.addEventListener("change", () => useFile(els.file.files[0]));
for (const type of ["dragenter", "dragover"]) els.drop.addEventListener(type, (e) => { e.preventDefault(); els.drop.classList.add("over"); });
for (const type of ["dragleave", "drop"]) els.drop.addEventListener(type, () => els.drop.classList.remove("over"));
els.drop.addEventListener("drop", (e) => { e.preventDefault(); useFile(e.dataTransfer.files[0]); });
els.drop.addEventListener("keydown", (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); els.file.click(); } });
$("sample").addEventListener("click", async () => {
  const res = await fetch("/samples/paper-path.jpg");
  if (!res.ok) return showImageError("The sample image is missing from samples/.");
  await useFile(new File([await res.blob()], "paper-path.jpg", { type: "image/jpeg" }));
  if (!els.note.value.trim()) {
    const note = await fetch("/samples/paper-path.swarm.txt").then((r) => (r.ok ? r.text() : "")).catch(() => "");
    els.note.value = note.trim();
    renderFrames();
    renderNote();
  }
});
els.note.addEventListener("input", () => { if (!run) { renderFrames(); renderNote(); } });

// Run

els.form.addEventListener("submit", async (e) => {
  e.preventDefault();
  els.runError.hidden = true;
  if (!image) return showImageError("Choose a start image first.");
  await startRun(false);
});

async function startRun(confirmed) {
  setBusy(true, "Starting…");
  try {
    const created = await api("/api/runs", {
      image: image.dataUrl, sceneNote: els.note.value, duration: Number(picked("duration")),
      resolution: picked("resolution"), confirmed,
    });
    showRun(created);
    refreshRuns();
  } catch (err) {
    if (err.data?.needsConfirm && !confirmed) {
      setBusy(false);
      if (await askToSpend(err.message)) return startRun(true);
      return;
    }
    els.runError.textContent = err.message;
    els.runError.hidden = false;
  } finally {
    setBusy(false);
  }
}

function setBusy(on, label) {
  busy = on;
  els.run.disabled = on;
  els.run.setAttribute("aria-busy", String(on));
  if (on) els.run.textContent = label;
  else updateRunButton();
}

function askToSpend(text) {
  els.confirmText.textContent = text;
  els.confirm.showModal();
  return new Promise((resolve) => els.confirm.addEventListener("close", () => resolve(els.confirm.returnValue === "ok"), { once: true }));
}

async function loadInputs(r) {
  // Opening an earlier run puts its image and note back in the form, so running it again is one press.
  try {
    const blob = await (await fetch(`/media/runs/${r.id}/${r.image}`)).blob();
    await useFile(new File([blob], r.image, { type: blob.type }));
    els.note.value = r.sceneNote;
  } catch {}
}

function showRun(next, withInputs = false) {
  run = next;
  if (withInputs) loadInputs(next);
  history.replaceState(null, "", `?run=${run.id}`);
  els.runs.value = run.id;
  render();
  schedulePoll();
}

function schedulePoll() {
  clearTimeout(pollTimer);
  const active = !run.settled || run.finish?.status === "generating";
  if (!active) return refreshConfig();
  pollTimer = setTimeout(async () => {
    try {
      const latest = await api(`/api/runs/${run.id}`);
      if (latest.id === run.id) { run = latest; render(); }
    } catch {}
    schedulePoll();
  }, 2000);
}

// Contact sheet

function frameNode() {
  const li = document.createElement("li");
  li.className = "frame";
  li.innerHTML = `
    <div class="shot">
      <svg class="loop" viewBox="0 0 100 60" preserveAspectRatio="none" aria-hidden="true">
        <path pathLength="1" d="M8 6 C 30 1, 72 0, 94 5 C 99 18, 99 42, 95 55 C 70 60, 28 60, 6 56 C 1 42, 0 20, 6 8 C 9 5, 14 3, 20 3"/>
      </svg>
      <span class="status" hidden></span>
    </div>
    <div class="caption">
      <h3></h3>
      <button type="button" class="star" aria-pressed="false"><svg aria-hidden="true"><use href="#star"/></svg></button>
      <p class="prompt"></p>
      <p class="cost"></p>
    </div>`;
  li.querySelector(".star").addEventListener("click", () => toggleStar(li.dataset.move));
  return li;
}

function setMedia(shot, kind, src) {
  const current = shot.querySelector("video, img");
  if (current && current.dataset.src === src && current.tagName.toLowerCase() === kind) return;
  current?.remove();
  if (!src) return;
  const el = document.createElement(kind);
  el.dataset.src = src;
  if (kind === "video") Object.assign(el, { src, muted: true, loop: true, autoplay: true, playsInline: true });
  else Object.assign(el, { src, alt: "" });
  shot.prepend(el);
}

function renderFrames() {
  const clips = run ? run.clips : config.moves.map((m) => ({
    moveId: m.id, label: m.label, status: "preview", estimatedCostUsd: 0,
    prompt: els.note.value.trim() ? `${m.prompt}. ${els.note.value.trim().replace(/\s+/g, " ")}` : m.prompt,
  }));
  while (els.frames.children.length < clips.length) els.frames.append(frameNode());
  while (els.frames.children.length > clips.length) els.frames.lastChild.remove();

  clips.forEach((clip, i) => {
    const li = els.frames.children[i];
    li.dataset.move = clip.moveId;
    li.dataset.status = clip.status;
    li.classList.toggle("starred", !!run && run.starred === clip.moveId);
    li.querySelector("h3").textContent = clip.label;
    // The scene note is the same on every clip, so the frame shows only the move; the sheet shows the note once.
    const move = config.moves.find((m) => m.id === clip.moveId);
    const promptEl = li.querySelector(".prompt");
    promptEl.textContent = move && clip.prompt.startsWith(move.prompt) ? move.prompt : clip.prompt;
    promptEl.title = clip.prompt;

    const shot = li.querySelector(".shot");
    const still = run ? `/media/runs/${run.id}/${run.image}` : image?.dataUrl;
    if (clip.status === "done" && clip.file) setMedia(shot, "video", `/media/runs/${run.id}/${clip.file}`);
    else setMedia(shot, "img", still);

    const status = li.querySelector(".status");
    const statusText = { queued: "Queued", generating: "Generating", failed: "Failed", preview: "" }[clip.status] ?? "";
    status.textContent = statusText;
    status.hidden = !statusText;

    const cost = li.querySelector(".cost");
    cost.classList.toggle("failed", clip.status === "failed");
    if (clip.status === "done") {
      const price = run.mock ? `mock, would cost ${usd(clip.estimatedCostUsd)}` : typeof clip.costUsd === "number" ? usd(clip.costUsd) : `about ${usd(clip.estimatedCostUsd)}`;
      cost.textContent = `${price} · ${secs(clip.wallTimeMs ?? 0)}`;
    } else if (clip.status === "failed") {
      cost.textContent = `${clip.error ?? "Failed."} Not retried, so you are not billed twice.`;
    } else if (clip.status === "preview") {
      cost.textContent = "";
    } else {
      cost.textContent = run.mock ? "mock" : `about ${usd(clip.estimatedCostUsd)}`;
    }

    const starButton = li.querySelector(".star");
    const starred = !!run && run.starred === clip.moveId;
    starButton.setAttribute("aria-pressed", String(starred));
    starButton.setAttribute("aria-label", starred ? `Unstar ${clip.label}` : `Star ${clip.label}`);
    const elsewhere = !!run?.writtenElsewhere;
    starButton.title = elsewhere ? "Still generating in npm run test-run: star a take once it finishes" : starred ? "Unstar" : clip.status === "done" ? "Star this take" : "Star it once it has finished";
    starButton.disabled = elsewhere || clip.status !== "done" || run?.finish?.status === "generating";
  });
}

function render() {
  renderFrames();
  renderNote();
  renderBill();
  renderFinish();
}

function renderNote() {
  const note = run ? run.sceneNote : els.note.value.trim();
  els.sceneNote.hidden = !note;
  els.sceneNote.textContent = note ? `Every clip also gets: ${note}` : "";
}

function renderBill() {
  if (!run) {
    els.bill.textContent = image ? "Nothing spent yet" : "Choose a start image to begin";
    return;
  }
  const done = run.clips.filter((c) => c.status === "done").length;
  const failed = run.clips.filter((c) => c.status === "failed").length;
  const slowest = Math.max(0, ...run.clips.map((c) => c.wallTimeMs ?? 0));
  const parts = [`${done} of ${run.clips.length} clips`];
  if (failed) parts.push(`${failed} failed`);
  const total = run.bill.totalUsd;
  const money = run.mock ? `mock, would cost ${usd(total)}` : `${run.bill.estimated ? "about " : ""}${usd(total)}`;
  els.bill.replaceChildren();
  const strong = document.createElement("strong");
  strong.textContent = money;
  els.bill.append(`${parts.join(", ")} · `, strong, slowest ? ` · slowest ${secs(slowest)}` : "");
}

function renderFinish() {
  const ready = run && run.settled && run.clips.some((c) => c.status === "done");
  els.finish.hidden = !ready;
  if (!ready) return;
  const sd = config.seedance;
  const modelName = sd.model.replace(/^bytedance\//, "").replace(/^seedance-/, "Seedance ");
  const price = run.mock ? "free in mock mode" : `about ${usd(sd.estimatedUsd)}`;
  const starredClip = run.clips.find((c) => c.moveId === run.starred);
  const f = run.finish;

  // A run made in the other mode is finished by restarting in that mode (the server refuses otherwise).
  const otherMode = run.mock !== config.mock;
  els.finishError.hidden = true;
  if (otherMode) {
    els.finishText.textContent = run.mock
      ? "This run was made in mock mode. Restart with npm run dev:mock to finish it, or make a real run."
      : "This is a real run. Restart with npm run dev to finish it in Seedance.";
  } else if (!starredClip) {
    els.finishText.textContent = `Star the take you like. ${modelName} remakes it at ${sd.resolution}, ${sd.duration} s, from the same start frame and prompt.`;
  } else {
    els.finishText.textContent = `${starredClip.label}: ${starredClip.prompt}`;
  }

  const generating = f?.status === "generating";
  els.finishButton.disabled = otherMode || !starredClip || generating;
  els.finishButton.setAttribute("aria-busy", String(generating));
  els.finishButton.textContent = generating ? "Finishing in Seedance…" : `${f?.status === "failed" ? "Try Seedance again" : f?.status === "done" ? "Make another final" : "Finish in Seedance"} · ${price}`;

  if (f?.status === "failed") {
    els.finishError.textContent = f.error ?? "Seedance failed.";
    els.finishError.hidden = false;
  }
  const showFinal = f?.status === "done" && f.file;
  els.final.hidden = !showFinal;
  if (showFinal) {
    const src = `/media/runs/${run.id}/${f.file}`;
    if (els.finalVideo.dataset.src !== src) { els.finalVideo.src = src; els.finalVideo.dataset.src = src; els.finalVideo.play().catch(() => {}); }
    const cost = run.mock ? "mock" : typeof f.costUsd === "number" ? usd(f.costUsd) : `about ${usd(f.estimatedCostUsd)}`;
    const label = run.clips.find((c) => c.moveId === f.moveId)?.label ?? f.moveId;
    const earlier = (run.pastFinishes ?? []).filter((p) => p.file).length;
    els.finalCaption.textContent = `${label} in ${f.model} · ${f.resolution} · ${f.duration} s · ${cost} · ${secs(f.wallTimeMs ?? 0)}${earlier ? ` · ${earlier} earlier ${earlier === 1 ? "take is" : "takes are"} kept in media/runs/${run.id}/` : ""}`;
  }
}

async function toggleStar(moveId) {
  const next = run.starred === moveId ? null : moveId;
  const previous = run.starred;
  run.starred = next; // show it at once, then save
  render();
  try {
    run = await api(`/api/runs/${run.id}/star`, { moveId: next });
    render();
  } catch (err) {
    run.starred = previous;
    render();
    els.finishError.textContent = err.message;
    els.finishError.hidden = false;
  }
}

els.finishButton.addEventListener("click", () => finish(false));

async function finish(confirmed) {
  els.finishButton.disabled = true;
  els.finishButton.setAttribute("aria-busy", "true");
  els.finishButton.textContent = "Sending to Seedance…";
  try {
    run = await api(`/api/runs/${run.id}/finish`, { confirmed });
    render();
    schedulePoll();
  } catch (err) {
    if (err.data?.needsConfirm && !confirmed && (await askToSpend(err.message))) return finish(true);
    render();
    if (!err.data?.needsConfirm) {
      els.finishError.textContent = err.message;
      els.finishError.hidden = false;
    }
  }
}

// Earlier runs and session spend

async function refreshRuns() {
  const runs = await api("/api/runs").catch(() => []);
  els.runsField.hidden = runs.length === 0;
  els.runs.replaceChildren(
    Object.assign(document.createElement("option"), { value: "", textContent: "New run" }),
    ...runs.map((r) => Object.assign(document.createElement("option"), {
      value: r.id,
      textContent: `${new Date(r.createdAt).toLocaleString([], { dateStyle: "medium", timeStyle: "short" })} · ${r.mock ? "mock" : usd(r.bill.totalUsd)}${r.starred ? " · starred" : ""}`,
    })),
  );
  els.runs.value = run?.id ?? "";
}

els.runs.addEventListener("change", async () => {
  clearTimeout(pollTimer);
  if (!els.runs.value) {
    run = null;
    history.replaceState(null, "", "/");
    render();
    return;
  }
  showRun(await api(`/api/runs/${els.runs.value}`), true);
});

async function refreshConfig() {
  config = await api("/api/config");
  const b = config.budget;
  els.spend.textContent = config.mock ? "Mock mode spends nothing" : `Spent this session ${usd(b.spentUsd)} of ${usd(b.hardStopUsd)} limit`;
}

async function boot() {
  await refreshConfig();
  els.mode.hidden = !config.mock;
  els.mode.textContent = "Mock: no API calls";
  if (!config.mock && !config.hasKey) {
    els.runError.textContent = "OPENROUTER_API_KEY is not set. Add it to .env and restart, or run npm run dev:mock.";
    els.runError.hidden = false;
  }
  segmented(els.duration, "duration", config.durations, (v) => `${v} s`, config.defaults.duration);
  segmented(els.resolution, "resolution", config.resolutions, (v) => v, config.defaults.resolution);
  updateRunButton();
  await refreshRuns();
  const id = new URLSearchParams(location.search).get("run");
  if (id) {
    try { showRun(await api(`/api/runs/${id}`), true); return; } catch {}
  }
  render();
}

boot();
