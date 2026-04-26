/**
 * LocalWhisperSTT — offline Speech-to-Text using @xenova/transformers Whisper
 *
 * Downloads and caches the model on first use (no API key needed).
 * Buffers incoming PCM audio and transcribes every CHUNK_DURATION_MS seconds.
 *
 * Interface matches GoogleSTT / RestSTT / DeepgramStreamingSTT:
 *   Events:  'transcript' ({ text, isFinal, confidence }), 'error' (Error)
 *   Methods: start(), stop(), write(chunk: Buffer),
 *            setSampleRate(), setAudioChannelCount(), setRecognitionLanguage(), setCredentials()
 *
 * Incoming audio is expected to be signed 16-bit little-endian PCM at this.sampleRate.
 * It is downsampled to 16 kHz mono before being fed to Whisper.
 */

import { EventEmitter } from 'events';
import path from 'path';
import { app } from 'electron';
import { RECOGNITION_LANGUAGES } from '../config/languages';

// How many ms of audio to accumulate before running inference
const CHUNK_DURATION_MS = 5_000;
const WHISPER_SAMPLE_RATE = 16_000;

export type LocalWhisperModelId =
  | 'Xenova/whisper-tiny'
  | 'Xenova/whisper-base'
  | 'Xenova/whisper-small';

export class LocalWhisperSTT extends EventEmitter {
  private pipe: any = null;
  private loadingPromise: Promise<void> | null = null;

  private isActive = false;
  private sampleRate = 48_000;
  private numChannels = 2;
  private whisperLanguage = 'english'; // Whisper language string (not BCP-47)

  private pcmBuffer: Buffer[] = [];
  private processTimer: NodeJS.Timeout | null = null;

  private modelId: LocalWhisperModelId;
  private modelCacheDir: string;

  constructor(model: LocalWhisperModelId = 'Xenova/whisper-base') {
    super();
    this.modelId = model;
    // Cache model next to existing RAG models so it survives updates
    this.modelCacheDir = path.join(
      app.isPackaged ? process.resourcesPath : path.join(__dirname, '../../../../resources'),
      'models',
    );
  }

  // ── Config setters ────────────────────────────────────────────────────────

  public setSampleRate(rate: number): void {
    this.sampleRate = rate;
  }

  public setAudioChannelCount(count: number): void {
    this.numChannels = count;
  }

  public setRecognitionLanguage(key: string): void {
    if (key === 'auto' || !key) {
      this.whisperLanguage = 'english'; // Whisper auto-detects when 'english' is omitted in task config
      return;
    }
    // Map the app's language key to the Whisper language name expected by the pipeline
    const config = RECOGNITION_LANGUAGES[key];
    if (config?.iso639) {
      // Xenova whisper accepts the ISO 639-1 code OR the full language name.
      this.whisperLanguage = config.iso639;
    }
  }

  /** No-op — local model needs no credentials */
  public setCredentials(_filePath: string): void {}

  /** Path to the directory where this model will be cached on disk */
  public getModelDir(): string {
    return path.join(this.modelCacheDir, ...this.modelId.split('/'));
  }

  /**
   * Pre-download the model without starting audio capture.
   * Useful for the "Download" button in Settings.
   */
  public async preload(): Promise<void> {
    await this.ensureLoaded();
  }

  // ── Lifecycle ─────────────────────────────────────────────────────────────

  public start(): void {
    if (this.isActive) return;
    this.isActive = true;
    console.log(`[LocalWhisperSTT] Starting (model=${this.modelId})`);
    // Kick off model load eagerly so it's ready before first chunk arrives
    this.ensureLoaded().catch((e) => this.emit('error', e));
    this.scheduleProcess();
  }

  public stop(): void {
    if (!this.isActive) return;
    this.isActive = false;
    if (this.processTimer) {
      clearTimeout(this.processTimer);
      this.processTimer = null;
    }
    // Flush any remaining audio
    this.processBuffer().catch(() => {});
    this.pcmBuffer = [];
    console.log('[LocalWhisperSTT] Stopped');
  }

  public write(chunk: Buffer): void {
    if (!this.isActive) return;
    this.pcmBuffer.push(chunk);
  }

  // ── Internals ─────────────────────────────────────────────────────────────

  private scheduleProcess(): void {
    if (!this.isActive) return;
    this.processTimer = setTimeout(async () => {
      try {
        await this.processBuffer();
      } catch (e: any) {
        this.emit('error', e);
      }
      this.scheduleProcess();
    }, CHUNK_DURATION_MS);
  }

  private async processBuffer(): Promise<void> {
    if (this.pcmBuffer.length === 0) return;

    const chunks = this.pcmBuffer.splice(0);
    const combined = Buffer.concat(chunks);

    const float32 = this.pcmToFloat32Mono16k(combined);
    // Need at least 100ms of audio to be worth transcribing
    if (float32.length < WHISPER_SAMPLE_RATE * 0.1) return;

    await this.ensureLoaded();

    try {
      const result = await this.pipe(float32, {
        language: this.whisperLanguage,
        task: 'transcribe',
      });

      const raw: string = (result?.text ?? '').trim();
      // Strip Whisper special tokens: [BLANK_AUDIO], [MUSIC], [NOISE], (music), etc.
      const text = raw
        .replace(/\[BLANK_AUDIO\]/gi, '')
        .replace(/\[MUSIC\]/gi, '')
        .replace(/\[NOISE\]/gi, '')
        .replace(/\[INAUDIBLE\]/gi, '')
        .replace(/\(music\)/gi, '')
        .replace(/\(applause\)/gi, '')
        .replace(/\(noise\)/gi, '')
        .trim();

      if (text) {
        this.emit('transcript', { text, isFinal: true, confidence: 1.0 });
      }
    } catch (e: any) {
      this.emit('error', new Error(`[LocalWhisperSTT] Inference error: ${e?.message}`));
    }
  }

  /**
   * Convert raw signed-16-bit LE PCM (at this.sampleRate, this.numChannels)
   * → Float32 mono at 16 kHz for Whisper.
   */
  private pcmToFloat32Mono16k(pcm: Buffer): Float32Array {
    const bytesPerSample = 2; // int16
    const bytesPerFrame = bytesPerSample * this.numChannels;
    const totalFrames = Math.floor(pcm.length / bytesPerFrame);
    const targetFrames = Math.floor(totalFrames * WHISPER_SAMPLE_RATE / this.sampleRate);
    const out = new Float32Array(targetFrames);

    const ratio = this.sampleRate / WHISPER_SAMPLE_RATE;

    for (let i = 0; i < targetFrames; i++) {
      const srcFrame = Math.min(Math.floor(i * ratio), totalFrames - 1);
      let sum = 0;
      for (let c = 0; c < this.numChannels; c++) {
        const offset = srcFrame * bytesPerFrame + c * bytesPerSample;
        if (offset + 1 < pcm.length) {
          sum += pcm.readInt16LE(offset);
        }
      }
      out[i] = (sum / this.numChannels) / 32768.0;
    }

    return out;
  }

  private async ensureLoaded(): Promise<void> {
    if (this.pipe) return;
    if (this.loadingPromise) {
      await this.loadingPromise;
      return;
    }

    this.loadingPromise = (async () => {
      console.log(`[LocalWhisperSTT] Loading model ${this.modelId} — first run may download ~150-300MB…`);

      // new Function() trick required for ESM-only @xenova/transformers in a CJS context
      const { pipeline, env } = await (
        new Function('return import("@xenova/transformers")')()
      ) as typeof import('@xenova/transformers');

      // Allow remote download on first use; subsequent launches use the cache
      env.allowRemoteModels = true;
      env.cacheDir = this.modelCacheDir;

      this.pipe = await pipeline('automatic-speech-recognition', this.modelId);
      console.log(`[LocalWhisperSTT] Model ready`);
    })();

    try {
      await this.loadingPromise;
    } catch (e) {
      this.loadingPromise = null;
      throw e;
    }
  }
}
