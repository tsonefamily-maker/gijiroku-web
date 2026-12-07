// 議事録 WEB版(試作)の画面。音声はこのブラウザの中だけで扱い、どこにも送らない。
const $ = (id) => document.getElementById(id);
const SR = 16000;          // whisperに渡す音声の速さ(16kHzモノラル)
const CHUNK_S = 30;        // 30秒ずつ区切って順に処理する
const LONG_AUDIO_S = 20 * 60; // これより長い音声は、もう一度注意を出す

let audio = null;          // Float32Array(16kHzモノラル)
let audioName = "";
let worker = null;
let stopping = false;
let wakeLock = null;

const isTablet = /iPad|iPhone|Android/.test(navigator.userAgent) ||
  (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);

function fmt(sec) {
  sec = Math.round(sec);
  const h = Math.floor(sec / 3600), m = Math.floor(sec % 3600 / 60), s = sec % 60;
  return (h ? h + ":" + String(m).padStart(2, "0") : m) + ":" + String(s).padStart(2, "0");
}
function status(t) { $("status").textContent = t; }
function bar(r) { $("bar").style.width = Math.min(100, r * 100).toFixed(1) + "%"; }

// ---------- 音声を用意する ----------

async function decode(blob, name) {
  status("音声を読み込んでいます…");
  const buf = await blob.arrayBuffer();
  const ctx = new (window.AudioContext || window.webkitAudioContext)({ sampleRate: SR });
  const decoded = await ctx.decodeAudioData(buf);
  ctx.close();
  const n = decoded.length, ch = decoded.numberOfChannels;
  const mono = new Float32Array(n);
  for (let c = 0; c < ch; c++) {
    const d = decoded.getChannelData(c);
    for (let i = 0; i < n; i++) mono[i] += d[i] / ch;
  }
  audio = mono;
  audioName = name;
  const p = $("player");
  p.src = URL.createObjectURL(blob);
  p.hidden = false;
  $("audioInfo").textContent = `${name} / 長さ ${fmt(n / SR)}`;
  $("startBtn").disabled = false;
  status("");
}

$("fileInput").addEventListener("change", (e) => {
  const f = e.target.files[0];
  if (f) decode(f, f.name).catch((err) => status("音声を読み込めませんでした: " + err.message));
});

let rec = null, recChunks = [], recStart = 0, recTimer = 0;
$("recBtn").addEventListener("click", async () => {
  if (rec && rec.state === "recording") { rec.stop(); return; }
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: false, noiseSuppression: false } });
    rec = new MediaRecorder(stream);
    recChunks = [];
    rec.ondataavailable = (e) => e.data.size && recChunks.push(e.data);
    rec.onstop = () => {
      stream.getTracks().forEach((t) => t.stop());
      clearInterval(recTimer);
      releaseWake();
      $("recBtn").textContent = "● 録音を始める";
      const mime = rec.mimeType || "audio/webm";
      const blob = new Blob(recChunks, { type: mime });
      const stamp = new Date().toLocaleString("ja-JP").replace(/[\/: ]/g, "-");
      // 録った音声は端末に保存しておく(文字起こしに失敗しても音声が残るように)
      download(blob, `録音_${stamp}.${mime.includes("mp4") ? "m4a" : "webm"}`);
      decode(blob, "録音 " + stamp).catch((err) => status("録音を読み込めませんでした: " + err.message));
    };
    rec.start(1000);
    await keepAwake();
    recStart = Date.now();
    $("recBtn").textContent = "■ 録音を止める";
    recTimer = setInterval(() => { $("recTime").textContent = fmt((Date.now() - recStart) / 1000); }, 500);
  } catch (err) {
    status("マイクを使えませんでした: " + err.message);
  }
});

// ---------- 文字起こし ----------

async function pickDevice() {
  const v = $("device").value;
  if (v !== "auto") return v;
  try {
    if (navigator.gpu && await navigator.gpu.requestAdapter()) return "webgpu";
  } catch (_) {}
  return "wasm";
}

function confirmStart() {
  const dur = audio.length / SR;
  const extra = [];
  if (isTablet) extra.push("この端末はタブレット・スマホのようです。処理にとても時間がかかるか、途中で止まることがあります。PCでの処理をおすすめします。");
  if (dur > LONG_AUDIO_S) extra.push(`音声が ${fmt(dur)} と長いため、時間がかかります。`);
  $("confirmExtra").textContent = extra.join(" ");
  return new Promise((resolve) => {
    const d = $("confirm");
    d.onclose = () => resolve(d.returnValue === "ok");
    d.returnValue = "";
    d.showModal();
  });
}

function call(msg, transfer) {
  return new Promise((resolve, reject) => {
    worker.onmessage = (e) => {
      const m = e.data;
      if (m.type === "load") {
        status(`モデルを読み込んでいます(初回のみ): ${m.file} ${(m.loaded / 1e6).toFixed(0)} / ${(m.total / 1e6).toFixed(0)} MB`);
        bar(m.loaded / m.total);
      } else if (m.type === "error") reject(new Error(m.message));
      else resolve(m);
    };
    worker.postMessage(msg, transfer || []);
  });
}

$("startBtn").addEventListener("click", async () => {
  if (!audio) return;
  if (!(await confirmStart())) return;
  $("startBtn").disabled = true;
  $("stopBtn").disabled = false;
  stopping = false;
  await keepAwake();
  const model = $("model").value;
  let device = await pickDevice();
  worker = worker || new Worker("worker.js", { type: "module" });
  try {
    status("準備しています…");
    try {
      await call({ type: "load", model, device });
    } catch (err) {
      if (device !== "webgpu") throw err;
      device = "wasm"; // GPUで動かないときはCPUでやり直す
      status("GPUで動かなかったため、CPUで動かします…");
      await call({ type: "load", model, device });
    }
    const total = Math.ceil(audio.length / (SR * CHUNK_S));
    const dur = audio.length / SR;
    const lines = [];
    $("out").value = "";
    bar(0);
    const t0 = performance.now();
    for (let i = 0; i < total && !stopping; i++) {
      const part = audio.slice(i * SR * CHUNK_S, (i + 1) * SR * CHUNK_S);
      const r = await call({ type: "chunk", index: i, audio: part }, [part.buffer]);
      if (r.text) lines.push(`[${fmt(i * CHUNK_S)}] ${r.text}`);
      $("out").value = lines.join("\n");
      const el = (performance.now() - t0) / 1000;
      const done = (i + 1) / total;
      bar(done);
      status(`${device === "webgpu" ? "GPU" : "CPU"} で処理中 ${i + 1}/${total}(${fmt(Math.min(dur, (i + 1) * CHUNK_S))} / ${fmt(dur)})経過 ${fmt(el)} 残り約 ${fmt(el / done - el)}`);
    }
    const el = (performance.now() - t0) / 1000;
    const doneAudio = stopping ? Math.min(dur, lines.length * CHUNK_S) : dur;
    status(`${stopping ? "止めました" : "終わりました"}。音声 ${fmt(doneAudio)} を ${fmt(el)} で処理(${(doneAudio / el).toFixed(2)} 倍速、${device === "webgpu" ? "GPU" : "CPU"})`);
    if (!stopping) addBench({ device, model, audioSec: dur, sec: el });
  } catch (err) {
    status("文字起こしに失敗しました: " + err.message);
  } finally {
    $("startBtn").disabled = false;
    $("stopBtn").disabled = true;
    releaseWake();
  }
});

$("stopBtn").addEventListener("click", () => { stopping = true; status("今の区切りが終わったら止めます…"); });

// ---------- スリープさせない ----------

async function keepAwake() {
  try { if ("wakeLock" in navigator && !wakeLock) wakeLock = await navigator.wakeLock.request("screen"); } catch (_) {}
}
function releaseWake() { if (wakeLock) { wakeLock.release(); wakeLock = null; } }

// ---------- 保存 ----------

function download(blob, name) {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 10000);
}
const base = () => (audioName || "議事録").replace(/\.[^.]+$/, "");
$("saveTxt").onclick = () => download(new Blob([$("out").value], { type: "text/plain" }), base() + "_文字起こし.txt");
$("saveMd").onclick = () => download(new Blob([`# ${base()} 文字起こし\n\n` + $("out").value.split("\n").join("  \n")], { type: "text/markdown" }), base() + "_文字起こし.md");
$("copyBtn").onclick = () => navigator.clipboard.writeText($("out").value);

// ---------- 速さの記録(この端末の中だけ) ----------

const BENCH_KEY = "gijiroku-bench";
const benchRows = () => JSON.parse(localStorage.getItem(BENCH_KEY) || "[]");
function drawBench() {
  $("bench").tBodies[0].innerHTML = benchRows().map((r) =>
    `<tr><td>${r.at}</td><td>${r.ua}</td><td>${r.device === "webgpu" ? "GPU" : "CPU"}</td><td>${r.model.split("/").pop()}</td><td>${fmt(r.audioSec)}</td><td>${fmt(r.sec)}</td><td>${(r.audioSec / r.sec).toFixed(2)}</td></tr>`).join("");
}
function addBench(r) {
  const ua = isTablet ? "タブレット" : "PC";
  const rows = benchRows();
  rows.unshift({ ...r, at: new Date().toLocaleString("ja-JP"), ua: `${ua} (${navigator.hardwareConcurrency || "?"}コア)` });
  localStorage.setItem(BENCH_KEY, JSON.stringify(rows.slice(0, 50)));
  drawBench();
}
$("copyBench").onclick = () => navigator.clipboard.writeText(
  benchRows().map((r) => [r.at, r.ua, r.device, r.model, fmt(r.audioSec), fmt(r.sec), (r.audioSec / r.sec).toFixed(2)].join("\t")).join("\n"));
$("clearBench").onclick = () => { localStorage.removeItem(BENCH_KEY); drawBench(); };
drawBench();
