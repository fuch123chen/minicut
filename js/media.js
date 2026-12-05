// 素材匯入：解析時長/尺寸、產生縮圖與音訊波形
import { store, uid, fmtTime } from './state.js';
import { saveMedia, deleteMedia } from './storage.js';

const once = (el, ev) => new Promise((res, rej) => {
  const ok = () => { cleanup(); res(); };
  const bad = () => { cleanup(); rej(new Error('無法解碼：' + ev)); };
  const cleanup = () => { el.removeEventListener(ev, ok); el.removeEventListener('error', bad); };
  el.addEventListener(ev, ok); el.addEventListener('error', bad);
});

// MediaRecorder 錄出的 webm 沒有時長資訊（Infinity），需跳到極遠處讓瀏覽器算出真實時長
async function realDuration(el) {
  if (Number.isFinite(el.duration) && el.duration > 0) return el.duration;
  el.currentTime = 1e9;
  await new Promise(r => {
    const check = () => { if (Number.isFinite(el.duration)) { el.removeEventListener('durationchange', check); r(); } };
    el.addEventListener('durationchange', check);
    setTimeout(r, 5000);
  });
  const d = el.duration;
  el.currentTime = 0;
  if (!Number.isFinite(d) || d <= 0) throw new Error('無法取得素材時長');
  return d;
}

function detectType(file) {
  if (file.type.startsWith('video/')) return 'video';
  if (file.type.startsWith('audio/')) return 'audio';
  if (file.type.startsWith('image/')) return 'image';
  const ext = file.name.split('.').pop().toLowerCase();
  if (['mp4', 'mov', 'webm', 'mkv', 'm4v'].includes(ext)) return 'video';
  if (['mp3', 'wav', 'aac', 'm4a', 'ogg', 'flac'].includes(ext)) return 'audio';
  if (['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp'].includes(ext)) return 'image';
  return null;
}

async function videoThumbs(url, duration, count = 6) {
  const v = document.createElement('video');
  v.muted = true; v.preload = 'auto'; v.src = url;
  await once(v, 'loadeddata');
  const h = 90, w = Math.round(h * (v.videoWidth / v.videoHeight || 16 / 9));
  const cv = document.createElement('canvas'); cv.width = w; cv.height = h;
  const ctx = cv.getContext('2d');
  const out = [];
  for (let i = 0; i < count; i++) {
    v.currentTime = Math.min(duration - 0.05, (duration * i) / count + 0.05);
    await once(v, 'seeked');
    ctx.drawImage(v, 0, 0, w, h);
    out.push(cv.toDataURL('image/jpeg', 0.6));
  }
  v.removeAttribute('src'); v.load();
  return out;
}

let decodeCtx;
async function waveform(blob) {
  try {
    decodeCtx ??= new OfflineAudioContext(1, 1, 44100);
    const buf = await decodeCtx.decodeAudioData(await blob.arrayBuffer());
    const N = Math.min(4000, Math.max(200, Math.round(buf.duration * 50)));
    const data = buf.getChannelData(0);
    const step = Math.floor(data.length / N) || 1;
    const peaks = new Array(N);
    let max = 0;
    for (let i = 0; i < N; i++) {
      let m = 0;
      for (let j = i * step, e = Math.min(data.length, j + step); j < e; j += 4) {
        const a = Math.abs(data[j]); if (a > m) m = a;
      }
      peaks[i] = m; if (m > max) max = m;
    }
    return peaks.map(p => +(p / (max || 1)).toFixed(3));
  } catch { return null; }
}

// 將波形峰值畫成圖片（時間軸背景用）
export function waveImage(peaks, color = 'rgba(255,255,255,.55)') {
  if (!peaks) return null;
  const w = Math.min(peaks.length, 4000), h = 60;
  const cv = document.createElement('canvas'); cv.width = w; cv.height = h;
  const ctx = cv.getContext('2d'); ctx.fillStyle = color;
  for (let i = 0; i < w; i++) {
    const p = peaks[Math.floor((i / w) * peaks.length)];
    const bh = Math.max(1, p * (h - 14));
    ctx.fillRect(i, h - 2 - bh, 1, bh);
  }
  return cv.toDataURL();
}

// 從 Blob 建立 media 執行期物件（用於重新載入）
export function hydrate(meta, blob) {
  const m = { ...meta, blob, url: URL.createObjectURL(blob) };
  if (m.peaks) m.waveUrl = waveImage(m.peaks);
  if (m.type === 'image') {
    m.img = new Image(); m.img.src = m.url;
  }
  return m;
}

export async function importFile(file) {
  const type = detectType(file);
  if (!type) throw new Error(`不支援的格式：${file.name}`);
  const id = uid('med');
  const url = URL.createObjectURL(file);
  const meta = { id, name: file.name, type, duration: 0, width: 0, height: 0, thumbs: [], peaks: null, hasAudio: false };

  if (type === 'video') {
    const v = document.createElement('video');
    v.preload = 'metadata'; v.muted = true; v.src = url;
    await once(v, 'loadedmetadata');
    meta.duration = await realDuration(v); meta.width = v.videoWidth; meta.height = v.videoHeight;
    meta.thumbs = await videoThumbs(url, meta.duration);
    meta.peaks = await waveform(file);
    meta.hasAudio = !!meta.peaks;
  } else if (type === 'audio') {
    const a = document.createElement('audio');
    a.preload = 'metadata'; a.src = url;
    await once(a, 'loadedmetadata');
    meta.duration = await realDuration(a);
    meta.peaks = await waveform(file);
    meta.hasAudio = true;
  } else {
    const img = new Image(); img.src = url;
    await img.decode();
    meta.width = img.naturalWidth; meta.height = img.naturalHeight;
    meta.duration = Infinity;
    const h = 90, w = Math.round(h * meta.width / meta.height);
    const cv = document.createElement('canvas'); cv.width = w; cv.height = h;
    cv.getContext('2d').drawImage(img, 0, 0, w, h);
    meta.thumbs = [cv.toDataURL('image/jpeg', 0.7)];
  }
  URL.revokeObjectURL(url);
  const blob = file instanceof Blob ? file : new Blob([file]);
  const media = hydrate(meta, blob);
  store.media.set(id, media);
  saveMedia(meta, blob).catch(console.error); // structured clone 可保存 Infinity
  return media;
}

export function removeMedia(id) {
  const m = store.media.get(id);
  if (!m) return;
  URL.revokeObjectURL(m.url);
  store.media.delete(id);
  deleteMedia(id).catch(console.error);
}

export function renderMediaGrid(grid, { onAdd, onDelete }) {
  grid.innerHTML = '';
  if (!store.media.size) {
    grid.innerHTML = '<div class="empty-hint">拖曳影片、音訊、圖片到此處<br>或點擊「匯入」</div>';
    return;
  }
  for (const m of store.media.values()) {
    const card = document.createElement('div');
    card.className = 'media-card';
    card.draggable = true;
    card.title = m.name;
    const icon = m.type === 'audio' ? '♪' : '';
    const thumb = m.thumbs?.[0];
    card.innerHTML = `
      <div class="thumb" style="${thumb ? `background-image:url(${thumb})` : ''}">${icon}</div>
      ${m.type !== 'image' ? `<span class="dur">${fmtTime(m.duration)}</span>` : ''}
      <button class="del" title="移除素材">✕</button>
      <button class="add" title="加入時間軸">+</button>
      <div class="meta">${escapeHtml(m.name)}</div>`;
    card.addEventListener('dragstart', e => {
      e.dataTransfer.setData('application/x-minicut-media', m.id);
      e.dataTransfer.effectAllowed = 'copy';
    });
    card.querySelector('.add').onclick = e => { e.stopPropagation(); onAdd(m); };
    card.querySelector('.del').onclick = e => { e.stopPropagation(); onDelete(m); };
    card.addEventListener('dblclick', () => onAdd(m));
    grid.appendChild(card);
  }
}

export function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
