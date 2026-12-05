// 多軌時間軸：標尺、拖曳移動、修剪、吸附、拖放素材、播放頭
import { store, fmtTime, trackTypeFor, MIN_CLIP, clamp, allKeyTimes } from './state.js';
import { escapeHtml } from './media.js';
import { EFFECTS, TRANSITIONS } from './effects.js';

const HEADER_W = 120;
const ROW_H = { video: 62, text: 34, audio: 46, effect: 30 };
const EFFECT_NAME = Object.fromEntries(EFFECTS);
const TRANS_NAME = Object.fromEntries(TRANSITIONS);
const MAIN_H = 72;
const TICK_STEPS = [0.1, 0.2, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600];

export class Timeline {
  constructor(scroll, content, { onDropMedia, onSeek }) {
    this.scroll = scroll;
    this.content = content;
    this.onDropMedia = onDropMedia;
    this.onSeek = onSeek;
    this.drag = null;
    content.addEventListener('pointerdown', e => this.onPointerDown(e));
    content.addEventListener('dblclick', e => {
      const mk = e.target.closest('[data-marker]');
      if (mk) store.commit(p => { p.markers = p.markers.filter(m => m !== +mk.dataset.marker); });
    });
    content.addEventListener('dragover', e => this.onDragOver(e));
    content.addEventListener('dragleave', e => this.clearDropTarget(e));
    content.addEventListener('drop', e => this.onDrop(e));
    scroll.addEventListener('wheel', e => {
      if (!e.ctrlKey) return;
      e.preventDefault();
      this.setZoom(store.pps * (e.deltaY < 0 ? 1.15 : 1 / 1.15), e.clientX);
    }, { passive: false });
    new ResizeObserver(() => this.render()).observe(scroll);
  }

  // 由螢幕座標換算時間
  timeAt(clientX) {
    const r = this.scroll.getBoundingClientRect();
    return Math.max(0, (clientX - r.left + this.scroll.scrollLeft - HEADER_W) / store.pps);
  }

  setZoom(pps, anchorClientX) {
    pps = clamp(pps, 10, 400);
    const r = this.scroll.getBoundingClientRect();
    const anchorX = anchorClientX ?? (r.left + HEADER_W + store.time * store.pps - this.scroll.scrollLeft);
    const anchorT = this.timeAt(anchorX);
    store.pps = pps;
    this.render();
    this.scroll.scrollLeft = anchorT * pps + HEADER_W - (anchorX - r.left);
    store.emit('zoom', pps);
  }

  // ---------- 繪製 ----------
  render() {
    const pps = store.pps;
    const visibleSec = (this.scroll.clientWidth - HEADER_W) / pps;
    const total = Math.max(store.duration + 30, visibleSec);
    const width = HEADER_W + total * pps;
    const c = this.content;
    c.style.width = width + 'px';

    const markers = (store.project.markers || []).map(m => `<div class="marker" data-marker="${m}" style="left:${m * pps}px" title="標記 ${fmtTime(m, true)}（點擊跳轉，雙擊刪除）"></div>`).join('');
    let html = `<div class="tl-ruler-row"><div class="tl-corner"></div><div class="tl-ruler" data-ruler>${this.ticks(total)}${markers}</div></div>`;
    html += '<div class="tl-tracks">';
    for (const tr of store.project.tracks) html += this.rowHtml(tr);
    html += `<div class="tl-new-zone" data-newzone>拖放到此處建立新軌道</div></div>`;
    html += `<div class="playhead" id="playhead"></div>`;
    c.innerHTML = html;
    this.updatePlayhead();
  }

  ticks(total) {
    const pps = store.pps;
    const step = TICK_STEPS.find(s => s * pps >= 70) ?? 600;
    const minor = step / 5;
    let h = '';
    for (let i = 0; i * minor <= total; i++) {
      const t = +(i * minor).toFixed(4);
      const major = i % 5 === 0;
      const x = t * pps;
      h += `<div class="tick ${major ? 'major' : 'minor'}" style="left:${x}px"></div>`;
      if (major) h += `<div class="tick-label" style="left:${x}px">${step < 1 ? fmtTime(t, true) : fmtTime(t)}</div>`;
    }
    return h;
  }

  rowHtml(tr) {
    const h = tr.main ? MAIN_H : ROW_H[tr.type];
    const name = tr.main ? (store.project.magnet ? '主軌 🧲' : '主軌')
      : { video: '畫中畫', text: '文字/貼紙', audio: '音訊', effect: '特效' }[tr.type];
    let btns = '';
    if (tr.type !== 'audio') btns += `<button data-act="hide" class="${tr.hidden ? 'off' : ''}" title="顯示/隱藏">${tr.hidden ? '◌' : '◉'}</button>`;
    if (tr.type === 'video' || tr.type === 'audio') btns += `<button data-act="mute" class="${tr.muted ? 'off' : ''}" title="靜音">${tr.muted ? '🔇' : '🔊'}</button>`;
    let clips = '';
    const list = store.clipsOn(tr.id);
    for (const cl of list) clips += this.clipHtml(cl, tr, h);
    // 轉場標記：相鄰片段的接縫處
    if (tr.type === 'video') {
      for (let k = 1; k < list.length; k++) {
        const A = list[k - 1], B = list[k];
        if (Math.abs(A.start + A.duration - B.start) > 1e-3) continue;
        const has = B.transition && B.transition.type !== 'none';
        clips += `<div class="tr-mark ${has ? 'on' : ''}" data-trans="${B.id}" style="left:${B.start * store.pps}px"
          title="${has ? '轉場：' + (TRANS_NAME[B.transition.type] ?? '') : '點擊新增轉場'}">${has ? '⧓' : '+'}</div>`;
      }
    }
    return `<div class="tl-row" data-track="${tr.id}" data-type="${tr.type}" style="height:${h}px">
      <div class="tl-head"><span class="name">${name}</span>${btns}</div>
      <div class="tl-lane ${tr.main ? 'main' : ''} ${tr.type}" data-lane="${tr.id}">${clips}</div></div>`;
  }

  clipHtml(cl, tr, h) {
    const pps = store.pps;
    const m = store.media.get(cl.mediaId);
    const left = cl.start * pps, w = Math.max(2, cl.duration * pps);
    let style = `left:${left}px;width:${w}px;`;
    let inner = '';
    if (cl.type === 'video' && m?.thumbs?.length) {
      inner += this.thumbStrip(cl, m, w, h);
    } else if (cl.type === 'image' && m?.thumbs?.[0]) {
      style += `background-image:url(${m.thumbs[0]});`;
    }
    if ((cl.type === 'audio' || (cl.type === 'video' && m?.hasAudio)) && m?.waveUrl) {
      const fullW = (m.duration / cl.speed) * pps;
      const offset = -(cl.in / cl.speed) * pps;
      const ws = `background-image:url(${m.waveUrl});background-size:${fullW}px 100%;background-position:${offset}px 0;`;
      if (cl.type === 'audio') style += ws;
      else inner += `<div style="position:absolute;left:0;right:0;bottom:0;height:30%;background-color:rgba(0,0,0,.35);background-repeat:no-repeat;${ws}"></div>`;
    }
    const label = cl.type === 'text' ? cl.text : cl.type === 'sticker' ? cl.emoji + ' 貼紙'
      : cl.type === 'effect' ? '✦ ' + (EFFECT_NAME[cl.effect] ?? '特效') : m?.name ?? '（素材遺失）';
    const fx = [];
    if (cl.animIn?.type !== 'none' || cl.animOut?.type !== 'none') fx.push('動畫');
    if (Object.entries(cl.filter || {}).some(([k, v]) => v !== ({ brightness: 100, contrast: 100, saturate: 100 }[k] ?? 0))) fx.push('濾鏡');
    if (cl.mask?.type && cl.mask.type !== 'none') fx.push('蒙版');
    if (cl.chroma?.on || cl.removeBg) fx.push('摳像');
    if (cl.reversedFrom) fx.push('倒放');
    // 踩點
    for (const b of cl.beats || []) {
      const x = (b - cl.in) / cl.speed;
      if (x < 0 || x > cl.duration) continue;
      inner += `<span class="beat" style="left:${x * pps}px"></span>`;
    }
    // 關鍵幀（僅選取時顯示）
    if (store.selection === cl.id) {
      for (const kt of allKeyTimes(cl)) inner += `<span class="kf" data-kf="${cl.start + kt}" style="left:${kt * pps}px" title="關鍵幀 ${fmtTime(cl.start + kt, true)}"></span>`;
    }
    const cls = ['clip', cl.type, store.selection === cl.id ? 'selected' : '', tr.hidden ? 'hidden-track' : ''].join(' ');
    return `<div class="${cls}" data-clip="${cl.id}" style="${style}">${inner}
      <span class="label">${escapeHtml(label)} · ${fmtTime(cl.duration, true)}</span>
      ${cl.speed !== 1 ? `<span class="speed-tag">${+cl.speed.toFixed(2)}x</span>` : ''}
      ${fx.length ? `<span class="fx-tag">${fx.join('·')}</span>` : ''}
      <div class="h l" data-handle="l"></div><div class="h r" data-handle="r"></div></div>`;
  }

  thumbStrip(cl, m, w, h) {
    const aspect = m.width && m.height ? m.width / m.height : 16 / 9;
    const tileW = Math.max(30, h * aspect);
    const n = Math.min(300, Math.ceil(w / tileW));
    let s = '<div style="position:absolute;inset:0;display:flex;overflow:hidden;pointer-events:none">';
    for (let i = 0; i < n; i++) {
      const srcT = cl.in + (i * tileW / store.pps) * cl.speed;
      const idx = clamp(Math.floor((srcT / m.duration) * m.thumbs.length), 0, m.thumbs.length - 1);
      s += `<div style="flex:none;width:${tileW}px;height:100%;background:url(${m.thumbs[idx]}) center/cover"></div>`;
    }
    return s + '</div>';
  }

  updatePlayhead() {
    const ph = this.content.querySelector('#playhead');
    if (!ph) return;
    const x = HEADER_W + store.time * store.pps;
    ph.style.left = x + 'px';
    if (store.playingFollow) {
      const sl = this.scroll.scrollLeft, vw = this.scroll.clientWidth;
      if (x > sl + vw - 40 || x < sl + HEADER_W) this.scroll.scrollLeft = x - HEADER_W - 40;
    }
  }

  // ---------- 吸附 ----------
  snapPoints(excludeId) {
    const pts = [0, store.time, ...(store.project.markers || [])];
    for (const c of store.project.clips) {
      if (c.id === excludeId) continue;
      pts.push(c.start, c.start + c.duration);
      for (const b of c.beats || []) {
        const x = (b - c.in) / c.speed;
        if (x >= 0 && x <= c.duration) pts.push(c.start + x);
      }
    }
    return pts;
  }
  snap(times, pts) {
    if (!store.snap) return { delta: 0, at: null };
    const th = 8 / store.pps;
    let best = { delta: 0, at: null, d: th };
    for (const t of times) for (const p of pts) {
      const d = Math.abs(p - t);
      if (d < best.d) best = { delta: p - t, at: p, d };
    }
    return best;
  }
  showSnap(at) {
    let ln = this.content.querySelector('.snap-line');
    if (at == null) { ln?.remove(); return; }
    if (!ln) { ln = document.createElement('div'); ln.className = 'snap-line'; this.content.appendChild(ln); }
    ln.style.left = HEADER_W + at * store.pps + 'px';
  }

  rowAt(clientY) {
    for (const row of this.content.querySelectorAll('.tl-row')) {
      const r = row.getBoundingClientRect();
      if (clientY >= r.top - 2 && clientY <= r.bottom + 2) return row;
    }
    const nz = this.content.querySelector('[data-newzone]');
    const rows = this.content.querySelectorAll('.tl-row');
    const last = rows[rows.length - 1];
    if (nz && last && clientY > last.getBoundingClientRect().bottom) return nz;
    return null;
  }

  // ---------- 指標事件 ----------
  onPointerDown(e) {
    if (e.button !== 0) return;
    const head = e.target.closest('.tl-head');
    if (head) {
      const btn = e.target.closest('button[data-act]');
      if (btn) {
        const id = head.parentElement.dataset.track;
        store.commit(p => {
          const t = p.tracks.find(x => x.id === id);
          if (btn.dataset.act === 'hide') t.hidden = !t.hidden;
          else t.muted = !t.muted;
        });
      }
      return;
    }
    const tm = e.target.closest('[data-trans]');
    if (tm) {
      store.select(tm.dataset.trans);
      store.emit('open-tab', 'transition');
      return;
    }
    const kf = e.target.closest('[data-kf]');
    if (kf) { e.stopPropagation(); this.onSeek(+kf.dataset.kf); return; }
    const mk = e.target.closest('[data-marker]');
    if (mk) { this.onSeek(+mk.dataset.marker); return; }
    const clipEl = e.target.closest('.clip');
    if (clipEl) {
      e.preventDefault();
      const clip = store.clip(clipEl.dataset.clip);
      store.select(clip.id);
      const handle = e.target.dataset.handle;
      this.beginClipDrag(e, clip, handle || 'move');
      return;
    }
    if (e.target.closest('[data-ruler]') || e.target.closest('.tl-lane') || e.target.closest('.tl-tracks')) {
      if (!e.target.closest('[data-ruler]')) store.select(null);
      e.preventDefault();
      const seek = ev => this.onSeek(this.timeAt(ev.clientX));
      seek(e);
      const up = () => { window.removeEventListener('pointermove', seek); window.removeEventListener('pointerup', up); };
      window.addEventListener('pointermove', seek);
      window.addEventListener('pointerup', up);
    }
  }

  beginClipDrag(e, clip, mode) {
    const pps = store.pps;
    const el = this.content.querySelector(`[data-clip="${clip.id}"]`);
    const media = store.media.get(clip.mediaId);
    const srcMax = clip.type === 'video' || clip.type === 'audio' ? media?.duration ?? Infinity : Infinity;
    // 磁吸主軌上修剪不受相鄰片段限制（放開後自動重排）
    const magnetMain = store.project.magnet && store.track(clip.trackId)?.main;
    const neighbours = magnetMain ? [] : store.clipsOn(clip.trackId).filter(c => c.id !== clip.id);
    const prevEnd = magnetMain ? -Infinity : Math.max(0, ...neighbours.filter(c => c.start + c.duration <= clip.start + 1e-6).map(c => c.start + c.duration));
    const nextStart = Math.min(Infinity, ...neighbours.filter(c => c.start >= clip.start + clip.duration - 1e-6).map(c => c.start));
    const pts = this.snapPoints(clip.id);
    const o = { start: clip.start, duration: clip.duration, in: clip.in };
    const x0 = e.clientX;
    let moved = false, ghost = null, result = null, targetRow = null;

    const move = ev => {
      const dt = (ev.clientX - x0) / pps;
      if (!moved && Math.abs(ev.clientX - x0) < 3 && Math.abs(ev.clientY - e.clientY) < 3) return;
      moved = true;
      if (mode === 'move') {
        let start = Math.max(0, o.start + dt);
        const sn = this.snap([start, start + o.duration], pts);
        start = Math.max(0, start + sn.delta);
        this.showSnap(sn.at);
        let row = this.rowAt(ev.clientY);
        if (row && row.dataset.type && row.dataset.type !== trackTypeFor(clip.type)) row = null;
        targetRow = row || el.closest('.tl-row');
        this.content.querySelectorAll('.drop-target').forEach(x => x.classList.remove('drop-target'));
        if (targetRow.dataset.newzone !== undefined) targetRow.classList.add('drop-target');
        if (!ghost) {
          ghost = el.cloneNode(true);
          ghost.classList.add('ghost');
          el.classList.add('dragging');
          this.content.querySelector('.tl-tracks').appendChild(ghost);
        }
        const tracksTop = this.content.querySelector('.tl-tracks').getBoundingClientRect().top;
        const rr = targetRow.getBoundingClientRect();
        ghost.style.top = rr.top - tracksTop + 'px';
        ghost.style.bottom = 'auto';
        ghost.style.height = Math.max(30, rr.height) + 'px';
        ghost.style.left = HEADER_W + start * pps + 'px';
        result = { start };
      } else if (mode === 'l') {
        let start = o.start + dt;
        const sn = this.snap([start], pts);
        start += sn.delta;
        const hasSource = srcMax !== Infinity;
        const minStart = hasSource ? Math.max(prevEnd, o.start - o.in / clip.speed) : prevEnd;
        start = clamp(start, minStart, o.start + o.duration - MIN_CLIP);
        this.showSnap(sn.at != null && Math.abs(sn.at - start) < 1e-6 ? sn.at : null);
        const d = start - o.start;
        result = { start, duration: o.duration - d, in: hasSource ? Math.max(0, o.in + d * clip.speed) : 0 };
        el.style.left = start * pps + 'px';
        el.style.width = result.duration * pps + 'px';
      } else {
        let end = o.start + o.duration + dt;
        const sn = this.snap([end], pts);
        end += sn.delta;
        const maxEnd = Math.min(nextStart, o.start + (srcMax - o.in) / clip.speed);
        end = clamp(end, o.start + MIN_CLIP, maxEnd);
        this.showSnap(sn.at != null && Math.abs(sn.at - end) < 1e-6 ? sn.at : null);
        result = { duration: end - o.start };
        el.style.width = result.duration * pps + 'px';
      }
    };
    const up = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      this.showSnap(null);
      if (!moved || !result) { this.render(); return; }
      store.commit(p => {
        const c = p.clips.find(x => x.id === clip.id);
        Object.assign(c, result);
        if (mode === 'move') {
          if (targetRow?.dataset.newzone !== undefined) {
            const t = store.addTrack(p, trackTypeFor(c.type), null);
            c.trackId = t.id;
          } else {
            store.place(p, c, targetRow?.dataset.track ?? c.trackId);
          }
        }
      });
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  }

  // ---------- 從素材庫拖放 ----------
  onDragOver(e) {
    if (!e.dataTransfer.types.includes('application/x-minicut-media')) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
    const row = this.rowAt(e.clientY);
    this.content.querySelectorAll('.drop-target').forEach(x => x.classList.remove('drop-target'));
    if (row) (row.querySelector('.tl-lane') || row).classList.add('drop-target');
  }
  clearDropTarget(e) {
    if (e && this.content.contains(e.relatedTarget)) return;
    this.content.querySelectorAll('.drop-target').forEach(x => x.classList.remove('drop-target'));
  }
  onDrop(e) {
    const id = e.dataTransfer.getData('application/x-minicut-media');
    if (!id) return;
    e.preventDefault();
    e.stopPropagation();
    this.clearDropTarget();
    const row = this.rowAt(e.clientY);
    const trackId = row?.dataset.newzone !== undefined && row ? 'new' : row?.dataset.track ?? null;
    let t = this.timeAt(e.clientX);
    const sn = this.snap([t], this.snapPoints(null));
    this.onDropMedia(id, Math.max(0, t + sn.delta), trackId);
  }
}
