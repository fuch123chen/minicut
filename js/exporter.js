// 匯出：canvas.captureStream + Web Audio 混音 → MediaRecorder（即時錄製）
import { store } from './state.js';

const CANDIDATES = [
  ['mp4', 'video/mp4;codecs=avc1.640028,mp4a.40.2'],
  ['mp4', 'video/mp4;codecs=avc1,mp4a.40.2'],
  ['mp4', 'video/mp4'],
  ['webm', 'video/webm;codecs=vp9,opus'],
  ['webm', 'video/webm;codecs=vp8,opus'],
  ['webm', 'video/webm'],
];

export function supportedFormats() {
  if (typeof MediaRecorder === 'undefined') return [];
  return CANDIDATES.filter(([, m]) => MediaRecorder.isTypeSupported(m));
}

export async function exportVideo(player, { scale, fps, mime, ext, bitrate, filename, onProgress, signal }) {
  const total = store.duration;
  if (!total) throw new Error('時間軸上沒有內容');
  if (player.playing) player.pause();
  player.ensureAudio();
  await Promise.race([player.ac.resume(), new Promise(r => setTimeout(r, 800))]);
  const withAudio = player.ac.state === 'running';
  const prevScale = player.renderScale;
  player.resize(scale);
  player.monitor.gain.value = 0;       // 匯出時不從喇叭播放

  store.setTime(0);
  await player.settle();
  player.draw(0);

  const stream = player.canvas.captureStream(fps);
  // 音訊環境未啟動（缺少使用者手勢）時只輸出畫面，避免 MP4 封裝器等待音訊而產生空檔
  if (withAudio) for (const tr of player.exportDest.stream.getAudioTracks()) stream.addTrack(tr);
  else console.warn('AudioContext 未啟動，本次匯出不含音訊');
  const rec = new MediaRecorder(stream, { mimeType: mime, videoBitsPerSecond: bitrate, audioBitsPerSecond: 192000 });
  const chunks = [];
  rec.ondataavailable = e => { if (e.data.size) chunks.push(e.data); };
  const stopped = new Promise(r => { rec.onstop = r; });

  const offTime = e => onProgress?.(Math.min(1, e.detail / total));
  store.addEventListener('time', offTime);
  let cancelled = false;
  const finished = new Promise(resolve => {
    player.onEnded = resolve;
    signal?.addEventListener('abort', () => { cancelled = true; player.pause(); resolve(); });
  });

  rec.start(250);
  player.play();
  await finished;
  // 多錄一點點確保最後一幀寫入
  await new Promise(r => setTimeout(r, 150));
  rec.stop();
  await stopped;

  store.removeEventListener('time', offTime);
  player.onEnded = null;
  player.monitor.gain.value = 1;
  stream.getVideoTracks().forEach(t => t.stop());
  player.resize(prevScale);
  if (cancelled) return null;

  const blob = new Blob(chunks, { type: mime.split(';')[0] });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `${filename || 'MiniCut'}.${ext}`;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 60_000);
  return blob;
}
