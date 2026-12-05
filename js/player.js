// 播放與合成引擎：多軌畫面合成到 canvas，音訊經 Web Audio 混音
import { store, clamp, valueAt } from './state.js';
import { drawTransition, applyEffect, stickerLoop } from './effects.js';
import { personMask } from './ai.js';

const ease = p => 1 - Math.pow(1 - p, 3);
const BIG = 1e5;

export function filterString(f, extraBlur = 0) {
  const parts = [];
  if (f) {
    if (f.brightness !== 100) parts.push(`brightness(${f.brightness}%)`);
    if (f.contrast !== 100) parts.push(`contrast(${f.contrast}%)`);
    if (f.saturate !== 100) parts.push(`saturate(${f.saturate}%)`);
    if (f.hue) parts.push(`hue-rotate(${f.hue}deg)`);
    if (f.sepia) parts.push(`sepia(${f.sepia}%)`);
    if (f.grayscale) parts.push(`grayscale(${f.grayscale}%)`);
  }
  const blur = (f?.blur || 0) + extraBlur;
  if (blur > 0) parts.push(`blur(${blur}px)`);
  return parts.length ? parts.join(' ') : 'none';
}

const hexRgb = h => [1, 3, 5].map(i => parseInt(h.slice(i, i + 2), 16));

export class Player {
  constructor(canvas) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.els = new Map();      // clipId -> HTMLMediaElement
    this.bounds = new Map();   // clipId -> 畫面上的位置（命中測試用）
    this.playing = false;
    this.renderScale = 1;
    this.onEnded = null;
    this._raf = 0;
    this._drawQueued = false;
    this._fx = [];
    this.layer = document.createElement('canvas');
    this.proc = document.createElement('canvas');
    this.procCtx = this.proc.getContext('2d', { willReadFrequently: true });
    this.resize();
    store.on('ai-ready', () => this.requestDraw());
  }

  resize(scale = this.renderScale) {
    this.renderScale = scale;
    const { width, height } = store.project;
    this.canvas.width = Math.round(width * scale);
    this.canvas.height = Math.round(height * scale);
    this.layer.width = this.canvas.width; this.layer.height = this.canvas.height;
    this._fx = [];
    this.requestDraw();
  }
  // 特效用暫存畫布
  fxCanvas(i) {
    let c = this._fx[i];
    if (!c) { c = this._fx[i] = document.createElement('canvas'); c.width = this.canvas.width; c.height = this.canvas.height; }
    const g = c.getContext('2d');
    g.setTransform(1, 0, 0, 1, 0, 0);
    g.globalCompositeOperation = 'source-over';
    g.clearRect(0, 0, c.width, c.height);
    return c;
  }

  // ---------- 音訊 ----------
  ensureAudio() {
    if (this.ac) { if (this.ac.state === 'suspended') this.ac.resume(); return; }
    this.ac = new AudioContext();
    this.master = this.ac.createGain();
    this.monitor = this.ac.createGain();
    this.exportDest = this.ac.createMediaStreamDestination();
    this.master.connect(this.monitor).connect(this.ac.destination);
    this.master.connect(this.exportDest);
    for (const el of this.els.values()) this._connect(el);
  }
  _connect(el) {
    if (!this.ac || el._gain) return;
    const src = this.ac.createMediaElementSource(el);
    el._gain = this.ac.createGain();
    src.connect(el._gain).connect(this.master);
  }

  // ---------- 媒體元素 ----------
  elFor(clip) {
    let el = this.els.get(clip.id);
    if (el && el._mediaId === clip.mediaId) return el;
    if (el) this._dispose(clip.id);
    const media = store.media.get(clip.mediaId);
    if (!media) return null;
    el = document.createElement(clip.type === 'audio' ? 'audio' : 'video');
    el.preload = 'auto';
    el.playsInline = true;
    el.src = media.url;
    el._mediaId = clip.mediaId;
    el.addEventListener('seeked', () => this.requestDraw());
    el.addEventListener('loadeddata', () => this.requestDraw());
    this.els.set(clip.id, el);
    this._connect(el);
    return el;
  }
  _dispose(id) {
    const el = this.els.get(id);
    if (!el) return;
    el.pause();
    try { el._gain?.disconnect(); } catch {}
    el.removeAttribute('src'); el.load();
    this.els.delete(id);
  }

  // 入場/出場動畫係數
  animState(clip, local) {
    const s = { alpha: 1, scale: 1, dx: 0, dy: 0, rot: 0 };
    const { width: W, height: H } = store.project;
    const apply = (type, p) => {
      const e = ease(clamp(p, 0, 1));
      switch (type) {
        case 'fade': s.alpha *= e; break;
        case 'zoomIn': s.scale *= 0.5 + 0.5 * e; s.alpha *= e; break;
        case 'zoomOut': s.scale *= 1.6 - 0.6 * e; s.alpha *= e; break;
        case 'slideLeft': s.dx += (1 - e) * W * 0.6; s.alpha *= e; break;
        case 'slideRight': s.dx -= (1 - e) * W * 0.6; s.alpha *= e; break;
        case 'slideUp': s.dy += (1 - e) * H * 0.4; s.alpha *= e; break;
        case 'slideDown': s.dy -= (1 - e) * H * 0.4; s.alpha *= e; break;
        case 'spin': s.rot += (1 - e) * -180; s.scale *= 0.3 + 0.7 * e; s.alpha *= e; break;
      }
    };
    const ai = clip.animIn, ao = clip.animOut;
    if (ai && ai.type !== 'none' && local < ai.dur) apply(ai.type, local / ai.dur);
    const remain = clip.duration - local;
    if (ao && ao.type !== 'none' && remain < ao.dur) apply(ao.type, remain / ao.dur);
    return s;
  }

  audioGain(clip, track, local) {
    if (track?.muted) return 0;
    let g = valueAt(clip, 'volume', local) ?? 1;
    if (clip.fadeIn > 0 && local < clip.fadeIn) g *= local / clip.fadeIn;
    const remain = clip.duration - local;
    if (clip.fadeOut > 0 && remain < clip.fadeOut) g *= remain / clip.fadeOut;
    return clamp(g, 0, 4);
  }

  // ---------- 同步媒體元素到時間 t ----------
  sync(t) {
    const live = new Set();
    for (const clip of store.project.clips) {
      if (clip.type !== 'video' && clip.type !== 'audio') continue;
      live.add(clip.id);
      const el = this.elFor(clip);
      if (!el) continue;
      const track = store.track(clip.trackId);
      const end = clip.start + clip.duration;
      const active = t >= clip.start && t < end;
      if (!active) {
        if (!el.paused) el.pause();
        if (el.seeking) continue;
        // 預先定位：即將開始的片段停在首幀，剛結束的停在末幀（供轉場使用）
        if (t < clip.start && clip.start - t < 2) {
          if (Math.abs(el.currentTime - clip.in) > 0.05) el.currentTime = clip.in;
        } else if (t >= end && t - end < 2) {
          const last = clip.in + clip.duration * clip.speed - 0.04;
          if (Math.abs(el.currentTime - last) > 0.1) el.currentTime = last;
        }
        continue;
      }
      const local = t - clip.start;
      const src = clip.in + local * clip.speed;
      const rate = clamp(clip.speed, 0.0625, 16);
      if (el.playbackRate !== rate) el.playbackRate = rate;
      const gain = this.audioGain(clip, track, local);
      if (el._gain) el._gain.gain.value = gain;
      else el.volume = clamp(gain, 0, 1);
      if (this.playing) {
        if (el.paused) { el.currentTime = src; el.play().catch(() => {}); }
        else if (Math.abs(el.currentTime - src) > 0.3) el.currentTime = src;
      } else {
        if (!el.paused) el.pause();
        if (Math.abs(el.currentTime - src) > 0.02) el.currentTime = src;
      }
    }
    for (const id of [...this.els.keys()]) if (!live.has(id)) this._dispose(id);
  }

  // ---------- 繪製 ----------
  requestDraw() {
    if (this._drawQueued || this.playing) return;
    this._drawQueued = true;
    requestAnimationFrame(() => { this._drawQueued = false; this.draw(store.time); });
  }

  draw(t) {
    const { ctx } = this;
    const { width: W, height: H, background } = store.project;
    ctx.setTransform(this.renderScale, 0, 0, this.renderScale, 0, 0);
    ctx.globalAlpha = 1; ctx.filter = 'none'; ctx.globalCompositeOperation = 'source-over';
    ctx.fillStyle = background || '#000';
    ctx.fillRect(0, 0, W, H);
    this.bounds.clear();
    const tracks = store.project.tracks.filter(tr => tr.type !== 'audio');
    for (let i = tracks.length - 1; i >= 0; i--) {   // 由下往上疊
      const tr = tracks[i];
      if (tr.hidden) continue;
      const list = store.clipsOn(tr.id);
      if (tr.type === 'effect') {
        for (const c of list) if (t >= c.start && t < c.start + c.duration) applyEffect(this, c, t - c.start);
        ctx.setTransform(this.renderScale, 0, 0, this.renderScale, 0, 0);
        continue;
      }
      // 轉場
      const done = new Set();
      for (let k = 1; k < list.length; k++) {
        const A = list[k - 1], B = list[k];
        if (!B.transition || B.transition.type === 'none' || Math.abs(A.start + A.duration - B.start) > 1e-3) continue;
        const d = Math.min(B.transition.dur, A.duration, B.duration);
        const w0 = B.start - d / 2;
        if (t >= w0 && t < w0 + d) {
          drawTransition(this, A, B, (t - w0) / d, t, W, H);
          done.add(A.id); done.add(B.id);
        }
      }
      for (const clip of list) {
        if (done.has(clip.id) || t < clip.start || t >= clip.start + clip.duration) continue;
        this.drawClip(clip, t - clip.start, W, H);
      }
    }
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.globalAlpha = 1; ctx.filter = 'none';
  }

  // ov：轉場用的額外變換 {alpha, dx, dy, scale, blur}
  drawClip(clip, local, W, H, ov = {}) {
    const a = this.animState(clip, local);
    const alpha = clamp(valueAt(clip, 'opacity', local) * a.alpha * (ov.alpha ?? 1), 0, 1);
    const cx = W / 2 + valueAt(clip, 'x', local) + a.dx + (ov.dx || 0);
    const cy = H / 2 + valueAt(clip, 'y', local) + a.dy + (ov.dy || 0);
    const rot = ((valueAt(clip, 'rotation', local) + a.rot) * Math.PI) / 180;
    const scale = valueAt(clip, 'scale', local) * a.scale * (ov.scale ?? 1);

    if (clip.type === 'text') { this.bounds.set(clip.id, this.drawText(clip, cx, cy, rot, scale, alpha, ov.blur)); return; }
    if (clip.type === 'sticker') { this.bounds.set(clip.id, this.drawSticker(clip, local, cx, cy, rot, scale, alpha)); return; }

    let source = null, sw = 0, sh = 0;
    if (clip.type === 'video') {
      const el = this.els.get(clip.id);
      if (el && el.readyState >= 2) { source = el; sw = el.videoWidth; sh = el.videoHeight; }
    } else if (clip.type === 'image') {
      const m = store.media.get(clip.mediaId);
      if (m?.img?.complete && m.img.naturalWidth) { source = m.img; sw = m.img.naturalWidth; sh = m.img.naturalHeight; }
    }
    const media = store.media.get(clip.mediaId);
    const mw = sw || media?.width || 16, mh = sh || media?.height || 9;
    const cr = clip.crop || { l: 0, t: 0, r: 0, b: 0 };
    const fw = Math.max(0.05, 1 - cr.l - cr.r), fh = Math.max(0.05, 1 - cr.t - cr.b);
    const fit = Math.min(W / mw, H / mh);
    const dw = mw * fw * fit * scale, dh = mh * fh * fit * scale;
    // 裁剪後的中心偏移（保持未裁剪部分的位置不變）
    const ox = (cr.l - cr.r) / 2 * mw * fit * scale, oy = (cr.t - cr.b) / 2 * mh * fit * scale;
    const c0 = Math.cos(rot), s0 = Math.sin(rot);
    const bcx = cx + ox * c0 - oy * s0, bcy = cy + ox * s0 + oy * c0;
    this.bounds.set(clip.id, { cx: bcx, cy: bcy, w: dw, h: dh, rot });
    if (!source || alpha <= 0) return;

    let img = source, sx = cr.l * mw, sy = cr.t * mh, sWid = fw * mw, sHei = fh * mh;
    if (clip.chroma?.on || clip.removeBg) {
      img = this.process(clip, source, sx, sy, sWid, sHei);
      sx = 0; sy = 0; sWid = img.width; sHei = img.height;
    }
    const masked = clip.mask && clip.mask.type !== 'none';
    const target = masked ? this.layer.getContext('2d') : this.ctx;
    if (masked) {
      target.setTransform(1, 0, 0, 1, 0, 0);
      target.globalCompositeOperation = 'source-over';
      target.clearRect(0, 0, this.layer.width, this.layer.height);
      target.setTransform(this.renderScale, 0, 0, this.renderScale, 0, 0);
    }
    target.save();
    target.globalAlpha = masked ? 1 : alpha;
    target.filter = filterString(clip.filter, ov.blur || 0);
    target.translate(bcx, bcy);
    target.rotate(rot);
    target.drawImage(img, sx, sy, sWid, sHei, -dw / 2, -dh / 2, dw, dh);
    target.restore();
    if (masked) {
      this.applyMask(target, clip.mask, bcx, bcy, rot, dw, dh);
      const { ctx } = this;
      ctx.save();
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.globalAlpha = alpha;
      ctx.drawImage(this.layer, 0, 0);
      ctx.restore();
    }
  }

  // 色度摳圖 / 人像摳圖：輸出帶透明度的處理畫布
  process(clip, source, sx, sy, sw, sh) {
    const k = Math.min(1, 960 / Math.max(sw, sh));
    const w = Math.max(1, Math.round(sw * k)), h = Math.max(1, Math.round(sh * k));
    const c = this.proc, g = this.procCtx;
    if (c.width !== w || c.height !== h) { c.width = w; c.height = h; }
    g.globalCompositeOperation = 'source-over';
    g.clearRect(0, 0, w, h);
    g.drawImage(source, sx, sy, sw, sh, 0, 0, w, h);
    if (clip.removeBg) {
      const m = personMask(c);
      if (m) {
        g.globalCompositeOperation = 'destination-in';
        g.drawImage(m, 0, 0, w, h);
        g.globalCompositeOperation = 'source-over';
      }
    }
    if (clip.chroma?.on) {
      const img = g.getImageData(0, 0, w, h), d = img.data;
      const [kr, kg, kb] = hexRgb(clip.chroma.color);
      // 以色度（Cb/Cr）距離判斷，較不受亮度影響
      const kcb = -0.169 * kr - 0.331 * kg + 0.5 * kb, kcr = 0.5 * kr - 0.419 * kg - 0.081 * kb;
      const sim = clip.chroma.sim * 180, sm = Math.max(1, clip.chroma.smooth * 180);
      for (let i = 0; i < d.length; i += 4) {
        const r = d[i], gg = d[i + 1], b = d[i + 2];
        const cb = -0.169 * r - 0.331 * gg + 0.5 * b, crr = 0.5 * r - 0.419 * gg - 0.081 * b;
        const dist = Math.hypot(cb - kcb, crr - kcr);
        if (dist < sim) d[i + 3] = 0;
        else if (dist < sim + sm) {
          const f = (dist - sim) / sm;
          d[i + 3] *= f;
          // 去溢色：把綠色/主色壓低
          const avg = (r + b) / 2;
          if (kg > kr && kg > kb && gg > avg) d[i + 1] = avg + (gg - avg) * f;
        }
      }
      g.putImageData(img, 0, 0);
    }
    return c;
  }

  applyMask(g, m, cx, cy, rot, dw, dh) {
    g.save();
    g.globalCompositeOperation = m.invert ? 'destination-out' : 'destination-in';
    if (m.feather > 0) g.filter = `blur(${m.feather * this.renderScale}px)`;
    g.translate(cx, cy);
    g.rotate(rot);
    g.translate(m.x * dw, m.y * dh);
    g.rotate((m.rot * Math.PI) / 180);
    const w = m.w * dw, h = m.h * dh;
    g.fillStyle = '#fff';
    g.beginPath();
    switch (m.type) {
      case 'rect': g.rect(-w / 2, -h / 2, w, h); break;
      case 'circle': g.ellipse(0, 0, Math.max(1, w / 2), Math.max(1, h / 2), 0, 0, Math.PI * 2); break;
      case 'linear': g.rect(-BIG, -BIG, BIG * 2, BIG); break;
      case 'mirror': g.rect(-BIG, -h / 2, BIG * 2, h); break;
      case 'heart': {
        const s = Math.min(w, h) / 2;
        g.moveTo(0, s * 0.35);
        g.bezierCurveTo(0, s * 0.1, -s * 0.5, -s * 0.6, -s, -s * 0.1);
        g.bezierCurveTo(-s * 1.2, s * 0.4, -s * 0.2, s * 0.8, 0, s);
        g.bezierCurveTo(s * 0.2, s * 0.8, s * 1.2, s * 0.4, s, -s * 0.1);
        g.bezierCurveTo(s * 0.5, -s * 0.6, 0, s * 0.1, 0, s * 0.35);
        g.translate(0, 0);
        break;
      }
      case 'star': {
        const R = Math.min(w, h) / 2, r = R * 0.45;
        for (let i = 0; i < 10; i++) {
          const ang = -Math.PI / 2 + (i * Math.PI) / 5, rr = i % 2 ? r : R;
          g.lineTo(Math.cos(ang) * rr, Math.sin(ang) * rr);
        }
        g.closePath();
        break;
      }
    }
    g.fill();
    g.restore();
  }

  drawText(clip, cx, cy, rot, scale, alpha, extraBlur = 0) {
    const { ctx } = this;
    const size = clip.size * scale;
    const lines = String(clip.text ?? '').split('\n');
    ctx.save();
    ctx.font = `${clip.italic ? 'italic ' : ''}${clip.weight} ${size}px "${clip.font}", sans-serif`;
    const lh = size * clip.lineHeight;
    const widths = lines.map(l => ctx.measureText(l).width);
    const w = Math.max(10, ...widths) + size * 0.6;
    const h = lines.length * lh + size * 0.3;
    ctx.globalAlpha = alpha;
    ctx.filter = filterString(clip.filter, extraBlur);
    ctx.translate(cx, cy);
    ctx.rotate(rot);
    if (clip.bgOpacity > 0) {
      ctx.save();
      ctx.globalAlpha = alpha * clip.bgOpacity;
      ctx.fillStyle = clip.bgColor;
      const r = size * 0.2;
      ctx.beginPath();
      ctx.roundRect ? ctx.roundRect(-w / 2, -h / 2, w, h, r) : ctx.rect(-w / 2, -h / 2, w, h);
      ctx.fill();
      ctx.restore();
    }
    ctx.textAlign = clip.align;
    ctx.textBaseline = 'middle';
    const xAt = clip.align === 'left' ? -w / 2 + size * 0.3 : clip.align === 'right' ? w / 2 - size * 0.3 : 0;
    if (clip.shadow > 0) {
      ctx.shadowColor = 'rgba(0,0,0,.8)';
      ctx.shadowBlur = clip.shadow * scale;
      ctx.shadowOffsetY = clip.shadow * scale * 0.3;
    }
    lines.forEach((line, i) => {
      const y = -h / 2 + size * 0.15 + lh * (i + 0.5);
      if (clip.strokeWidth > 0) {
        ctx.lineJoin = 'round';
        ctx.lineWidth = clip.strokeWidth * scale * 2;
        ctx.strokeStyle = clip.strokeColor;
        ctx.strokeText(line, xAt, y);
        ctx.shadowColor = 'transparent';
      }
      ctx.fillStyle = clip.color;
      ctx.fillText(line, xAt, y);
    });
    ctx.restore();
    return { cx, cy, w, h, rot };
  }

  drawSticker(clip, local, cx, cy, rot, scale, alpha) {
    const { ctx } = this;
    const lp = stickerLoop(clip, local);
    const size = clip.size * scale * lp.k;
    const r = rot + (lp.rot * Math.PI) / 180;
    ctx.save();
    ctx.globalAlpha = alpha;
    ctx.filter = filterString(clip.filter);
    ctx.translate(cx, cy + lp.dy);
    ctx.rotate(r);
    ctx.font = `${size}px "Segoe UI Emoji", "Apple Color Emoji", "Noto Color Emoji", sans-serif`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(clip.emoji, 0, size * 0.05);
    ctx.restore();
    const b = clip.size * scale * 1.15;
    return { cx, cy: cy + lp.dy, w: b, h: b, rot: r };
  }

  // ---------- 播放控制 ----------
  play() {
    if (this.playing) return;
    this.ensureAudio();
    const dur = store.duration;
    if (!dur) return;
    if (store.time >= dur - 0.01) store.setTime(0);
    this.playing = true;
    store.emit('playstate', true);
    let last = performance.now();
    const tick = now => {
      if (!this.playing) return;
      const dt = Math.min(0.1, (now - last) / 1000);
      last = now;
      let t = store.time + dt;
      if (t >= store.duration) {
        t = store.duration;
        store.setTime(t);
        this.pause();
        this.onEnded?.();
        return;
      }
      store.setTime(t);
      this.sync(t);
      this.draw(t);
      this._raf = requestAnimationFrame(tick);
    };
    this.sync(store.time);
    this._raf = requestAnimationFrame(tick);
  }
  pause() {
    this.playing = false;
    cancelAnimationFrame(this._raf);
    for (const el of this.els.values()) el.pause();
    store.emit('playstate', false);
    this.sync(store.time);
    this.requestDraw();
  }
  toggle() { this.playing ? this.pause() : this.play(); }

  refresh() {
    if (this.playing) return;
    this.sync(store.time);
    this.requestDraw();
  }

  hitTest(px, py) {
    const sel = store.selection;
    const order = [...this.bounds.entries()].reverse();
    if (sel && this.bounds.has(sel)) order.unshift([sel, this.bounds.get(sel)]);
    for (const [id, b] of order) {
      const dx = px - b.cx, dy = py - b.cy;
      const c = Math.cos(-b.rot), s = Math.sin(-b.rot);
      const lx = dx * c - dy * s, ly = dx * s + dy * c;
      if (Math.abs(lx) <= b.w / 2 && Math.abs(ly) <= b.h / 2) return id;
    }
    return null;
  }

  async settle() {
    this.sync(store.time);
    const waits = [...this.els.values()].filter(el => el.seeking || el.readyState < 2)
      .map(el => new Promise(r => {
        const done = () => r();
        el.addEventListener('seeked', done, { once: true });
        el.addEventListener('loadeddata', done, { once: true });
        setTimeout(done, 2000);
      }));
    await Promise.all(waits);
  }
}
