// 文字起こしの作業者(Web Worker)。画面を固めないよう、ここでwhisperを動かす。
// 音声はこのWorkerに渡されるだけで、外には送らない。外に取りに行くのは
// 部品(transformers.js)とモデルのファイルだけ(初回のみ。以降はブラウザのキャッシュ)。
import { pipeline, env } from "https://cdn.jsdelivr.net/npm/@huggingface/transformers@4.3.2/dist/transformers.web.min.js";

env.allowLocalModels = false; // 試作ではモデルをHugging Faceから取る(本番は同じ場所に置く案)

let asr = null;
let loadedKey = "";

async function load(model, device) {
  const key = model + "|" + device;
  if (asr && loadedKey === key) return;
  if (asr && asr.dispose) await asr.dispose();
  const dtype = device === "webgpu"
    ? { encoder_model: "fp32", decoder_model_merged: "q4" }
    : { encoder_model: "q8", decoder_model_merged: "q8" };
  asr = await pipeline("automatic-speech-recognition", model, {
    device,
    dtype,
    progress_callback: (p) => {
      if (p.status === "progress" && p.total) {
        postMessage({ type: "load", file: p.file, loaded: p.loaded, total: p.total });
      }
    },
  });
  loadedKey = key;
}

self.onmessage = async (e) => {
  const m = e.data;
  try {
    if (m.type === "load") {
      const t0 = performance.now();
      await load(m.model, m.device);
      postMessage({ type: "ready", ms: performance.now() - t0 });
    } else if (m.type === "chunk") {
      const out = await asr(m.audio, { language: "japanese", task: "transcribe" });
      postMessage({ type: "chunk", index: m.index, text: (out.text || "").trim() });
    }
  } catch (err) {
    postMessage({ type: "error", message: String(err && err.message || err) });
  }
};
