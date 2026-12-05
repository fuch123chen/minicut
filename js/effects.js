// 轉場、畫面特效、貼紙
export const TRANSITIONS = [
  ['dissolve', '疊化'], ['fadeBlack', '閃黑'], ['fadeWhite', '閃白'], ['wipeLeft', '向左擦除'],
  ['wipeUp', '向上擦除'], ['push', '推移'], ['zoom', '拉近'], ['circle', '圓形展開'], ['blur', '模糊'],
];
export const EFFECTS = [
  ['vignette', '暗角'], ['grain', '顆粒'], ['glitch', '故障'], ['rgb', 'RGB 分離'], ['shake', '震動'],
  ['flash', '閃光'], ['vhs', 'VHS'], ['letterbox', '寬銀幕'], ['pulse', '心跳'], ['oldfilm', '老電影'],
];
export const STICKERS = ['⭐', '❤️', '🔥', '😂', '😍', '👍', '🎉', '✨', '💯', '👀', '🤔', '😎', '🥳', '💥', '⚡', '🌈',
  '🎵', '📍', '👉', '❗', '❓', '✅', '❌', '🐱', '🐶', '🍀', '🌸', '☀️', '🌙', '💡', '🎬', '📢'];
export const STICKER_LOOPS = [['none', '無'], ['bounce', '彈跳'], ['spin', '旋轉'], ['pulse', '脈動'], ['swing', '搖擺'], ['float', '漂浮']];

// 可重現的亂數（依整數種子）
const rand = seed => { const x = Math.sin(seed * 12.9898 + 78.233) * 43758.5453; return x - Math.floor(x); };

// ---------- 轉場 ----------
// A：前一片段、B：後一片段、p：0→1 進度
export function drawTransition(player, A, B, p, t, W, H) {
  const { ctx } = player;
  const la = Math.min(t - A.start, A.duration - 1e-3);
  const lb = Math.max(0, t - B.start);
  const type = B.transition.type;
  const draw = (c, l, ov) => player.drawClip(c, l, W, H, ov);
  switch (type) {
    case 'fadeBlack':
    case 'fadeWhite': {
      if (p < 0.5) draw(A, la, {}); else draw(B, lb, {});
      ctx.save();
      ctx.globalAlpha = 1 - Math.abs(p - 0.5) * 2;
      ctx.fillStyle = type === 'fadeBlack' ? '#000' : '#fff';
      ctx.fillRect(0, 0, W, H);
      ctx.restore();
      break;
    }
    case 'wipeLeft':
    case 'wipeUp':
    case 'circle': {
      draw(A, la, {});
      ctx.save();
      ctx.beginPath();
      if (type === 'wipeLeft') ctx.rect(W * (1 - p), 0, W * p, H);
      else if (type === 'wipeUp') ctx.rect(0, H * (1 - p), W, H * p);
      else ctx.arc(W / 2, H / 2, Math.hypot(W, H) / 2 * p, 0, Math.PI * 2);
      ctx.clip();
      draw(B, lb, {});
      ctx.restore();
      break;
    }
    case 'push':
      draw(A, la, { dx: -W * p });
      draw(B, lb, { dx: W * (1 - p) });
      break;
    case 'zoom':
      draw(A, la, { scale: 1 + p * 0.8, alpha: 1 - p });
      draw(B, lb, { scale: 0.6 + 0.4 * p, alpha: p });
      break;
    case 'blur':
      draw(A, la, { blur: p * 24, alpha: 1 - p });
      draw(B, lb, { blur: (1 - p) * 24, alpha: p });
      break;
    default: // dissolve
      draw(A, la, {});
      draw(B, lb, { alpha: p });
  }
}

// ---------- 特效（作用於下方所有軌道已合成的畫面）----------
let noiseTiles;
function noise() {
  if (noiseTiles) return noiseTiles;
  noiseTiles = [];
  for (let n = 0; n < 4; n++) {
    const c = document.createElement('canvas'); c.width = c.height = 256;
    const g = c.getContext('2d'), img = g.createImageData(256, 256);
    for (let i = 0; i < img.data.length; i += 4) {
      const v = Math.random() * 255;
      img.data[i] = img.data[i + 1] = img.data[i + 2] = v; img.data[i + 3] = 255;
    }
    g.putImageData(img, 0, 0);
    noiseTiles.push(c);
  }
  return noiseTiles;
}

export function applyEffect(player, clip, local) {
  const { ctx, canvas } = player;
  const cw = canvas.width, ch = canvas.height;
  const I = clip.intensity ?? 0.7;
  const frame = Math.floor(local * 24);
  const copy = () => {
    const fx = player.fxCanvas(0);
    fx.getContext('2d').drawImage(canvas, 0, 0);
    return fx;
  };
  ctx.save();
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  const vignette = amt => {
    const g = ctx.createRadialGradient(cw / 2, ch / 2, Math.min(cw, ch) * 0.3, cw / 2, ch / 2, Math.hypot(cw, ch) / 2);
    g.addColorStop(0, 'rgba(0,0,0,0)');
    g.addColorStop(1, `rgba(0,0,0,${amt})`);
    ctx.fillStyle = g; ctx.fillRect(0, 0, cw, ch);
  };
  const grain = amt => {
    const tile = noise()[frame % 4];
    ctx.globalAlpha = amt;
    ctx.globalCompositeOperation = 'overlay';
    ctx.fillStyle = ctx.createPattern(tile, 'repeat');
    ctx.translate(-rand(frame) * 256, -rand(frame + 1) * 256);
    ctx.fillRect(0, 0, cw + 256, ch + 256);
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.globalAlpha = 1; ctx.globalCompositeOperation = 'source-over';
  };
  const rgbSplit = d => {
    const src = copy();
    const red = player.fxCanvas(1), cyan = player.fxCanvas(2);
    for (const [cv, color] of [[red, '#f00'], [cyan, '#0ff']]) {
      const g = cv.getContext('2d');
      g.globalCompositeOperation = 'source-over'; g.drawImage(src, 0, 0);
      g.globalCompositeOperation = 'multiply'; g.fillStyle = color; g.fillRect(0, 0, cw, ch);
      g.globalCompositeOperation = 'source-over';
    }
    ctx.fillStyle = '#000'; ctx.fillRect(0, 0, cw, ch);
    ctx.globalCompositeOperation = 'lighter';
    ctx.drawImage(cyan, -d, 0);
    ctx.drawImage(red, d, 0);
    ctx.globalCompositeOperation = 'source-over';
  };
  switch (clip.effect) {
    case 'vignette': vignette(I); break;
    case 'grain': grain(I * 0.5); break;
    case 'rgb': rgbSplit(Math.round(cw * 0.012 * I * (0.6 + 0.4 * Math.sin(local * 6)))); break;
    case 'glitch': {
      const strong = rand(frame * 3) < 0.35 + I * 0.4;
      if (!strong) break;
      rgbSplit(Math.round(cw * 0.01 * I * rand(frame)));
      const src = copy();
      const n = 3 + Math.floor(rand(frame + 7) * 6);
      for (let i = 0; i < n; i++) {
        const y = rand(frame * 7 + i) * ch, h = (0.02 + rand(frame * 11 + i) * 0.08) * ch;
        const dx = (rand(frame * 13 + i) - 0.5) * cw * 0.15 * I;
        ctx.drawImage(src, 0, y, cw, h, dx, y, cw, h);
      }
      break;
    }
    case 'shake': {
      const src = copy();
      const s = Math.floor(local * 30);
      const dx = (rand(s) - 0.5) * cw * 0.04 * I, dy = (rand(s + 99) - 0.5) * ch * 0.04 * I;
      const k = 1 + 0.05 * I;
      ctx.fillStyle = '#000'; ctx.fillRect(0, 0, cw, ch);
      ctx.drawImage(src, (cw - cw * k) / 2 + dx, (ch - ch * k) / 2 + dy, cw * k, ch * k);
      break;
    }
    case 'flash': {
      const a = Math.pow(Math.max(0, Math.sin(local * Math.PI * 2.5)), 8) * I;
      ctx.fillStyle = `rgba(255,255,255,${a})`; ctx.fillRect(0, 0, cw, ch);
      break;
    }
    case 'vhs': {
      rgbSplit(Math.max(1, Math.round(cw * 0.003 * I)));
      ctx.fillStyle = `rgba(0,0,0,${0.25 * I})`;
      const step = Math.max(2, Math.round(ch / 270));
      for (let y = 0; y < ch; y += step * 2) ctx.fillRect(0, y, cw, step);
      const by = ((local * 0.25) % 1) * ch;
      ctx.fillStyle = `rgba(255,255,255,${0.08 * I})`; ctx.fillRect(0, by, cw, ch * 0.05);
      grain(0.15 * I);
      break;
    }
    case 'letterbox': {
      const bar = ch * 0.13 * I;
      ctx.fillStyle = '#000'; ctx.fillRect(0, 0, cw, bar); ctx.fillRect(0, ch - bar, cw, bar);
      break;
    }
    case 'pulse': {
      const src = copy();
      const k = 1 + 0.08 * I * Math.pow(Math.max(0, Math.sin(local * Math.PI * 2 * 1.2)), 6);
      ctx.drawImage(src, (cw - cw * k) / 2, (ch - ch * k) / 2, cw * k, ch * k);
      break;
    }
    case 'oldfilm': {
      const src = copy();
      const flicker = 0.9 + rand(frame) * 0.15;
      ctx.filter = `sepia(${0.8 * I}) contrast(1.1) brightness(${flicker})`;
      ctx.drawImage(src, 0, 0);
      ctx.filter = 'none';
      grain(0.35 * I);
      vignette(0.8 * I);
      ctx.fillStyle = 'rgba(30,20,10,.5)';
      for (let i = 0; i < 2; i++) if (rand(frame * 5 + i) < 0.5) ctx.fillRect(rand(frame * 17 + i) * cw, 0, Math.max(1, cw / 900), ch);
      break;
    }
  }
  ctx.restore();
}

// ---------- 貼紙 ----------
export function stickerLoop(clip, local) {
  const w = local * Math.PI * 2;
  switch (clip.loop) {
    case 'bounce': return { dy: -Math.abs(Math.sin(w * 1.2)) * clip.size * 0.25, rot: 0, k: 1 };
    case 'spin': return { dy: 0, rot: (local * 180) % 360, k: 1 };
    case 'pulse': return { dy: 0, rot: 0, k: 1 + 0.12 * Math.sin(w * 1.5) };
    case 'swing': return { dy: 0, rot: 15 * Math.sin(w), k: 1 };
    case 'float': return { dy: Math.sin(w * 0.6) * clip.size * 0.12, rot: 0, k: 1 };
    default: return { dy: 0, rot: 0, k: 1 };
  }
}
