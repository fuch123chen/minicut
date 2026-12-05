// 右側屬性面板
import { store, ASPECTS, defaultFilter, fmtTime, clamp, MIN_CLIP, valueAt, setProp, toggleKey, hasKeyAt } from './state.js';
import { escapeHtml } from './media.js';
import { TRANSITIONS, EFFECTS, STICKERS, STICKER_LOOPS } from './effects.js';
import { segStatus, loadSegmenter } from './ai.js';

export const ANIMS = [
  ['none', '無'], ['fade', '漸顯'], ['zoomIn', '放大'], ['zoomOut', '縮小'],
  ['slideLeft', '向左滑入'], ['slideRight', '向右滑入'], ['slideUp', '向上滑入'], ['slideDown', '向下滑入'], ['spin', '旋轉'],
];
const MASKS = [['none', '無'], ['linear', '線性'], ['mirror', '鏡面'], ['circle', '圓形'], ['rect', '矩形'], ['heart', '愛心'], ['star', '星形']];
const FONTS = ['Microsoft JhengHei', 'PingFang TC', 'Noto Sans TC', 'DFKai-SB', 'Arial', 'Georgia', 'Impact', 'Courier New'];
const SRC = 'inspector';

const TABS = {
  video: [['canvas', '畫面'], ['key', '摳像'], ['mask', '蒙版'], ['audio', '音訊'], ['speed', '變速'], ['anim', '動畫'], ['transition', '轉場']],
  image: [['canvas', '畫面'], ['key', '摳像'], ['mask', '蒙版'], ['anim', '動畫'], ['transition', '轉場']],
  audio: [['audio', '音訊'], ['speed', '變速'], ['beats', '踩點']],
  text: [['text', '文字'], ['canvas', '畫面'], ['anim', '動畫']],
  sticker: [['sticker', '貼紙'], ['canvas', '畫面'], ['anim', '動畫']],
  effect: [['effect', '特效']],
};

export class Inspector {
  constructor(body, title, actions) {
    this.body = body;
    this.title = title;
    this.actions = actions;     // { onAspect, reverse, beats }
    this.tab = {};
    this.dragging = false;
    store.on('selection', () => this.render());
    // 自己發出的即時修改不重繪（避免打斷滑桿拖曳），其餘一律重繪
    store.on('change', d => { if (!(d?.source === SRC && d.live)) this.render(); });
    store.on('open-tab', name => {
      const c = store.selected;
      if (c) { this.tab[c.type] = name; this.render(); }
    });
    store.on('ai-status', () => { if (store.selected && this.currentTab === 'key') this.render(); });
    // 暫停時移動播放頭 → 更新關鍵幀數值
    store.on('time', () => {
      if (!store.selection || store.playingFollow || this.dragging || this._q) return;
      this._q = requestAnimationFrame(() => { this._q = 0; this.render(); });
    });
    body.addEventListener('pointerdown', () => { this.dragging = true; });
    window.addEventListener('pointerup', () => { this.dragging = false; });
  }

  get clipId() { return store.selection; }
  mut(fn) {
    const id = this.clipId;
    return p => { const c = p.clips.find(x => x.id === id); if (c) fn(c, p); };
  }
  local(c) { return clamp(store.time - c.start, 0, c.duration); }

  render() {
    if (document.activeElement && this.body.contains(document.activeElement) && document.activeElement.tagName === 'TEXTAREA') return;
    const clip = store.selected;
    const scrollTop = this.body.scrollTop;
    this.body.innerHTML = '';
    if (!clip) { this.currentTab = null; this.renderProject(); return; }
    const media = store.media.get(clip.mediaId);
    this.title.textContent = { text: '文字', sticker: '貼紙', effect: '特效' }[clip.type] ?? (media?.name ?? '片段');
    const tabs = TABS[clip.type];
    const cur = tabs.some(t => t[0] === this.tab[clip.type]) ? this.tab[clip.type] : tabs[0][0];
    this.currentTab = cur;
    const bar = el('div', 'insp-tabs');
    for (const [k, name] of tabs) {
      const b = el('button', 'insp-tab' + (k === cur ? ' active' : ''), name);
      b.onclick = () => { this.tab[clip.type] = k; this.render(); };
      bar.appendChild(b);
    }
    this.body.appendChild(bar);
    this.body.appendChild(el('div', 'info-line', `開始 ${fmtTime(clip.start, true)} · 時長 ${fmtTime(clip.duration, true)}`));
    this['tab_' + cur](clip);
    this.body.scrollTop = scrollTop;
  }

  renderProject() {
    this.title.textContent = '草稿參數';
    const p = store.project;
    this.section('基本資訊');
    this.info(`解析度：${p.width} × ${p.height}`);
    this.info(`總時長：${fmtTime(store.duration, true)}`);
    this.info(`片段數：${p.clips.length} · 素材數：${store.media.size} · 標記：${p.markers.length}`);
    this.section('畫布');
    const row = el('div', 'prop full');
    row.append(el('label', '', '比例'));
    const sel = el('select', 'select');
    for (const k of Object.keys(ASPECTS)) sel.append(new Option(k, k, false, k === p.aspect));
    sel.onchange = () => this.actions.onAspect(sel.value);
    row.append(sel);
    this.body.append(row);
    this.color('背景色', () => p.background, v => store.live(pp => { pp.background = v; }, SRC), true);
    this.section('時間軸');
    this.checkbox('主軌磁吸', p.magnet, v => store.commit(pp => { pp.magnet = v; }));
    this.info('提示：選取時間軸上的片段即可編輯屬性；按 M 新增標記。');
  }

  // ---------- 畫面 ----------
  tab_canvas(c) {
    this.section('基礎', () => store.commit(this.mut(x => {
      Object.assign(x, { x: 0, y: 0, scale: 1, rotation: 0, opacity: 1 });
      for (const k of ['x', 'y', 'scale', 'rotation', 'opacity']) delete x.keyframes[k];
    })));
    this.kslider(c, '縮放', 'scale', { min: 5, max: 500, unit: '%', k: 100 });
    this.kslider(c, '位置 X', 'x', { min: -store.project.width, max: store.project.width });
    this.kslider(c, '位置 Y', 'y', { min: -store.project.height, max: store.project.height });
    this.kslider(c, '旋轉', 'rotation', { min: -360, max: 360, unit: '°' });
    this.kslider(c, '不透明度', 'opacity', { min: 0, max: 100, unit: '%', k: 100 });
    this.info('◆ 點擊可在播放頭位置加入/刪除關鍵幀；有關鍵幀後調整數值會自動記錄。');
    if (c.type === 'video' || c.type === 'image') {
      this.section('裁剪', () => store.commit(this.mut(x => { x.crop = { l: 0, t: 0, r: 0, b: 0 }; })));
      for (const [label, key] of [['左', 'l'], ['右', 'r'], ['上', 't'], ['下', 'b']]) {
        this.slider(label, () => c.crop[key] * 100, v => (x => { x.crop[key] = v / 100; }), { min: 0, max: 90, unit: '%' });
      }
    }
    if (c.type === 'text') return;
    this.section('調節', () => store.commit(this.mut(x => { x.filter = defaultFilter(); })));
    const f = c.filter;
    const F = (label, key, min, max, unit = '') => this.slider(label, () => f[key], v => (c2 => { c2.filter[key] = v; }), { min, max, unit });
    F('亮度', 'brightness', 0, 200, '%');
    F('對比度', 'contrast', 0, 200, '%');
    F('飽和度', 'saturate', 0, 300, '%');
    F('色相', 'hue', -180, 180, '°');
    F('懷舊', 'sepia', 0, 100, '%');
    F('黑白', 'grayscale', 0, 100, '%');
    F('模糊', 'blur', 0, 40, 'px');
  }

  // ---------- 摳像 ----------
  tab_key(c) {
    this.section('智能摳像（人像）');
    this.checkbox('啟用', c.removeBg, v => {
      store.commit(this.mut(x => { x.removeBg = v; }));
      if (v) loadSegmenter().catch(() => {});
    });
    const st = segStatus();
    this.info({ idle: '首次啟用時會下載約 250KB 的人像分割模型（MediaPipe）。', loading: '模型載入中…', ready: '模型已就緒。', error: '模型載入失敗，請檢查網路連線。' }[st]);
    this.section('色度摳圖（綠幕）');
    this.checkbox('啟用', c.chroma.on, v => store.commit(this.mut(x => { x.chroma.on = v; })));
    this.color('取色', () => c.chroma.color, v => store.live(this.mut(x => { x.chroma.color = v; }), SRC));
    if (window.EyeDropper) {
      const b = el('button', 'btn small', '🎯 從畫面吸取顏色');
      b.onclick = async () => {
        try { const r = await new EyeDropper().open(); store.commit(this.mut(x => { x.chroma.color = r.sRGBHex; x.chroma.on = true; })); } catch {}
      };
      this.body.append(b);
    }
    this.slider('強度', () => c.chroma.sim * 100, v => (x => { x.chroma.sim = v / 100; }), { min: 0, max: 100 });
    this.slider('邊緣', () => c.chroma.smooth * 100, v => (x => { x.chroma.smooth = v / 100; }), { min: 0, max: 100 });
  }

  // ---------- 蒙版 ----------
  tab_mask(c) {
    this.section('蒙版類型', () => store.commit(this.mut(x => { x.mask = { type: 'none', x: 0, y: 0, w: 0.6, h: 0.6, rot: 0, feather: 0, invert: false }; })));
    this.chips(MASKS, c.mask.type, k => store.commit(this.mut(x => { x.mask.type = k; })));
    if (c.mask.type === 'none') return;
    this.section('參數');
    const M = (label, key, min, max, k = 100, unit = '%') =>
      this.slider(label, () => c.mask[key] * k, v => (x => { x.mask[key] = v / k; }), { min, max, unit });
    M('位置 X', 'x', -100, 100);
    M('位置 Y', 'y', -100, 100);
    if (c.mask.type !== 'linear') {
      if (c.mask.type !== 'mirror') M('寬度', 'w', 1, 200);
      M(c.mask.type === 'mirror' ? '寬度' : '高度', 'h', 1, 200);
    }
    M('旋轉', 'rot', -180, 180, 1, '°');
    M('羽化', 'feather', 0, 100, 1, 'px');
    this.checkbox('反轉', c.mask.invert, v => store.commit(this.mut(x => { x.mask.invert = v; })));
  }

  // ---------- 轉場 ----------
  tab_transition(c) {
    const prev = store.clipsOn(c.trackId).find(x => Math.abs(x.start + x.duration - c.start) < 1e-3);
    this.section('入場轉場（與前一片段之間）');
    if (!prev) { this.info('此片段前方沒有緊鄰的片段。請將兩個片段相接（主軌磁吸會自動相接）。'); return; }
    const cur = c.transition?.type ?? 'none';
    this.chips([['none', '無'], ...TRANSITIONS], cur, k => store.commit(this.mut(x => {
      x.transition = k === 'none' ? null : { type: k, dur: x.transition?.dur ?? 0.8 };
    })));
    if (cur === 'none') return;
    this.slider('時長', () => c.transition.dur, v => (x => { x.transition.dur = v; }), { min: 0.1, max: 3, step: 0.1, unit: 's' });
    const all = el('button', 'btn small', '套用到全部');
    all.onclick = () => store.commit(p => {
      for (const tr of p.tracks.filter(t => t.type === 'video')) {
        const list = p.clips.filter(x => x.trackId === tr.id).sort((a, b) => a.start - b.start);
        for (let i = 1; i < list.length; i++) {
          if (Math.abs(list[i - 1].start + list[i - 1].duration - list[i].start) < 1e-3) list[i].transition = { ...c.transition };
        }
      }
    });
    this.body.append(all);
  }

  // ---------- 音訊 ----------
  tab_audio(c) {
    this.section('音量');
    this.kslider(c, '音量', 'volume', { min: 0, max: 400, unit: '%', k: 100 });
    this.slider('淡入', () => c.fadeIn, v => (c2 => { c2.fadeIn = Math.min(v, c2.duration / 2); }), { min: 0, max: 10, step: 0.1, unit: 's' });
    this.slider('淡出', () => c.fadeOut, v => (c2 => { c2.fadeOut = Math.min(v, c2.duration / 2); }), { min: 0, max: 10, step: 0.1, unit: 's' });
  }

  tab_beats(c) {
    this.section('自動踩點');
    this.info(`目前節拍點：${c.beats.length} 個。節拍點會顯示在片段上，並可用於吸附。`);
    const row = el('div', 'anim-row');
    const run = el('span', 'chip', '♫ 分析節拍');
    run.onclick = () => this.actions.beats(c);
    const clr = el('span', 'chip', '清除');
    clr.onclick = () => store.commit(this.mut(x => { x.beats = []; }));
    const toMarkers = el('span', 'chip', '轉為時間軸標記');
    toMarkers.onclick = () => store.commit(p => {
      const s = new Set(p.markers);
      for (const b of c.beats) { const t = c.start + (b - c.in) / c.speed; if (t >= c.start && t <= c.start + c.duration) s.add(+t.toFixed(3)); }
      p.markers = [...s].sort((a, b) => a - b);
    });
    row.append(run, clr, toMarkers);
    this.body.append(row);
  }

  tab_speed(c) {
    this.section('常規變速', () => this.setSpeed(1));
    const span = c.duration * c.speed;
    this.slider('倍數', () => c.speed, v => (c2 => { this.applySpeed(c2, v, span); }), {
      min: 0.1, max: 10, step: 0.05, unit: 'x',
      after: () => store.live(this.mut((c2, p) => store.place(p, c2, c2.trackId)), SRC),
    });
    this.chips([0.25, 0.5, 1, 1.5, 2, 3, 5].map(s => [s, s + 'x']), +c.speed.toFixed(2), s => this.setSpeed(s));
    this.info(`變速後時長：${fmtTime(c.duration, true)}（原始長度 ${fmtTime(span, true)}）`);
    if (c.type === 'video') {
      this.section('倒放');
      const b = el('button', 'btn small', c.reversedFrom ? '⇆ 取消倒放' : '⇆ 倒放此片段');
      b.onclick = () => this.actions.reverse(c);
      this.body.append(b);
    }
  }
  applySpeed(c, speed, span) {
    c.speed = clamp(speed, 0.1, 10);
    c.duration = Math.max(MIN_CLIP, span / c.speed);
    c.fadeIn = Math.min(c.fadeIn, c.duration / 2);
    c.fadeOut = Math.min(c.fadeOut, c.duration / 2);
    c.keyframes = {};   // 變速後關鍵幀時間失效
  }
  setSpeed(s) {
    store.commit(this.mut((c, p) => { this.applySpeed(c, s, c.duration * c.speed); store.place(p, c, c.trackId); }));
  }

  tab_anim(c) {
    for (const [key, label] of [['animIn', '入場動畫'], ['animOut', '出場動畫']]) {
      this.section(label);
      this.chips(ANIMS, c[key].type, k => store.commit(this.mut(x => { x[key] = { ...x[key], type: k }; })));
      if (c[key].type !== 'none') {
        this.slider('時長', () => c[key].dur, v => (c2 => { c2[key].dur = Math.min(v, c2.duration); }), { min: 0.1, max: 5, step: 0.1, unit: 's' });
      }
    }
  }

  // ---------- 文字 ----------
  tab_text(c) {
    this.section('內容');
    const ta = el('textarea');
    ta.value = c.text;
    ta.oninput = () => { store.beginEdit(); store.live(this.mut(x => { x.text = ta.value; }), SRC); };
    ta.onchange = () => store.endEdit(SRC);
    const row = el('div', 'prop full'); row.append(el('label', '', '文字'), ta); this.body.append(row);

    const frow = el('div', 'prop full'); frow.append(el('label', '', '字型'));
    const fs = el('select', 'select');
    for (const f of FONTS) fs.append(new Option(f, f, false, f === c.font));
    fs.onchange = () => store.commit(this.mut(x => { x.font = fs.value; }));
    frow.append(fs); this.body.append(frow);

    const srow = el('div', 'prop full'); srow.append(el('label', '', '樣式'));
    const btns = el('div', 'anim-row');
    const toggle = (label, on, fn) => { const b = el('span', 'chip' + (on ? ' on' : ''), label); b.onclick = () => store.commit(this.mut(fn)); btns.append(b); };
    toggle('粗體', c.weight >= 700, x => { x.weight = x.weight >= 700 ? 400 : 700; });
    toggle('斜體', c.italic, x => { x.italic = !x.italic; });
    toggle('靠左', c.align === 'left', x => { x.align = 'left'; });
    toggle('置中', c.align === 'center', x => { x.align = 'center'; });
    toggle('靠右', c.align === 'right', x => { x.align = 'right'; });
    srow.append(btns); this.body.append(srow);

    this.slider('字號', () => c.size, v => (x => { x.size = v; }), { min: 12, max: 400 });
    this.slider('行距', () => c.lineHeight, v => (x => { x.lineHeight = v; }), { min: 0.8, max: 3, step: 0.05 });
    this.color('顏色', () => c.color, v => store.live(this.mut(x => { x.color = v; }), SRC));
    this.section('描邊');
    this.color('描邊色', () => c.strokeColor, v => store.live(this.mut(x => { x.strokeColor = v; }), SRC));
    this.slider('粗細', () => c.strokeWidth, v => (x => { x.strokeWidth = v; }), { min: 0, max: 30 });
    this.section('背景與陰影');
    this.color('背景色', () => c.bgColor, v => store.live(this.mut(x => { x.bgColor = v; }), SRC));
    this.slider('背景透明', () => c.bgOpacity * 100, v => (x => { x.bgOpacity = v / 100; }), { min: 0, max: 100, unit: '%' });
    this.slider('陰影', () => c.shadow, v => (x => { x.shadow = v; }), { min: 0, max: 60 });
    const all = el('button', 'btn small', '樣式套用到所有文字');
    all.onclick = () => store.commit(p => {
      const keys = ['font', 'size', 'weight', 'italic', 'color', 'strokeColor', 'strokeWidth', 'bgColor', 'bgOpacity', 'shadow', 'align', 'lineHeight', 'y'];
      for (const x of p.clips) if (x.type === 'text' && x.id !== c.id) for (const k of keys) x[k] = c[k];
    });
    this.body.append(el('div', 'spacer-8'), all);
  }

  tab_sticker(c) {
    this.section('更換貼紙');
    const grid = el('div', 'sticker-grid');
    for (const e of STICKERS) {
      const b = el('span', 'sticker-cell' + (e === c.emoji ? ' on' : ''), e);
      b.onclick = () => store.commit(this.mut(x => { x.emoji = e; }));
      grid.append(b);
    }
    this.body.append(grid);
    this.section('循環動畫');
    this.chips(STICKER_LOOPS, c.loop, k => store.commit(this.mut(x => { x.loop = k; })));
    this.section('尺寸');
    this.slider('大小', () => c.size, v => (x => { x.size = v; }), { min: 40, max: 1000 });
  }

  tab_effect(c) {
    this.section('特效類型');
    this.chips(EFFECTS, c.effect, k => store.commit(this.mut(x => { x.effect = k; })));
    this.section('參數');
    this.slider('強度', () => c.intensity * 100, v => (x => { x.intensity = v / 100; }), { min: 0, max: 100, unit: '%' });
    this.info('特效會作用在它下方所有軌道的畫面上。');
  }

  // ---------- 控制項 ----------
  info(text) { this.body.appendChild(el('div', 'info-line', escapeHtml(text))); }
  section(title, onReset) {
    const s = el('div', 'sec-title', escapeHtml(title));
    if (onReset) { const b = el('button', '', '重設'); b.onclick = onReset; s.append(b); }
    this.body.append(s);
  }
  chips(list, current, onPick) {
    const row = el('div', 'anim-row');
    for (const [k, name] of list) {
      const b = el('span', 'chip' + (k === current ? ' on' : ''), escapeHtml(name));
      b.onclick = () => onPick(k);
      row.append(b);
    }
    this.body.append(row);
  }
  checkbox(label, value, onChange) {
    const row = el('label', 'check-row');
    const inp = el('input'); inp.type = 'checkbox'; inp.checked = !!value;
    inp.onchange = () => onChange(inp.checked);
    row.append(inp, document.createTextNode(' ' + label));
    this.body.append(row);
  }

  // 可設關鍵幀的滑桿；k 為 UI 顯示倍率（如 0~1 顯示為 0~100%）
  kslider(c, label, prop, { min, max, step = 1, unit = '', k = 1 }) {
    const local = this.local(c);
    const row = this.slider(label, () => valueAt(c, prop, local) * k, v => (x => { setProp(x, prop, v / k, local); }), { min, max, step, unit });
    const btn = el('button', 'kf-btn' + (hasKeyAt(c, prop, local) ? ' on' : c.keyframes?.[prop]?.length ? ' some' : ''), '◆');
    btn.title = '加入/刪除關鍵幀';
    btn.onclick = () => store.commit(this.mut(x => toggleKey(x, prop, local)));
    row.querySelector('label').prepend(btn);
  }

  slider(label, get, makeSetter, { min, max, step = 1, unit = '', after } = {}) {
    const row = el('div', 'prop');
    const range = el('input'); range.type = 'range';
    Object.assign(range, { min, max, step });
    const num = el('input'); num.type = 'number';
    Object.assign(num, { min, max, step });
    const fmt = v => +(+v).toFixed(step < 1 ? 2 : 0);
    range.value = num.value = fmt(get());
    const set = v => {
      v = clamp(+v, min, max);
      if (Number.isNaN(v)) return;
      store.beginEdit();
      store.live(this.mut(makeSetter(v)), SRC);
    };
    range.oninput = () => { num.value = fmt(range.value); set(range.value); };
    num.oninput = () => { range.value = num.value; set(num.value); };
    const done = () => { after?.(); store.endEdit(SRC); };
    range.onchange = done; num.onchange = done;
    const lab = el('label', '', escapeHtml(label) + (unit ? ` (${unit})` : ''));
    row.append(lab, range, num);
    this.body.append(row);
    return row;
  }

  color(label, get, liveSet, project = false) {
    const row = el('div', 'prop full');
    const inp = el('input'); inp.type = 'color'; inp.value = get();
    inp.oninput = () => { store.beginEdit(); liveSet(inp.value); };
    inp.onchange = () => store.endEdit(project ? undefined : SRC);
    row.append(el('label', '', escapeHtml(label)), inp);
    this.body.append(row);
  }
}

function el(tag, cls = '', html) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (html != null) e.innerHTML = html;
  return e;
}
