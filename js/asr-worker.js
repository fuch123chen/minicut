// Whisper 語音辨識 Worker（transformers.js，模型首次使用時從 Hugging Face 下載並快取）
import { pipeline } from 'https://cdn.jsdelivr.net/npm/@huggingface/transformers@3';

let asr = null, current = null;

self.onmessage = async e => {
  const { audio, model, language } = e.data;
  try {
    if (!asr || current !== model) {
      self.postMessage({ type: 'progress', text: '載入模型中…' });
      asr = await pipeline('automatic-speech-recognition', model, {
        progress_callback: p => {
          if (p.status === 'progress' && p.total) {
            self.postMessage({ type: 'progress', text: `下載模型 ${p.file ?? ''} ${Math.round((p.loaded / p.total) * 100)}%` });
          }
        },
      });
      current = model;
    }
    self.postMessage({ type: 'progress', text: '語音辨識中…（長片段需要一些時間）' });
    const out = await asr(audio, {
      language: language === 'auto' ? undefined : language,
      task: 'transcribe',
      return_timestamps: true,
      chunk_length_s: 30,
      stride_length_s: 5,
    });
    self.postMessage({ type: 'done', chunks: out.chunks ?? [{ text: out.text, timestamp: [0, audio.length / 16000] }] });
  } catch (err) {
    self.postMessage({ type: 'error', message: err?.message ?? String(err) });
  }
};
