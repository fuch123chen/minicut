// AI 功能：人像摳圖（MediaPipe 自拍分割）與自動字幕（Whisper，於 Web Worker 執行）
import { store } from './state.js';

const MP_VER = '0.10.14';
const MP_BASE = `https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@${MP_VER}`;
const SEG_MODEL = 'https://storage.googleapis.com/mediapipe-models/image_segmenter/selfie_segmenter/float16/latest/selfie_segmenter.tflite';

let segPromise = null, segmenter = null, segError = null;
const maskCanvas = document.createElement('canvas');
const maskCtx = maskCanvas.getContext('2d');

export function segStatus() { return segmenter ? 'ready' : segError ? 'error' : segPromise ? 'loading' : 'idle'; }

export function loadSegmenter() {
  if (segPromise) return segPromise;
  store.emit('ai-status', '正在下載人像分割模型…');
  segPromise = (async () => {
    const vision = await import(`${MP_BASE}/vision_bundle.mjs`);
    const fileset = await vision.FilesetResolver.forVisionTasks(`${MP_BASE}/wasm`);
    const make = delegate => vision.ImageSegmenter.createFromOptions(fileset, {
      baseOptions: { modelAssetPath: SEG_MODEL, delegate },
      runningMode: 'IMAGE', outputCategoryMask: false, outputConfidenceMasks: true,
    });
    try { segmenter = await make('GPU'); } catch { segmenter = await make('CPU'); }
    store.emit('ai-status', '人像分割模型已就緒');
    store.emit('ai-ready');
    return segmenter;
  })().catch(err => {
    segError = err;
    console.error(err);
    store.emit('ai-status', '人像分割模型載入失敗：' + err.message);
    throw err;
  });
  return segPromise;
}

// 傳入一張（已縮小的）畫面，回傳 alpha 遮罩 canvas；模型未就緒時回傳 null
export function personMask(source) {
  if (!segmenter) { loadSegmenter().catch(() => {}); return null; }
  let ok = false;
  try {
    segmenter.segment(source, result => {
      const m = result.confidenceMasks?.[0];
      if (!m) return;
      const w = m.width, h = m.height, data = m.getAsFloat32Array();
      if (maskCanvas.width !== w || maskCanvas.height !== h) { maskCanvas.width = w; maskCanvas.height = h; }
      const img = maskCtx.createImageData(w, h);
      for (let i = 0; i < data.length; i++) {
        const a = Math.min(1, Math.max(0, (data[i] - 0.3) / 0.4));   // 柔化邊緣
        img.data[i * 4 + 3] = a * 255;
      }
      maskCtx.putImageData(img, 0, 0);
      ok = true;
    });
  } catch (e) { console.warn('segment failed', e); }
  return ok ? maskCanvas : null;
}

// ---------- 自動字幕 ----------
let worker = null;
export const ASR_MODELS = [
  ['Xenova/whisper-tiny', 'Tiny（約 40MB，最快）'],
  ['Xenova/whisper-base', 'Base（約 80MB）'],
  ['Xenova/whisper-small', 'Small（約 250MB，較準）'],
];

async function decodeTo16k(blob, from, to) {
  const ac = new AudioContext();
  let buf;
  try { buf = await ac.decodeAudioData(await blob.arrayBuffer()); }
  finally { ac.close(); }
  from = Math.max(0, from); to = Math.min(buf.duration, to);
  const len = Math.max(1, Math.ceil((to - from) * 16000));
  const off = new OfflineAudioContext(1, len, 16000);
  const src = off.createBufferSource();
  src.buffer = buf;
  src.connect(off.destination);
  src.start(0, from, to - from);
  const out = await off.startRendering();
  return out.getChannelData(0);
}

// 辨識單一片段的語音，回傳時間軸上的字幕段落 [{start, end, text}]
export async function transcribeClip(clip, { model, language, onStatus }) {
  const media = store.media.get(clip.mediaId);
  if (!media?.hasAudio) throw new Error('此片段沒有音訊');
  onStatus?.('解碼音訊中…');
  const span = clip.duration * clip.speed;
  const audio = await decodeTo16k(media.blob, clip.in, clip.in + span);
  worker ??= new Worker(new URL('./asr-worker.js', import.meta.url), { type: 'module' });
  const chunks = await new Promise((resolve, reject) => {
    worker.onmessage = e => {
      const d = e.data;
      if (d.type === 'progress') onStatus?.(d.text);
      else if (d.type === 'done') resolve(d.chunks);
      else if (d.type === 'error') reject(new Error(d.message));
    };
    worker.onerror = e => reject(new Error(e.message || '辨識 Worker 發生錯誤'));
    worker.postMessage({ audio, model, language }, [audio.buffer]);
  });
  const segs = [];
  for (const c of chunks) {
    const text = (c.text || '').trim();
    if (!text) continue;
    const [s, e] = c.timestamp;
    const st = clip.start + s / clip.speed;
    const en = clip.start + (e ?? s + 2) / clip.speed;
    segs.push({ start: st, end: Math.min(clip.start + clip.duration, Math.max(en, st + 0.3)), text });
  }
  return segs;
}
