/**
 * WhisperCppSTT — Real-time STT via persistent whisper-server HTTP + adaptive chunking
 *
 * Architecture:
 *   start()  → launches whisper-server ONCE; model stays in Metal GPU memory
 *   write()  → ALWAYS buffers PCM (even during server startup)
 *   timer    → polls every CHECK_INTERVAL_MS; flushes when:
 *               (a) last SILENCE_TAIL_MS is silent AND total >= MIN_AUDIO_MS, OR
 *               (b) total >= MAX_AUDIO_MS (force flush)
 *   stop()   → flushes remaining audio, kills server
 *
 * Server flags: --suppress-nst --no-context --beam-size -1
 * Per-request:  temperature=0.0
 */

import { EventEmitter } from 'events';
import path from 'path';
import fs from 'fs';
import os from 'os';
import net from 'net';
import https from 'https';
import { ChildProcess, spawn } from 'child_process';
import { app } from 'electron';

// ── Tuning constants ─────────────────────────────────────────────────────────

const WHISPER_SAMPLE_RATE     = 16_000;
const CHECK_INTERVAL_MS       = 300;   // polling interval
const MIN_AUDIO_MS            = 1_000; // don't send < 1 s — whisper hallucinates on very short audio
const MAX_AUDIO_MS            = 8_000; // force-flush at 8 s regardless of silence
const SILENCE_TAIL_MS         = 700;   // if last 700 ms is silent → flush early
const SILENCE_RMS_THRESHOLD   = 0.005; // RMS below this = silence
const SERVER_READY_TIMEOUT_MS = 30_000;

export type WhisperCppModelId =
  | 'tiny'
  | 'tiny.en'
  | 'base'
  | 'base.en'
  | 'small'
  | 'small.en';

const MODEL_SIZES: Record<WhisperCppModelId, string> = {
  'tiny':     '~75 MB',
  'tiny.en':  '~75 MB',
  'base':     '~142 MB',
  'base.en':  '~142 MB',
  'small':    '~466 MB',
  'small.en': '~466 MB',
};

// ── Helpers ───────────────────────────────────────────────────────────────────

function findFreePort(startPort = 18080): Promise<number> {
  return new Promise((resolve, reject) => {
    let port = startPort;
    const tryPort = () => {
      const srv = net.createServer();
      srv.listen(port, '127.0.0.1', () => {
        const p = (srv.address() as net.AddressInfo).port;
        srv.close(() => resolve(p));
      });
      srv.on('error', () => {
        if (++port < startPort + 20) tryPort();
        else reject(new Error('No free port for whisper-server'));
      });
    };
    tryPort();
  });
}

function findServerBinary(): string {
  const candidates = [
    path.join(__dirname, '..', '..', '..', 'node_modules', 'nodejs-whisper', 'cpp', 'whisper.cpp', 'build', 'bin', 'whisper-server'),
    path.join(process.cwd(), 'node_modules', 'nodejs-whisper', 'cpp', 'whisper.cpp', 'build', 'bin', 'whisper-server'),
    path.join(process.resourcesPath || '', 'whisper-server'),
  ];
  for (const p of candidates) if (fs.existsSync(p)) return p;
  throw new Error('whisper-server binary not found. Run: npm install');
}

function downloadFile(url: string, dest: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const tmp = dest + '.download';
    const file = fs.createWriteStream(tmp);
    const request = (u: string) => {
      https.get(u, { headers: { 'User-Agent': 'natively-whisper/1.0' } }, (res) => {
        if (res.statusCode === 301 || res.statusCode === 302) {
          file.close(); return request(res.headers.location!);
        }
        if (res.statusCode !== 200) {
          return reject(new Error(`Download failed: HTTP ${res.statusCode}`));
        }
        res.pipe(file);
        file.on('finish', () => file.close(() => { fs.renameSync(tmp, dest); resolve(); }));
      }).on('error', (e) => { fs.unlink(tmp, () => {}); reject(e); });
    };
    request(url);
  });
}

// ── Class ─────────────────────────────────────────────────────────────────────

export class WhisperCppSTT extends EventEmitter {
  private isActive    = false;
  private sampleRate  = 48_000;
  private numChannels = 2;
  private language    = 'en';

  // PCM buffer — always accumulates, even before server is ready
  private pcmBuffer: Buffer[] = [];

  // Inference queue — don't drop utterances if inference is running
  private inferenceQueue: Buffer[] = [];
  private inferenceRunning = false;

  private checkTimer: NodeJS.Timeout | null = null;

  // Server
  private serverProcess: ChildProcess | null = null;
  private serverPort  = 0;
  private serverReady = false;

  private modelId: WhisperCppModelId;
  private modelRootPath: string;

  constructor(model: WhisperCppModelId = 'base') {
    super();
    this.modelId = model;
    this.modelRootPath = path.join(
      app.isPackaged ? process.resourcesPath : path.join(__dirname, '../../../../resources'),
      'models',
      'whisper-cpp',
    );
    if (!fs.existsSync(this.modelRootPath)) {
      fs.mkdirSync(this.modelRootPath, { recursive: true });
    }
  }

  // ── Config ──────────────────────────────────────────────────────────────────

  public setSampleRate(rate: number): void { this.sampleRate = rate; }
  public setAudioChannelCount(count: number): void { this.numChannels = count; }
  public setRecognitionLanguage(key: string): void {
    this.language = !key || key === 'auto' ? 'auto' : key.split('-')[0];
  }
  public setCredentials(_: string): void {}

  public getModelDir(): string { return this.modelRootPath; }
  public getModelFilePath(): string {
    return path.join(this.modelRootPath, `ggml-${this.modelId}.bin`);
  }
  public isModelDownloaded(): boolean { return fs.existsSync(this.getModelFilePath()); }

  public async preload(): Promise<void> {
    if (this.isModelDownloaded()) {
      console.log(`[WhisperCppSTT] Model already present: ${this.getModelFilePath()}`);
      return;
    }
    console.log(`[WhisperCppSTT] Downloading model ${this.modelId} (${MODEL_SIZES[this.modelId]})…`);
    const url = `https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-${this.modelId}.bin`;
    await downloadFile(url, this.getModelFilePath());
    console.log('[WhisperCppSTT] Model download complete.');
  }

  // ── Lifecycle ────────────────────────────────────────────────────────────────

  public start(): void {
    if (this.isActive) return;
    if (!this.isModelDownloaded()) {
      this.emit('error', new Error('[WhisperCppSTT] Model not downloaded. Call preload() first.'));
      return;
    }
    this.isActive = true;
    this.pcmBuffer = [];
    this.inferenceQueue = [];
    this.inferenceRunning = false;

    this.launchServer()
      .then(() => {
        this.serverReady = true;
        console.log('[WhisperCppSTT] Server ready on port', this.serverPort);
        this.scheduleCheck();
      })
      .catch((e) => { this.isActive = false; this.emit('error', e); });
  }

  public stop(): void {
    if (!this.isActive) return;
    this.isActive = false;
    if (this.checkTimer) { clearTimeout(this.checkTimer); this.checkTimer = null; }

    // Flush anything remaining
    if (this.pcmBuffer.length > 0 && this.serverReady) {
      const raw = Buffer.concat(this.pcmBuffer.splice(0));
      const samples = this.rawToFloat32Mono16k(raw);
      if (samples.length >= MIN_AUDIO_MS * WHISPER_SAMPLE_RATE / 1000) {
        this.enqueueInference(samples).catch(() => {});
      }
    }

    setTimeout(() => this.killServer(), 2000);
  }

  /** Always buffer — never drop audio */
  public write(chunk: Buffer): void {
    if (!this.isActive) return;
    this.pcmBuffer.push(chunk);
  }

  // ── Check loop ───────────────────────────────────────────────────────────────

  private scheduleCheck(): void {
    if (!this.isActive) return;
    this.checkTimer = setTimeout(() => {
      this.maybeFlush();
      this.scheduleCheck();
    }, CHECK_INTERVAL_MS);
  }

  private maybeFlush(): void {
    if (!this.serverReady || this.pcmBuffer.length === 0) return;

    // Peek at the full buffer without consuming it
    const raw = Buffer.concat(this.pcmBuffer);
    const samples = this.rawToFloat32Mono16k(raw);
    const totalMs = (samples.length / WHISPER_SAMPLE_RATE) * 1000;

    if (totalMs < MIN_AUDIO_MS) return; // not enough audio yet

    // Check if last SILENCE_TAIL_MS is quiet
    const tailSamples = Math.round(SILENCE_TAIL_MS * WHISPER_SAMPLE_RATE / 1000);
    const tail = samples.slice(Math.max(0, samples.length - tailSamples));
    const tailRms = this.rms(tail);
    const isSilentTail = tailRms < SILENCE_RMS_THRESHOLD;

    // Also check overall RMS — if the WHOLE chunk is silent, skip
    const overallRms = this.rms(samples);
    if (overallRms < SILENCE_RMS_THRESHOLD) {
      // Clear the silent buffer so it doesn't grow unboundedly
      this.pcmBuffer = [];
      return;
    }

    const shouldFlush = isSilentTail || totalMs >= MAX_AUDIO_MS;
    if (!shouldFlush) return;

    // Consume buffer
    this.pcmBuffer = [];
    console.log(
      `[WhisperCppSTT] Flush: ${totalMs.toFixed(0)}ms, tailRms=${tailRms.toFixed(4)}, overallRms=${overallRms.toFixed(4)}`,
    );
    this.enqueueInference(samples).catch(() => {});
  }

  // ── Inference queue ──────────────────────────────────────────────────────────

  private async enqueueInference(samples: Float32Array): Promise<void> {
    // Don't queue more than 2 pending utterances
    if (this.inferenceQueue.length >= 2) {
      console.warn('[WhisperCppSTT] Inference queue full — dropping oldest');
      this.inferenceQueue.shift();
    }
    // Store as raw wav bytes to avoid holding large Float32Arrays
    const wav = this.float32ToWav(samples, WHISPER_SAMPLE_RATE);
    this.inferenceQueue.push(wav);

    if (!this.inferenceRunning) {
      this.inferenceRunning = true;
      try {
        while (this.inferenceQueue.length > 0) {
          const wavBuf = this.inferenceQueue.shift()!;
          await this.runInference(wavBuf);
        }
      } finally {
        this.inferenceRunning = false;
      }
    }
  }

  // ── Server ───────────────────────────────────────────────────────────────────

  private async launchServer(): Promise<void> {
    this.serverPort = await findFreePort();
    const binary = findServerBinary();
    const modelPath = this.getModelFilePath();

    const args = [
      '--model', modelPath,
      '--port', String(this.serverPort),
      '--host', '127.0.0.1',
      '--threads', String(Math.min(4, os.cpus().length)),
      '--best-of', '1',
      '--beam-size', '-1',    // greedy — faster and fewer beam-search hallucinations
      '--suppress-nst',       // suppress non-speech tokens ("uh", "[BLANK]", etc.)
      '--no-context',         // each request independent — no cross-utterance bleed
    ];
    if (this.language !== 'auto') args.push('--language', this.language);

    const env = {
      ...process.env,
      PATH: `/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:${process.env.PATH || ''}`,
    };

    console.log(`[WhisperCppSTT] Launching whisper-server on port ${this.serverPort} model=${this.modelId}`);
    this.serverProcess = spawn(binary, args, { env, stdio: ['ignore', 'pipe', 'pipe'] });
    this.serverProcess.stdout?.on('data', (d: Buffer) =>
      process.stdout.write(`[whisper-server] ${d}`));
    this.serverProcess.stderr?.on('data', (d: Buffer) =>
      process.stderr.write(`[whisper-server] ${d}`));
    this.serverProcess.on('exit', (code) => {
      this.serverReady = false;
      if (this.isActive) {
        console.warn(`[WhisperCppSTT] Server exited (code=${code}), restarting…`);
        this.launchServer()
          .then(() => { this.serverReady = true; })
          .catch((e) => this.emit('error', e));
      }
    });

    await this.waitForServer();
  }

  private waitForServer(): Promise<void> {
    const deadline = Date.now() + SERVER_READY_TIMEOUT_MS;
    return new Promise((resolve, reject) => {
      const poll = () => {
        if (Date.now() > deadline)
          return reject(new Error('Timed out waiting for whisper-server'));
        const sock = net.createConnection(this.serverPort, '127.0.0.1');
        sock.on('connect', () => { sock.destroy(); resolve(); });
        sock.on('error', () => setTimeout(poll, 300));
      };
      setTimeout(poll, 800);
    });
  }

  private killServer(): void {
    this.serverReady = false;
    if (this.serverProcess) {
      try { this.serverProcess.kill('SIGTERM'); } catch {}
      this.serverProcess = null;
    }
  }

  // ── Inference ────────────────────────────────────────────────────────────────

  private async runInference(wavBuf: Buffer): Promise<void> {
    if (!this.serverReady) return;

    const tmpWav = path.join(os.tmpdir(), `whisper-cpp-${Date.now()}-${Math.random().toString(36).slice(2)}.wav`);
    try {
      fs.writeFileSync(tmpWav, wavBuf);

      const form = new FormData();
      form.append('file', new Blob([fs.readFileSync(tmpWav)], { type: 'audio/wav' }), 'audio.wav');
      form.append('response_format', 'json');
      form.append('temperature', '0.0');
      if (this.language !== 'auto') form.append('language', this.language);

      const res = await fetch(`http://127.0.0.1:${this.serverPort}/inference`, {
        method: 'POST',
        body: form,
        signal: AbortSignal.timeout(15_000),
      });

      if (!res.ok) throw new Error(`whisper-server HTTP ${res.status}`);

      const json: any = await res.json();
      const text = this.filterText(json);
      if (text) {
        console.log(`[WhisperCppSTT] → "${text}"`);
        this.emit('transcript', { text, isFinal: true, confidence: 1.0 });
      }
    } catch (e: any) {
      const msg = e?.message ?? String(e);
      console.warn(`[WhisperCppSTT] Inference error: ${msg}`);
      if (this.isActive && (msg.includes('ECONNREFUSED') || msg.includes('fetch failed'))) {
        this.serverReady = false;
        this.launchServer()
          .then(() => { this.serverReady = true; })
          .catch((err) => this.emit('error', err));
      }
    } finally {
      try { fs.unlinkSync(tmpWav); } catch {}
    }
  }

  // ── Text filtering ────────────────────────────────────────────────────────────

  private filterText(json: any): string {
    let raw = '';
    if (Array.isArray(json?.transcription)) {
      raw = json.transcription.map((s: any) => String(s.text ?? '')).join(' ');
    } else if (typeof json?.text === 'string') {
      raw = json.text;
    } else if (typeof json === 'string') {
      raw = json;
    }

    const cleaned = raw
      .replace(/\[\d{2}:\d{2}:\d{2}[.,]\d{3}\s*(?:-->|→)\s*\d{2}:\d{2}:\d{2}[.,]\d{3}\]/g, '')
      .replace(/\[BLANK_AUDIO\]/gi, '')
      .replace(/\[MUSIC\]/gi, '')
      .replace(/\[NOISE\]/gi, '')
      .replace(/\[INAUDIBLE\]/gi, '')
      .replace(/\[_BEG_\]/gi, '')
      .replace(/\([^)]{1,40}\)/g, '') // (keyboard clicking), (wind), etc.
      .replace(/\n+/g, ' ')
      .replace(/\s{2,}/g, ' ')
      .trim();

    // Hallucination guard: single word repeating > 4 times consecutively → discard
    const words = cleaned.split(' ').filter(Boolean);
    let run = 1;
    for (let i = 1; i < words.length; i++) {
      run = words[i].toLowerCase() === words[i - 1].toLowerCase() ? run + 1 : 1;
      if (run > 4) return '';
    }

    return cleaned;
  }

  // ── DSP ───────────────────────────────────────────────────────────────────────

  /** Convert raw input PCM (any rate, any channels, 16-bit LE) to float32 mono @16kHz */
  private rawToFloat32Mono16k(pcm: Buffer): Float32Array {
    const bytesPerSample = 2;
    const bytesPerFrame  = bytesPerSample * this.numChannels;
    const inputFrames    = Math.floor(pcm.length / bytesPerFrame);
    const targetFrames   = Math.floor(inputFrames * WHISPER_SAMPLE_RATE / this.sampleRate);
    const out            = new Float32Array(targetFrames);
    const ratio          = this.sampleRate / WHISPER_SAMPLE_RATE;

    for (let i = 0; i < targetFrames; i++) {
      const srcFrame = Math.min(Math.floor(i * ratio), inputFrames - 1);
      let sum = 0;
      for (let c = 0; c < this.numChannels; c++) {
        const off = srcFrame * bytesPerFrame + c * bytesPerSample;
        if (off + 1 < pcm.length) sum += pcm.readInt16LE(off);
      }
      out[i] = (sum / this.numChannels) / 32768.0;
    }
    return out;
  }

  private rms(samples: Float32Array): number {
    if (samples.length === 0) return 0;
    let sum = 0;
    for (let i = 0; i < samples.length; i++) sum += samples[i] * samples[i];
    return Math.sqrt(sum / samples.length);
  }

  private float32ToWav(samples: Float32Array, sampleRate: number): Buffer {
    const dataSize = samples.length * 2;
    const buf = Buffer.allocUnsafe(44 + dataSize);
    buf.write('RIFF', 0);
    buf.writeUInt32LE(36 + dataSize, 4);
    buf.write('WAVE', 8);
    buf.write('fmt ', 12);
    buf.writeUInt32LE(16, 16);
    buf.writeUInt16LE(1, 20);  // PCM
    buf.writeUInt16LE(1, 22);  // mono
    buf.writeUInt32LE(sampleRate, 24);
    buf.writeUInt32LE(sampleRate * 2, 28);
    buf.writeUInt16LE(2, 32);
    buf.writeUInt16LE(16, 34);
    buf.write('data', 36);
    buf.writeUInt32LE(dataSize, 40);
    for (let i = 0; i < samples.length; i++) {
      buf.writeInt16LE(Math.round(Math.max(-1, Math.min(1, samples[i])) * 32767), 44 + i * 2);
    }
    return buf;
  }
}
