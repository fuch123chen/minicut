// 進入點：組裝各模組、快捷鍵、預覽互動、自動儲存
import { store, makeClip, ASPECTS, fmtTime, MIN_CLIP, defaultFilter, clamp, newProject, valueAt, setProp } from './state.js';
import { importFile, renderMediaGrid, removeMedia, hydrate } from './media.js';
import { Player } from './player.js';
import { Timeline } from './timeline.js';
import { Inspector, ANIMS } from './inspector.js';
import { exportVideo, supportedFormats } from './exporter.js';
import * as db from './storage.js';
import { EFFECTS, TRANSITIONS, STICKERS } from './effects.js';
import { captureFrame, reverseClip, detectBeats, toSRT, parseSRT } from './tools.js';
import { ASR_MODELS, transcribeClip } from './ai.js';

const $ = s => document.querySelector(s);
const player = new Player($('#canvas'));
const timeline = new Timeline($('#tlScroll'), $('#tlContent'), {
  onDropMedia: (id, t, trackId) => addMediaClip(store.media.get(id), t, trackId),
  onSeek: t => seek(t),
});
const inspector = new Inspector($('#inspectorBody'), $('#inspectorTitle'), {
  onAspect: setAspect,
  reverse: c => toggleReverse(c),
  beats: c => runBeats(c),
});
let busy = false;   // 長時間工具執行中

function toast(msg, ms = 2200) {
  const t = $('#toast');
  t.textContent = msg; t.classList.remove('hidden');
  clearTimeout(toast._t); toast._t = setTimeout(() => t.classList.add('hidden'), ms);
}

function seek(t) {
  if (player.playing) player.pause();
  store.setTime(clamp(t, 0, Math.max(store.duration, 0)));
  player.refresh();
}

// ---------- 加入片段 ----------
function addMediaClip(media, start = store.time, trackId = null) {
  if (!media) return;
  const dur = media.type === 'image' ? 5 : media.duration;
  if (!trackId && media.type !== 'audio') {
    // 從素材庫「+」加入：接在主軌最後
    const main = store.project.tracks.find(t => t.main);
    start = Math.max(0, ...store.clipsOn(main.id).map(c => c.start + c.duration));
  }
  const clip = makeClip(media.type, { mediaId: media.id, start, duration: dur });
  store.commit(p => {
    p.clips.push(clip);
    if (trackId === 'new') clip.trackId = store.addTrack(p, media.type === 'audio' ? 'audio' : 'video', null).id;
    else if (!trackId && media.type !== 'audio') {
      // 主軌空閒則優先放主軌
      const main = p.tracks.find(t => t.main);
      store.place(p, clip, main.id);
    } else store.place(p, clip, trackId);
  });
  store.select(clip.id);
  // 第一個影片片段時自動匹配畫布比例
  if (store.project.clips.length === 1 && media.width && media.height) {
    const r = media.width / media.height;
    const best = Object.entries(ASPECTS).sort((a, b) => Math.abs(a[1][0] / a[1][1] - r) - Math.abs(b[1][0] / b[1][1] - r))[0][0];
    if (best !== store.project.aspect) setAspect(best, true);
  }
  player.refresh();
}

function addTextClip(preset) {
  const clip = makeClip('text', { start: store.time, duration: 3, ...preset.style, text: preset.text });
  store.commit(p => { p.clips.push(clip); store.place(p, clip, null); });
  store.select(clip.id);
  player.refresh();
}

function addOverlayClip(type, fields) {
  const clip = makeClip(type, { start: store.time, duration: 3, ...fields });
  store.commit(p => { p.clips.push(clip); store.place(p, clip, null); });
  store.select(clip.id);
  player.refresh();
}

// ---------- 進階工具 ----------
async function withBusy(label, fn) {
  if (busy) return toast('另一個工作正在進行中');
  busy = true;
  if (player.playing) player.pause();
  try { return await fn(msg => toast(`${label}：${msg}`, 60000)); }
  catch (err) { console.error(err); toast(`${label}失敗：${err.message}`, 4000); }
  finally { busy = false; }
}

function freezeFrame() {
  const t = store.time;
  const c = store.selected?.type === 'video' ? store.selected
    : store.project.clips.find(x => x.type === 'video' && t >= x.start && t < x.start + x.duration && store.track(x.trackId)?.main)
    ?? store.project.clips.find(x => x.type === 'video' && t >= x.start && t < x.start + x.duration);
  if (!c) return toast('請將播放頭移到影片片段上');
  withBusy('定格', async () => {
    const media = await captureFrame(c, t);
    refreshMediaGrid();
    const FREEZE = 3;
    store.commit(p => {
      const cl = p.clips.find(x => x.id === c.id);
      const left = t - cl.start;
      // 後移同軌道上之後的片段
      for (const x of p.clips) if (x.trackId === cl.trackId && x.start >= t - 1e-6 && x.id !== cl.id) x.start += FREEZE;
      if (left > MIN_CLIP && cl.duration - left > MIN_CLIP) {
        const right = structuredClone(cl);
        right.id = 'clip_' + Math.random().toString(36).slice(2, 10);
        right.start = t + FREEZE; right.duration = cl.duration - left; right.in = cl.in + left * cl.speed;
        right.transition = null; right.keyframes = {}; right.animIn = { type: 'none', dur: 0.5 };
        cl.duration = left; cl.animOut = { type: 'none', dur: 0.5 };
        p.clips.push(right);
      }
      const fr = makeClip('image', { mediaId: media.id, start: t, duration: FREEZE, trackId: cl.trackId,
        x: cl.x, y: cl.y, scale: cl.scale, rotation: cl.rotation, filter: { ...cl.filter }, crop: { ...cl.crop } });
      p.clips.push(fr);
    });
    toast('已插入定格畫面');
    player.refresh();
  });
}

function toggleReverse(c) {
  if (!c || c.type !== 'video') return toast('請先選取影片片段');
  if (c.reversedFrom) {
    store.commit(p => { const x = p.clips.find(y => y.id === c.id); Object.assign(x, x.reversedFrom); x.reversedFrom = null; });
    return toast('已取消倒放');
  }
  withBusy('倒放', async report => {
    const media = await reverseClip(c, report);
    refreshMediaGrid();
    store.commit(p => {
      const x = p.clips.find(y => y.id === c.id);
      if (!x) return;
      x.reversedFrom = { mediaId: x.mediaId, in: x.in, duration: x.duration };
      x.mediaId = media.id; x.in = 0;
      x.duration = Math.min(x.duration, media.duration / x.speed);
      x.keyframes = {};
    });
    toast('倒放完成');
    player.refresh();
  });
}

function runBeats(c) {
  c ??= store.selected;
  if (!c || (c.type !== 'audio' && c.type !== 'video')) return toast('請先選取音訊或影片片段');
  const media = store.media.get(c.mediaId);
  if (!media?.hasAudio) return toast('此片段沒有音訊');
  withBusy('踩點', async report => {
    report('分析中…');
    const beats = await detectBeats(media);
    store.commit(p => { p.clips.filter(x => x.mediaId === c.mediaId).forEach(x => { x.beats = beats; }); });
    toast(`找到 ${beats.length} 個節拍點`);
  });
}

function addMarker() {
  const t = +store.time.toFixed(3);
  store.commit(p => {
    const near = p.markers.find(m => Math.abs(m - t) < 0.05);
    p.markers = near != null ? p.markers.filter(m => m !== near) : [...p.markers, t].sort((a, b) => a - b);
  });
}

function setAspect(aspect, merge = false) {
  const [w, h] = ASPECTS[aspect];
  const fn = p => { p.aspect = aspect; p.width = w; p.height = h; };
  if (merge) { store.live(fn); } else store.commit(fn);
  $('#aspectSel').value = aspect;
  player.resize();
  layoutCanvas();
}

// ---------- 編輯操作 ----------
function splitAtPlayhead() {
  const t = store.time;
  const sel = store.selected;
  let targets = sel ? [sel] : store.project.clips;
  targets = targets.filter(c => t > c.start + MIN_CLIP / 2 && t < c.start + c.duration - MIN_CLIP / 2);
  if (!targets.length) return toast('播放頭需位於片段內才能分割');
  store.commit(p => {
    for (const c0 of targets) {
      const c = p.clips.find(x => x.id === c0.id);
      const left = t - c.start;
      const right = structuredClone(c);
      right.id = 'clip_' + Math.random().toString(36).slice(2, 10);
      right.start = t;
      right.duration = c.duration - left;
      right.in = c.type === 'video' || c.type === 'audio' ? c.in + left * c.speed : 0;
      right.fadeIn = 0; right.animIn = { type: 'none', dur: 0.5 };
      right.transition = null;
      c.duration = left; c.fadeOut = 0; c.animOut = { type: 'none', dur: 0.5 };
      // 關鍵幀分配到兩段
      for (const [prop, keys] of Object.entries(c.keyframes || {})) {
        const v = valueAt({ ...c, duration: left + right.duration }, prop, left);
        const L = keys.filter(k => k.t <= left);
        const R = keys.filter(k => k.t >= left).map(k => ({ t: k.t - left, v: k.v }));
        if (!L.length || L[L.length - 1].t < left - 1e-3) L.push({ t: left, v });
        if (!R.length || R[0].t > 1e-3) R.unshift({ t: 0, v });
        c.keyframes[prop] = L; right.keyframes[prop] = R;
      }
      p.clips.push(right);
    }
  });
  player.refresh();
}

function deleteSelected() {
  const id = store.selection;
  if (!id) return;
  store.commit(p => { p.clips = p.clips.filter(c => c.id !== id); });
  store.select(null);
  player.refresh();
}

function duplicateSelected() {
  const c = store.selected;
  if (!c) return;
  const copy = structuredClone(c);
  copy.id = 'clip_' + Math.random().toString(36).slice(2, 10);
  copy.start = c.start + c.duration;
  store.commit(p => { p.clips.push(copy); store.place(p, copy, c.trackId); });
  store.select(copy.id);
  player.refresh();
}

// ---------- UI 同步 ----------
function updateTransport() {
  $('#tcNow').textContent = fmtTime(store.time, true);
  $('#tcTotal').textContent = fmtTime(store.duration, true);
  $('#btnUndo').disabled = !store.undoStack.length;
  $('#btnRedo').disabled = !store.redoStack.length;
}

store.on('time', () => {
  $('#tcNow').textContent = fmtTime(store.time, true);
  timeline.updatePlayhead();
  updateSelBox();
});
store.on('playstate', playing => {
  $('#btnPlay').textContent = playing ? '❚❚' : '▶';
  store.playingFollow = playing;
});
store.on('selection', () => { timeline.render(); updateSelBox(); });
store.on('change', d => {
  timeline.render();
  updateTransport();
  $('#projectName').value = store.project.name;
  $('#aspectSel').value = store.project.aspect;
  $('#magnetToggle').checked = store.project.magnet;
  if (d?.restore) { player.resize(); layoutCanvas(); }
  player.refresh();
  updateSelBox();
  scheduleSave();
});
store.on('zoom', pps => { $('#zoom').value = pps; });

// ---------- 預覽畫布尺寸與選取框 ----------
function layoutCanvas() {
  const stage = $('#stage');
  const pad = 24;
  const sw = stage.clientWidth - pad, sh = stage.clientHeight - pad;
  const { width: W, height: H } = store.project;
  const s = Math.min(sw / W, sh / H);
  const wrap = $('#canvasWrap');
  wrap.style.width = Math.max(10, W * s) + 'px';
  wrap.style.height = Math.max(10, H * s) + 'px';
  updateSelBox();
}
new ResizeObserver(layoutCanvas).observe($('#stage'));

function viewScale() { return $('#canvasWrap').clientWidth / store.project.width; }

function updateSelBox() {
  const box = $('#selBox');
  const id = store.selection;
  // 依目前時間判斷是否可見
  requestAnimationFrame(() => {
    const b = id && player.bounds.get(id);
    const clip = id && store.clip(id);
    if (!b || !clip || store.time < clip.start || store.time >= clip.start + clip.duration) { box.classList.add('hidden'); return; }
    const k = viewScale();
    box.classList.remove('hidden');
    box.style.width = b.w * k + 'px';
    box.style.height = b.h * k + 'px';
    box.style.left = (b.cx - b.w / 2) * k + 'px';
    box.style.top = (b.cy - b.h / 2) * k + 'px';
    box.style.transform = `rotate(${b.rot}rad)`;
  });
}

// 在預覽上拖曳移動 / 縮放
const canvasWrap = $('#canvasWrap');
canvasWrap.addEventListener('pointerdown', e => {
  if (e.button !== 0) return;
  const r = canvasWrap.getBoundingClientRect();
  const k = viewScale();
  const px = (e.clientX - r.left) / k, py = (e.clientY - r.top) / k;
  const isHandle = e.target.classList.contains('sel-handle');
  const id = isHandle ? store.selection : player.hitTest(px, py);
  store.select(id);
  if (!id) return;
  e.preventDefault();
  const c = store.clip(id);
  const b = player.bounds.get(id);
  const local = clamp(store.time - c.start, 0, c.duration);
  const o = { x: valueAt(c, 'x', local), y: valueAt(c, 'y', local), scale: valueAt(c, 'scale', local) };
  const d0 = b ? Math.hypot(px - b.cx, py - b.cy) : 1;
  const move = ev => {
    const qx = (ev.clientX - r.left) / k, qy = (ev.clientY - r.top) / k;
    store.beginEdit();
    store.live(p => {
      const cc = p.clips.find(x => x.id === id);
      if (isHandle) {
        setProp(cc, 'scale', clamp(o.scale * Math.hypot(qx - b.cx, qy - b.cy) / (d0 || 1), 0.05, 5), local);
      } else {
        let nx = o.x + qx - px, ny = o.y + qy - py;
        // 對齊畫面中心
        if (Math.abs(nx) < 12 / k * 0.5) nx = 0;
        if (Math.abs(ny) < 12 / k * 0.5) ny = 0;
        setProp(cc, 'x', Math.round(nx), local);
        setProp(cc, 'y', Math.round(ny), local);
      }
    }, 'preview');
  };
  const up = () => {
    window.removeEventListener('pointermove', move);
    window.removeEventListener('pointerup', up);
    store.endEdit('preview');
  };
  window.addEventListener('pointermove', move);
  window.addEventListener('pointerup', up);
});
canvasWrap.addEventListener('wheel', e => {
  const c = store.selected;
  if (!c || c.type === 'audio') return;
  e.preventDefault();
  store.beginEdit();
  store.live(p => {
    const cc = p.clips.find(x => x.id === c.id);
    const local = clamp(store.time - cc.start, 0, cc.duration);
    setProp(cc, 'scale', clamp(valueAt(cc, 'scale', local) * (e.deltaY < 0 ? 1.05 : 1 / 1.05), 0.05, 5), local);
  }, 'preview');
  clearTimeout(canvasWrap._t);
  canvasWrap._t = setTimeout(() => store.endEdit('preview'), 400);
}, { passive: false });

// ---------- 素材匯入 ----------
async function importFiles(files) {
  const list = [...files];
  if (!list.length) return;
  toast(`匯入 ${list.length} 個檔案中…`, 10000);
  let ok = 0;
  for (const f of list) {
    try { await importFile(f); ok++; } catch (err) { console.error(err); toast(err.message); }
    refreshMediaGrid();
  }
  if (ok) toast(`已匯入 ${ok} 個素材`);
}
function refreshMediaGrid() {
  renderMediaGrid($('#mediaGrid'), {
    onAdd: m => addMediaClip(m),
    onDelete: m => {
      const used = store.project.clips.some(c => c.mediaId === m.id);
      if (used) store.commit(p => { p.clips = p.clips.filter(c => c.mediaId !== m.id); });
      removeMedia(m.id);
      refreshMediaGrid();
      timeline.render();
      player.refresh();
    },
  });
}
$('#fileInput').addEventListener('change', e => { importFiles(e.target.files); e.target.value = ''; });

// 拖檔案到視窗
let dragDepth = 0;
const isFileDrag = e => e.dataTransfer?.types.includes('Files');
window.addEventListener('dragenter', e => { if (isFileDrag(e)) { dragDepth++; $('#dropOverlay').classList.remove('hidden'); } });
window.addEventListener('dragleave', e => { if (isFileDrag(e) && --dragDepth <= 0) { dragDepth = 0; $('#dropOverlay').classList.add('hidden'); } });
window.addEventListener('dragover', e => { if (isFileDrag(e)) e.preventDefault(); });
window.addEventListener('drop', e => {
  if (!isFileDrag(e)) return;
  e.preventDefault(); dragDepth = 0;
  $('#dropOverlay').classList.add('hidden');
  importFiles(e.dataTransfer.files);
});

// ---------- 左側分頁與預設 ----------
document.querySelectorAll('.rail-btn').forEach(b => b.onclick = () => {
  document.querySelectorAll('.rail-btn').forEach(x => x.classList.toggle('active', x === b));
  document.querySelectorAll('.tab-page').forEach(p => p.classList.toggle('active', p.dataset.page === b.dataset.tab));
});

const TEXT_PRESETS = [
  { name: '預設', text: '預設文字', style: {} },
  { name: '大標題', text: '大標題', style: { size: 160, weight: 900, strokeWidth: 6, strokeColor: '#000000' } },
  { name: '字幕', text: '在這裡輸入字幕', style: { size: 64, weight: 500, y: 400, shadow: 8 } },
  { name: '黃色描邊', text: '重點標示', style: { size: 120, color: '#ffe14d', strokeWidth: 8, strokeColor: '#1a1a1a' } },
  { name: '底框標籤', text: '標籤文字', style: { size: 72, color: '#111111', bgColor: '#ffffff', bgOpacity: 0.9 } },
  { name: '霓虹', text: 'NEON', style: { size: 150, color: '#7df9ff', shadow: 40, font: 'Impact', weight: 400 } },
  { name: '復古', text: '復古風格', style: { size: 110, color: '#f4d6a0', font: 'Georgia', italic: true, strokeWidth: 3, strokeColor: '#6b3a1e' } },
  { name: '粉紅氣泡', text: '可愛', style: { size: 120, color: '#ffffff', strokeWidth: 10, strokeColor: '#ff5fa2' } },
];
const tp = $('#textPresets');
for (const p of TEXT_PRESETS) {
  const d = document.createElement('div');
  d.className = 'preset';
  const s = { color: '#fff', ...p.style };
  const stroke = s.strokeWidth ? `-webkit-text-stroke:${Math.min(2, s.strokeWidth / 3)}px ${s.strokeColor};` : '';
  const bg = s.bgOpacity ? `background:${s.bgColor};padding:0 6px;border-radius:3px;` : '';
  const glow = s.shadow ? `text-shadow:0 0 ${s.shadow / 4}px ${s.color};` : '';
  d.innerHTML = `<div><span style="font:${s.italic ? 'italic ' : ''}${s.weight ?? 700} 20px '${s.font ?? 'Microsoft JhengHei'}';color:${s.color};${stroke}${bg}${glow}">${p.text.slice(0, 6)}</span><small>${p.name}</small></div>`;
  d.title = '點擊在播放頭位置加入';
  d.onclick = () => addTextClip(p);
  tp.appendChild(d);
}

const FILTER_PRESETS = [
  ['原圖', {}], ['黑白', { grayscale: 100, contrast: 115 }], ['懷舊', { sepia: 60, contrast: 110, brightness: 95 }],
  ['冷調', { hue: -12, saturate: 110, brightness: 103 }], ['暖陽', { hue: 12, saturate: 125, brightness: 105 }],
  ['高飽和', { saturate: 180, contrast: 110 }], ['低飽和', { saturate: 45, contrast: 95, brightness: 108 }],
  ['電影感', { contrast: 125, saturate: 85, brightness: 92 }], ['夢幻', { blur: 1, brightness: 112, saturate: 130 }],
  ['反差', { contrast: 170, brightness: 95 }],
];
const fp = $('#filterPresets');
for (const [name, f] of FILTER_PRESETS) {
  const d = document.createElement('div');
  d.className = 'preset filter';
  const full = { ...defaultFilter(), ...f };
  const css = `brightness(${full.brightness}%) contrast(${full.contrast}%) saturate(${full.saturate}%) hue-rotate(${full.hue}deg) sepia(${full.sepia}%) grayscale(${full.grayscale}%)`;
  d.innerHTML = `<div class="swatch" style="filter:${css}"></div><small>${name}</small>`;
  d.onclick = () => {
    const c = store.selected;
    if (!c || c.type === 'audio') return toast('請先選取畫面片段');
    store.commit(p => { p.clips.find(x => x.id === c.id).filter = { ...defaultFilter(), ...f }; });
    toast(`已套用濾鏡：${name}`);
  };
  fp.appendChild(d);
}

const ap = $('#animPresets');
for (const [key, label] of [['animIn', '入場'], ['animOut', '出場']]) {
  const h = document.createElement('h4'); h.textContent = label; ap.appendChild(h);
  const row = document.createElement('div'); row.className = 'anim-row';
  for (const [k, name] of ANIMS) {
    const chip = document.createElement('span');
    chip.className = 'chip'; chip.textContent = name;
    chip.onclick = () => {
      const c = store.selected;
      if (!c || c.type === 'audio') return toast('請先選取畫面片段');
      store.commit(p => { const cc = p.clips.find(x => x.id === c.id); cc[key] = { type: k, dur: Math.min(cc[key].dur || 0.5, cc.duration / 2) }; });
      seek(key === 'animIn' ? c.start : Math.max(c.start, c.start + c.duration - (c[key].dur || 0.5) - 0.01));
      player.play();
    };
    row.appendChild(chip);
  }
  ap.appendChild(row);
}

// 貼紙
for (const e of STICKERS) {
  const d = document.createElement('span');
  d.className = 'sticker-cell'; d.textContent = e; d.title = '加入貼紙';
  d.onclick = () => addOverlayClip('sticker', { emoji: e, y: -store.project.height * 0.2 });
  $('#stickerGrid').appendChild(d);
}
// 特效
const FX_ICON = { vignette: '◎', grain: '░', glitch: '▚', rgb: '◫', shake: '≋', flash: '✺', vhs: '▤', letterbox: '▭', pulse: '♥', oldfilm: '🎞' };
for (const [k, name] of EFFECTS) {
  const d = document.createElement('div');
  d.className = 'preset';
  d.innerHTML = `<div><div class="fx-icon">${FX_ICON[k] ?? '✦'}</div><small>${name}</small></div>`;
  d.onclick = () => addOverlayClip('effect', { effect: k, duration: Math.max(1, Math.min(5, store.duration - store.time || 3)) });
  $('#effectPresets').appendChild(d);
}
// 轉場
const TR_ICON = { dissolve: '◐', fadeBlack: '●', fadeWhite: '○', wipeLeft: '◧', wipeUp: '⬓', push: '⇤', zoom: '⊕', circle: '◯', blur: '◌' };
for (const [k, name] of TRANSITIONS) {
  const d = document.createElement('div');
  d.className = 'preset';
  d.innerHTML = `<div><div class="fx-icon">${TR_ICON[k] ?? '⧓'}</div><small>${name}</small></div>`;
  d.onclick = () => {
    const c = store.selected;
    const prev = c && store.clipsOn(c.trackId).find(x => Math.abs(x.start + x.duration - c.start) < 1e-3);
    if (!c || !prev || (c.type !== 'video' && c.type !== 'image')) return toast('請選取一個前方緊鄰其他片段的影片/圖片片段');
    store.commit(p => { p.clips.find(x => x.id === c.id).transition = { type: k, dur: c.transition?.dur ?? 0.8 }; });
    store.emit('open-tab', 'transition');
    seek(Math.max(0, c.start - 0.8));
    player.play();
  };
  $('#transPresets').appendChild(d);
}

// ---------- 智能字幕 ----------
for (const [id, name] of ASR_MODELS) $('#asrModel').append(new Option(name, id));
$('#btnAsr').onclick = () => {
  const scope = $('#asrScope').value;
  const clips = scope === 'selected'
    ? [store.selected].filter(Boolean)
    : store.project.clips.filter(c => (c.type === 'video' || c.type === 'audio') && store.media.get(c.mediaId)?.hasAudio);
  const usable = clips.filter(c => (c.type === 'video' || c.type === 'audio') && store.media.get(c.mediaId)?.hasAudio);
  if (!usable.length) return toast(scope === 'selected' ? '請先選取含有聲音的影片或音訊片段' : '時間軸上沒有含聲音的片段');
  const status = t => { $('#asrStatus').textContent = t; };
  $('#btnAsr').disabled = true;
  withBusy('字幕', async () => {
    const segs = [];
    for (const [i, c] of usable.entries()) {
      const part = await transcribeClip(c, {
        model: $('#asrModel').value, language: $('#asrLang').value,
        onStatus: t => status(`(${i + 1}/${usable.length}) ${t}`),
      });
      segs.push(...part);
    }
    if (!segs.length) { status('沒有辨識到語音'); return; }
    addCaptionClips(segs);
    status(`完成：產生 ${segs.length} 段字幕`);
    toast(`已產生 ${segs.length} 段字幕`);
  }).finally(() => { $('#btnAsr').disabled = false; });
};

function addCaptionClips(segs) {
  const { height: H } = store.project;
  store.commit(p => {
    const tr = store.addTrack(p, 'text', null);
    for (const s of segs) {
      p.clips.push(makeClip('text', {
        trackId: tr.id, start: s.start, duration: Math.max(MIN_CLIP, s.end - s.start), text: s.text,
        size: Math.round(H * 0.055), weight: 600, y: Math.round(H * 0.36), strokeWidth: 3, strokeColor: '#000000', shadow: 6,
      }));
    }
    // 修正重疊
    const list = p.clips.filter(c => c.trackId === tr.id).sort((a, b) => a.start - b.start);
    for (let i = 1; i < list.length; i++) {
      const a = list[i - 1];
      if (a.start + a.duration > list[i].start) a.duration = Math.max(MIN_CLIP, list[i].start - a.start);
    }
  });
}

$('#srtInput').addEventListener('change', async e => {
  const f = e.target.files[0];
  e.target.value = '';
  if (!f) return;
  const segs = parseSRT(await f.text());
  if (!segs.length) return toast('字幕檔中沒有可用的內容');
  addCaptionClips(segs);
  toast(`已匯入 ${segs.length} 段字幕`);
});
$('#btnSrtExport').onclick = () => {
  const texts = store.project.clips.filter(c => c.type === 'text');
  if (!texts.length) return toast('時間軸上沒有文字');
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([toSRT(texts)], { type: 'text/plain' }));
  a.download = `${store.project.name}.srt`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 10000);
};

// ---------- 按鈕 ----------
$('#btnFreeze').onclick = freezeFrame;
$('#btnReverse').onclick = () => toggleReverse(store.selected);
$('#btnMarker').onclick = addMarker;
$('#btnBeats').onclick = () => runBeats();
$('#magnetToggle').onchange = e => store.commit(p => { p.magnet = e.target.checked; });
$('#btnPlay').onclick = () => player.toggle();
$('#btnPrev').onclick = () => seek(store.time - 1 / 30);
$('#btnNext').onclick = () => seek(store.time + 1 / 30);
$('#btnUndo').onclick = () => store.undo();
$('#btnRedo').onclick = () => store.redo();
$('#btnSplit').onclick = splitAtPlayhead;
$('#btnDelete').onclick = deleteSelected;
$('#btnDup').onclick = duplicateSelected;
$('#snapToggle').onchange = e => { store.snap = e.target.checked; };
$('#zoom').oninput = e => timeline.setZoom(+e.target.value);
$('#aspectSel').onchange = e => setAspect(e.target.value);
$('#projectName').onchange = e => store.commit(p => { p.name = e.target.value.trim() || '未命名專案'; });
$('#btnNew').onclick = async () => {
  if (!confirm('建立新專案？目前的專案與素材將被清除。')) return;
  player.pause();
  for (const id of [...store.media.keys()]) removeMedia(id);
  await db.clearAll();
  store.loadProject(newProject());
  store.setTime(0);
  refreshMediaGrid();
};

// 時間軸高度拖曳
$('#resizer').addEventListener('pointerdown', e => {
  const y0 = e.clientY, h0 = $('#timeline').getBoundingClientRect().height;
  const move = ev => document.body.style.setProperty('--tl-height', clamp(h0 - (ev.clientY - y0), 150, window.innerHeight - 250) + 'px');
  const up = () => { window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', up); };
  window.addEventListener('pointermove', move); window.addEventListener('pointerup', up);
});

// ---------- 快捷鍵 ----------
window.addEventListener('keydown', e => {
  const tag = e.target.tagName;
  if (tag === 'INPUT' && e.target.type !== 'range' || tag === 'TEXTAREA' || tag === 'SELECT') return;
  const ctrl = e.ctrlKey || e.metaKey;
  const k = e.key.toLowerCase();
  if (k === ' ') { e.preventDefault(); player.toggle(); }
  else if (ctrl && k === 'z' && !e.shiftKey) { e.preventDefault(); store.undo(); }
  else if (ctrl && (k === 'y' || (k === 'z' && e.shiftKey))) { e.preventDefault(); store.redo(); }
  else if (ctrl && k === 'b') { e.preventDefault(); splitAtPlayhead(); }
  else if (ctrl && k === 'd') { e.preventDefault(); duplicateSelected(); }
  else if (k === 'delete' || k === 'backspace') { e.preventDefault(); deleteSelected(); }
  else if (k === 'arrowleft') { e.preventDefault(); seek(store.time - (e.shiftKey ? 1 : 1 / 30)); }
  else if (k === 'arrowright') { e.preventDefault(); seek(store.time + (e.shiftKey ? 1 : 1 / 30)); }
  else if (k === 'home') seek(0);
  else if (k === 'end') seek(store.duration);
  else if (k === '=' || k === '+') timeline.setZoom(store.pps * 1.25);
  else if (k === '-') timeline.setZoom(store.pps / 1.25);
  else if (k === 'escape') store.select(null);
  else if (k === 'm' && !ctrl) addMarker();
});

// ---------- 匯出 ----------
const formats = supportedFormats();
for (const [ext, mime] of formats) $('#exFmt').append(new Option(`${ext.toUpperCase()}  (${mime.split(';')[1]?.replace('codecs=', '') ?? '預設'})`, mime));
let exportAbort = null;
$('#btnExport').onclick = () => {
  if (!store.duration) return toast('時間軸上沒有內容可以匯出');
  if (!formats.length) return toast('此瀏覽器不支援 MediaRecorder 匯出');
  $('#exName').value = store.project.name;
  $('#exProgressWrap').classList.add('hidden');
  $('#exStart').disabled = false;
  $('#exportModal').classList.remove('hidden');
};
$('#exCancel').onclick = () => {
  if (exportAbort) exportAbort.abort();
  $('#exportModal').classList.add('hidden');
};
$('#exStart').onclick = async () => {
  const mime = $('#exFmt').value;
  const ext = formats.find(f => f[1] === mime)[0];
  $('#exStart').disabled = true;
  $('#exProgressWrap').classList.remove('hidden');
  const setP = p => { $('#exProgress').style.width = p * 100 + '%'; $('#exProgressText').textContent = `匯出中 ${Math.round(p * 100)}%`; };
  setP(0);
  exportAbort = new AbortController();
  try {
    const blob = await exportVideo(player, {
      scale: +$('#exRes').value, fps: +$('#exFps').value, mime, ext,
      bitrate: +$('#exBitrate').value, filename: $('#exName').value.trim(),
      onProgress: setP, signal: exportAbort.signal,
    });
    if (blob) { setP(1); toast(`匯出完成（${(blob.size / 1048576).toFixed(1)} MB）`); $('#exportModal').classList.add('hidden'); }
  } catch (err) {
    console.error(err); toast('匯出失敗：' + err.message);
  } finally {
    exportAbort = null;
    $('#exStart').disabled = false;
  }
};

// ---------- 自動儲存 ----------
let saveTimer;
function scheduleSave() {
  $('#saveState').textContent = '未儲存…';
  clearTimeout(saveTimer);
  saveTimer = setTimeout(async () => {
    try { await db.saveProject(store.project); $('#saveState').textContent = '已儲存'; }
    catch (e) { console.error(e); $('#saveState').textContent = '儲存失敗'; }
  }, 600);
}

// ---------- 啟動 ----------
(async function boot() {
  try {
    const [proj, medias] = await Promise.all([db.loadProject(), db.loadAllMedia()]);
    for (const r of medias || []) store.media.set(r.id, hydrate(r.meta, r.blob));
    if (proj) store.loadProject(proj);
  } catch (e) { console.warn('載入儲存資料失敗', e); }
  refreshMediaGrid();
  $('#aspectSel').value = store.project.aspect;
  $('#projectName').value = store.project.name;
  player.resize();
  layoutCanvas();
  timeline.render();
  inspector.render();
  updateTransport();
  player.refresh();
  $('#saveState').textContent = '已儲存';
})();

window.minicut = { store, player, timeline };   // 方便除錯
