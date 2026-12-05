// 編輯工具：定格、倒放、自動踩點、SRT 字幕匯入匯出
import { store, fmtTime } from './state.js';
import { importFile } from './media.js';

const wait = (el, ev) => new Promise(r => el.addEventListener(ev, r, { once: true }));

// ---------- 定格：擷取目前畫面為圖片素材 ----------
export async function captureFrame(clip, t) {
  const media = store.media.get(clip.mediaId);
  const v = document.createElement('video');
  v.muted = true; v.preload = 'auto'; v.src = media.url;
  await wait(v, 'loadeddata');
  v.currentTime = clip.in + (t - clip.start) * clip.speed;
  await wait(v, 'seeked');
  const cv = document.createElement('canvas');
  cv.width = v.videoWidth; cv.height = v.videoHeight;
  cv.getContext('2d').drawImage(v, 0, 0);
  const blob = await new Promise(r => cv.toBlob(r, 'image/png'));
  v.removeAttribute('src'); v.load();
  const base = media.name.replace(/\.[^.]+$/, '');
  return importFile(new File([blob], `${base} 定格 ${fmtTime(t)}.png`, { type: 'image/png' }));
}

// ---------- 倒放：逐幀反向擷取後重新錄製為新素材 ----------
export async function reverseClip(clip, onProgress) {
  const media = store.media.get(clip.mediaId);
  const span = clip.duration * clip.speed;
  if (span > 90) throw new Error('倒放目前限制片段長度 90 秒以內');
  const s0 = clip.in, s1 = clip.in + span;
  const fps = 30;
  const v = document.createElement('video');
  v.muted = true; v.preload = 'auto'; v.src = media.url;
  await wait(v, 'loadeddata');
  const k = Math.min(1, 1280 / Math.max(v.videoWidth, v.videoHeight));
  const w = Math.round(v.videoWidth * k / 2) * 2, h = Math.round(v.videoHeight * k / 2) * 2;
  const grab = document.createElement('canvas'); grab.width = w; grab.height = h;
  const g = grab.getContext('2d');
  const n = Math.max(1, Math.round(span * fps));
  const frames = [];
  for (let i = 0; i < n; i++) {
    v.currentTime = Math.max(s0, s1 - (i + 0.5) / fps);
    await wait(v, 'seeked');
    g.drawImage(v, 0, 0, w, h);
    frames.push(await new Promise(r => grab.toBlob(r, 'image/jpeg', 0.9)));   // 以 JPEG 暫存，節省記憶體
    onProgress?.(`擷取畫面 ${i + 1}/${n}`);
  }
  v.removeAttribute('src'); v.load();

  // 音訊反轉
  const ac = new AudioContext();
  let revBuf = null;
  if (media.hasAudio) {
    try {
      const buf = await ac.decodeAudioData(await media.blob.arrayBuffer());
      const a = Math.floor(s0 * buf.sampleRate), b = Math.min(buf.length, Math.floor(s1 * buf.sampleRate));
      revBuf = ac.createBuffer(buf.numberOfChannels, Math.max(1, b - a), buf.sampleRate);
      for (let c = 0; c < buf.numberOfChannels; c++) {
        const src = buf.getChannelData(c).subarray(a, b), dst = revBuf.getChannelData(c);
        for (let i = 0; i < src.length; i++) dst[i] = src[src.length - 1 - i];
      }
    } catch { revBuf = null; }
  }

  // 即時重新錄製
  const out = document.createElement('canvas'); out.width = w; out.height = h;
  const oc = out.getContext('2d');
  let next = createImageBitmap(frames[0]);
  const first = await next;
  oc.drawImage(first, 0, 0);
  next = Promise.resolve(first);
  const stream = out.captureStream(fps);
  let srcNode = null;
  if (revBuf) {
    const dest = ac.createMediaStreamDestination();
    srcNode = ac.createBufferSource(); srcNode.buffer = revBuf; srcNode.connect(dest);
    stream.addTrack(dest.stream.getAudioTracks()[0]);
  }
  const mime = ['video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus', 'video/webm'].find(m => MediaRecorder.isTypeSupported(m));
  const rec = new MediaRecorder(stream, { mimeType: mime, videoBitsPerSecond: 12e6 });
  const chunks = [];
  rec.ondataavailable = e => e.data.size && chunks.push(e.data);
  const stopped = new Promise(r => { rec.onstop = r; });
  rec.start(250);
  srcNode?.start();
  const t0 = performance.now();
  for (let i = 0; i < n; i++) {
    const bmp = await next;
    if (i + 1 < n) next = createImageBitmap(frames[i + 1]);   // 預先解碼下一幀
    const due = t0 + (i * 1000) / fps;
    const delay = due - performance.now();
    if (delay > 0) await new Promise(r => setTimeout(r, delay));
    oc.drawImage(bmp, 0, 0);
    bmp.close();
    if (i % 10 === 0) onProgress?.(`輸出倒放影片 ${Math.round((i / n) * 100)}%`);
  }
  await new Promise(r => setTimeout(r, 1000 / fps + 100));
  rec.stop();
  await stopped;
  ac.close();
  const base = media.name.replace(/\.[^.]+$/, '');
  return importFile(new File(chunks, `${base} 倒放.webm`, { type: 'video/webm' }));
}

// ---------- 自動踩點：以能量通量偵測節拍 ----------
export async function detectBeats(media) {
  const ac = new AudioContext();
  let buf;
  try { buf = await ac.decodeAudioData(await media.blob.arrayBuffer()); } finally { ac.close(); }
  const sr = buf.sampleRate, hop = 512, win = 1024;
  const ch = [...Array(buf.numberOfChannels)].map((_, i) => buf.getChannelData(i));
  const n = Math.floor((buf.length - win) / hop);
  const energy = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    let s = 0;
    for (let j = i * hop, e = j + win; j < e; j += 2) for (const c of ch) s += c[j] * c[j];
    energy[i] = Math.sqrt(s / (win / 2) / ch.length);
  }
  const flux = new Float32Array(n);
  for (let i = 1; i < n; i++) flux[i] = Math.max(0, energy[i] - energy[i - 1]);
  const W = Math.round((0.5 * sr) / hop), minGap = 0.28;
  const beats = [];
  let last = -1;
  for (let i = 1; i < n - 1; i++) {
    if (flux[i] <= flux[i - 1] || flux[i] < flux[i + 1]) continue;
    let m = 0, c = 0;
    for (let j = Math.max(0, i - W); j < Math.min(n, i + W); j++) { m += flux[j]; c++; }
    const t = (i * hop) / sr;
    if (flux[i] > (m / c) * 1.6 + 0.004 && t - last >= minGap) { beats.push(+t.toFixed(3)); last = t; }
  }
  return beats;
}

// ---------- SRT ----------
const srtTime = t => {
  const ms = Math.round(t * 1000);
  const p = (n, l = 2) => String(n).padStart(l, '0');
  return `${p(Math.floor(ms / 3600000))}:${p(Math.floor(ms / 60000) % 60)}:${p(Math.floor(ms / 1000) % 60)},${p(ms % 1000, 3)}`;
};
export function toSRT(textClips) {
  return textClips.sort((a, b) => a.start - b.start)
    .map((c, i) => `${i + 1}\n${srtTime(c.start)} --> ${srtTime(c.start + c.duration)}\n${c.text}\n`).join('\n');
}
export function parseSRT(str) {
  const toSec = s => { const m = s.trim().match(/(\d+):(\d+):(\d+)[,.](\d+)/); return m ? +m[1] * 3600 + +m[2] * 60 + +m[3] + +m[4] / 1000 : NaN; };
  const out = [];
  for (const block of str.replace(/\r/g, '').split(/\n\s*\n/)) {
    const lines = block.trim().split('\n');
    const i = lines.findIndex(l => l.includes('-->'));
    if (i < 0) continue;
    const [a, b] = lines[i].split('-->');
    const start = toSec(a), end = toSec(b);
    const text = lines.slice(i + 1).join('\n').trim();
    if (text && end > start) out.push({ start, end, text });
  }
  return out;
}
