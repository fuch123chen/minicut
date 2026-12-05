// 專案資料模型與 Store（含復原/重做）
export const uid = (p = 'id') => p + '_' + Math.random().toString(36).slice(2, 10);
export const clamp = (v, a, b) => Math.min(b, Math.max(a, v));

export const ASPECTS = {
  '16:9': [1920, 1080], '9:16': [1080, 1920], '1:1': [1080, 1080],
  '4:3': [1440, 1080], '3:4': [1080, 1440], '21:9': [2520, 1080],
};

export const MIN_CLIP = 0.1;
const TRACK_GROUP = { effect: 0, text: 1, video: 2, audio: 3 };

// ---------- 關鍵幀 ----------
export const KF_PROPS = ['x', 'y', 'scale', 'rotation', 'opacity', 'volume'];
const KF_EPS = 1 / 60;
const smooth = p => p * p * (3 - 2 * p);

export function valueAt(clip, prop, local) {
  const keys = clip.keyframes?.[prop];
  if (!keys || !keys.length) return clip[prop];
  if (local <= keys[0].t) return keys[0].v;
  const last = keys[keys.length - 1];
  if (local >= last.t) return last.v;
  for (let i = 1; i < keys.length; i++) {
    const a = keys[i - 1], b = keys[i];
    if (local <= b.t) return a.v + (b.v - a.v) * smooth((local - a.t) / (b.t - a.t || 1));
  }
  return clip[prop];
}
export function hasKeyAt(clip, prop, local) {
  return !!clip.keyframes?.[prop]?.some(k => Math.abs(k.t - local) < KF_EPS);
}
// 設定屬性：若該屬性已有關鍵幀，則自動在目前時間新增/更新關鍵幀
export function setProp(clip, prop, v, local) {
  const keys = clip.keyframes?.[prop];
  if (keys?.length) {
    const k = keys.find(k => Math.abs(k.t - local) < KF_EPS);
    if (k) k.v = v; else { keys.push({ t: local, v }); keys.sort((a, b) => a.t - b.t); }
  } else clip[prop] = v;
}
export function toggleKey(clip, prop, local) {
  clip.keyframes ??= {};
  const keys = clip.keyframes[prop] ??= [];
  const i = keys.findIndex(k => Math.abs(k.t - local) < KF_EPS);
  if (i >= 0) {
    const [k] = keys.splice(i, 1);
    if (!keys.length) { clip[prop] = k.v; delete clip.keyframes[prop]; }
  } else {
    keys.push({ t: local, v: valueAt(clip, prop, local) });
    keys.sort((a, b) => a.t - b.t);
  }
}
export function allKeyTimes(clip) {
  const s = new Set();
  for (const keys of Object.values(clip.keyframes || {})) for (const k of keys) s.add(+k.t.toFixed(3));
  return [...s].sort((a, b) => a - b);
}

export function defaultFilter() {
  return { brightness: 100, contrast: 100, saturate: 100, hue: 0, blur: 0, sepia: 0, grayscale: 0 };
}

export function newProject() {
  return {
    version: 1,
    name: '未命名專案',
    aspect: '16:9',
    width: 1920,
    height: 1080,
    background: '#000000',
    magnet: true,
    markers: [],
    tracks: [{ id: uid('trk'), type: 'video', main: true, hidden: false, muted: false }],
    clips: [],
  };
}

export function trackTypeFor(clipType) {
  if (clipType === 'audio') return 'audio';
  if (clipType === 'text' || clipType === 'sticker') return 'text';
  if (clipType === 'effect') return 'effect';
  return 'video';
}

export function makeClip(type, fields = {}) {
  const base = {
    id: uid('clip'), type, trackId: null, mediaId: null,
    start: 0, duration: 5, in: 0, speed: 1,
    x: 0, y: 0, scale: 1, rotation: 0, opacity: 1,
    volume: 1, fadeIn: 0, fadeOut: 0,
    filter: defaultFilter(),
    animIn: { type: 'none', dur: 0.5 },
    animOut: { type: 'none', dur: 0.5 },
    keyframes: {},
    crop: { l: 0, t: 0, r: 0, b: 0 },
    mask: { type: 'none', x: 0, y: 0, w: 0.6, h: 0.6, rot: 0, feather: 0, invert: false },
    chroma: { on: false, color: '#00ff00', sim: 0.35, smooth: 0.1 },
    removeBg: false,
    transition: null,      // { type, dur }：與前一個相鄰片段之間的轉場
    beats: [],             // 踩點（素材時間）
  };
  if (type === 'sticker') Object.assign(base, { emoji: '⭐', size: 260, loop: 'none' });
  if (type === 'effect') Object.assign(base, { effect: 'vignette', intensity: 0.7 });
  if (type === 'text') {
    Object.assign(base, {
      text: '預設文字', font: 'Microsoft JhengHei', size: 96, weight: 700, color: '#ffffff',
      strokeColor: '#000000', strokeWidth: 0, bgColor: '#000000', bgOpacity: 0, italic: false,
      align: 'center', lineHeight: 1.2, shadow: 0,
    });
  }
  return Object.assign(base, fields);
}

class Store extends EventTarget {
  constructor() {
    super();
    this.project = newProject();
    this.media = new Map();       // mediaId -> media 資訊（含 url、縮圖、波形）
    this.selection = null;        // clipId
    this.time = 0;
    this.pps = 80;                // 每秒像素（時間軸縮放）
    this.snap = true;
    this.undoStack = [];
    this.redoStack = [];
    this._pending = null;         // 連續編輯（滑桿拖曳）的起始快照
  }
  emit(type, detail) { this.dispatchEvent(new CustomEvent(type, { detail })); }
  on(type, fn) { this.addEventListener(type, e => fn(e.detail)); }

  // ---------- 查詢 ----------
  get duration() {
    let d = 0;
    for (const c of this.project.clips) d = Math.max(d, c.start + c.duration);
    return d;
  }
  clip(id) { return this.project.clips.find(c => c.id === id); }
  track(id) { return this.project.tracks.find(t => t.id === id); }
  get selected() { return this.selection ? this.clip(this.selection) : null; }
  clipsOn(trackId) { return this.project.clips.filter(c => c.trackId === trackId).sort((a, b) => a.start - b.start); }

  // ---------- 修改 / 歷史 ----------
  snapshot() { return JSON.stringify(this.project); }
  pushUndo(snap) {
    this.undoStack.push(snap);
    if (this.undoStack.length > 200) this.undoStack.shift();
    this.redoStack = [];
  }
  commit(mutator, source) {
    const before = this._pending ?? this.snapshot();
    this._pending = null;
    mutator(this.project);
    this.normalize();
    this.pushUndo(before);
    this.emit('change', { source });
  }
  // 滑桿等連續操作：beginEdit → live(...) 多次 → endEdit
  beginEdit() { if (!this._pending) this._pending = this.snapshot(); }
  live(mutator, source) { mutator(this.project); this.emit('change', { source, live: true }); }
  endEdit(source) {
    if (!this._pending) return;
    const before = this._pending;
    this._pending = null;
    if (before !== this.snapshot()) { this.normalize(); this.pushUndo(before); }
    this.emit('change', { source });
  }
  undo() {
    if (!this.undoStack.length) return;
    this.redoStack.push(this.snapshot());
    this.project = JSON.parse(this.undoStack.pop());
    this.afterRestore();
  }
  redo() {
    if (!this.redoStack.length) return;
    this.undoStack.push(this.snapshot());
    this.project = JSON.parse(this.redoStack.pop());
    this.afterRestore();
  }
  afterRestore() {
    if (this.selection && !this.clip(this.selection)) this.selection = null;
    this.emit('change', { restore: true });
    this.emit('selection');
  }
  loadProject(p) {
    this.project = p;
    this.undoStack = []; this.redoStack = [];
    this.selection = null;
    this.normalize();
    this.emit('change', { restore: true });
    this.emit('selection');
  }

  select(id) {
    if (this.selection === id) return;
    this.selection = id;
    this.emit('selection');
  }
  setTime(t) {
    this.time = Math.max(0, t);
    this.emit('time', this.time);
  }

  // 排序軌道、刪除空軌（主軌保留）
  normalize() {
    const p = this.project;
    p.markers ??= [];
    p.magnet ??= true;
    // 舊版專案補欄位
    for (const c of p.clips) {
      const d = makeClip(c.type);
      for (const k of Object.keys(d)) if (c[k] === undefined) c[k] = d[k];
    }
    // 主軌磁吸：主軌片段依序緊密排列
    const mainT = p.tracks.find(t => t.main);
    if (p.magnet && mainT) {
      let t = 0;
      for (const c of p.clips.filter(c => c.trackId === mainT.id).sort((a, b) => a.start - b.start)) {
        c.start = t; t += c.duration;
      }
    }
    const used = new Set(p.clips.map(c => c.trackId));
    p.tracks = p.tracks.filter(t => t.main || used.has(t.id));
    p.tracks.sort((a, b) => TRACK_GROUP[a.type] - TRACK_GROUP[b.type]);
    // 主軌必須在影片群組的最下方
    const mainIdx = p.tracks.findIndex(t => t.main);
    if (mainIdx >= 0) {
      const [m] = p.tracks.splice(mainIdx, 1);
      const lastVideo = p.tracks.reduce((acc, t, i) => (t.type === 'video' ? i : acc), -1);
      const firstAudio = p.tracks.findIndex(t => t.type === 'audio');
      const at = lastVideo >= 0 ? lastVideo + 1 : firstAudio >= 0 ? firstAudio : p.tracks.length;
      p.tracks.splice(at, 0, m);
    }
  }

  // 新增軌道：影片/文字軌加在參考軌上方，音訊軌加在下方
  addTrack(p, type, refTrackId) {
    const t = { id: uid('trk'), type, main: false, hidden: false, muted: false };
    let idx = refTrackId ? p.tracks.findIndex(x => x.id === refTrackId) : -1;
    if (idx < 0) {
      if (type === 'audio') idx = p.tracks.length;
      else idx = p.tracks.findIndex(x => x.type === type);
      if (idx < 0) idx = type === 'text' ? 0 : p.tracks.findIndex(x => x.type === 'audio');
      if (idx < 0) idx = p.tracks.length;
    } else if (type === 'audio') idx += 1;
    p.tracks.splice(idx, 0, t);
    return t;
  }

  // 檢查軌道上 [start, end) 是否空閒
  isFree(p, trackId, start, end, ignoreId) {
    return !p.clips.some(c => c.trackId === trackId && c.id !== ignoreId &&
      c.start < end - 1e-6 && c.start + c.duration > start + 1e-6);
  }

  // 把片段放到指定軌道；若不相容或重疊則開新軌
  place(p, clip, trackId) {
    const want = trackTypeFor(clip.type);
    let t = trackId && p.tracks.find(x => x.id === trackId);
    if (t && t.type !== want) t = null;
    if (t?.main && p.magnet) { clip.trackId = t.id; return t; }   // 磁吸主軌：插入，由 normalize 重排
    if (!t) {
      // 找第一條同類型且空閒的軌道
      t = p.tracks.filter(x => x.type === want).reverse()
        .find(x => this.isFree(p, x.id, clip.start, clip.start + clip.duration, clip.id));
    }
    if (!t || !this.isFree(p, t.id, clip.start, clip.start + clip.duration, clip.id)) {
      t = this.addTrack(p, want, t?.id);
    }
    clip.trackId = t.id;
    return t;
  }
}

export const store = new Store();

export function fmtTime(t, withFrames = false, fps = 30) {
  t = Math.max(0, t);
  const h = Math.floor(t / 3600), m = Math.floor((t % 3600) / 60), s = Math.floor(t % 60);
  const pad = n => String(n).padStart(2, '0');
  let str = h > 0 ? `${pad(h)}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
  if (withFrames) str += ':' + pad(Math.floor((t % 1) * fps));
  return str;
}
