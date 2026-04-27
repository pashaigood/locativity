#!/usr/bin/env node
/**
 * Isolated test for WhisperCppSTT pipeline
 *
 * What it does:
 *   1. Generates speech WAV files from known text using macOS `say`
 *   2. Converts them to 16kHz mono PCM via `ffmpeg` or `sox`
 *   3. Feeds the raw PCM to whisper-server in simulated real-time chunks
 *   4. Compares decoded text to ground truth, computes WER
 *
 * Run: node scripts/test-whisper-stt.mjs [model=base]
 *      node scripts/test-whisper-stt.mjs model=tiny.en
 */

import { execSync, spawn } from 'child_process';
import { EventEmitter } from 'events';
import fs from 'fs';
import net from 'net';
import os from 'os';
import path from 'path';
import https from 'https';

// ── Config ────────────────────────────────────────────────────────────────────

const ROOT = path.resolve(import.meta.dirname, '..');
const BINARY = path.join(ROOT, 'node_modules/nodejs-whisper/cpp/whisper.cpp/build/bin/whisper-server');

const modelArg = process.argv.find(a => a.startsWith('model='))?.split('=')[1] ?? 'base';
const MODEL_PATH = [
  path.join(ROOT, `resources/models/whisper-cpp/ggml-${modelArg}.bin`),
  path.join(os.homedir(), `projects/resources/models/whisper-cpp/ggml-${modelArg}.bin`),
  path.join('/tmp', `ggml-${modelArg}.bin`),
].find(p => fs.existsSync(p));

// Simulated real-time chunk size: 48kHz stereo 16-bit → ~100ms
const CHUNK_BYTES = 48_000 * 2 * 2 * 0.1; // 100ms of 48kHz stereo PCM
const FEED_INTERVAL_MS = 100;

// ── Test sentences ─────────────────────────────────────────────────────────────
const TESTS = [
  // ── Short (3–5 sec) ──────────────────────────────────────────────────────────
  {
    label: 'Short 1 — pangram',
    text: 'The quick brown fox jumps over the lazy dog.',
    voice: 'Alex',
    pauseAfter: 1200,
  },
  {
    label: 'Short 2 — numbers & punctuation',
    text: 'In twenty twenty-four there were over eight billion people on Earth.',
    voice: 'Samantha',
    pauseAfter: 1200,
  },
  {
    label: 'Short 3 — question',
    text: 'Can you explain how transformers work in machine learning?',
    voice: 'Alex',
    pauseAfter: 1200,
  },
  // ── Medium (8–12 sec) ────────────────────────────────────────────────────────
  {
    label: 'Medium 1 — instructions',
    text: 'First, open the settings panel by clicking the gear icon in the top right corner. Then scroll down to the audio section and select your preferred microphone from the dropdown list.',
    voice: 'Alex',
    pauseAfter: 1200,
  },
  {
    label: 'Medium 2 — technical paragraph',
    text: 'Whisper is a neural network trained on large amounts of multilingual audio data. It uses an encoder decoder architecture based on the transformer model. The encoder processes the audio spectrogram, and the decoder generates the transcription token by token.',
    voice: 'Samantha',
    pauseAfter: 1200,
  },
  {
    label: 'Medium 3 — mixed topics',
    text: 'The meeting is scheduled for three thirty on Thursday afternoon. Please bring your laptop, the quarterly report, and any questions you have for the product team. We will also be reviewing the roadmap for the next release.',
    voice: 'Alex',
    pauseAfter: 1200,
  },
  // ── Long (15–20 sec) ─────────────────────────────────────────────────────────
  {
    label: 'Long 1 — storytelling',
    text: 'Once upon a time, a young engineer sat down at her desk and decided to build something that had never been built before. She started with a blank file, typed the first line of code, and slowly began to bring her idea to life. Hours passed, then days. There were bugs, dead ends, and moments of doubt. But she kept going, because she believed in what she was making. And eventually, it worked.',
    voice: 'Samantha',
    pauseAfter: 1500,
  },
  {
    label: 'Long 2 — technical explanation',
    text: 'When you speak into a microphone, the sound waves are converted into electrical signals by a transducer. These signals are then sampled at a fixed rate, typically forty-four thousand or forty-eight thousand times per second, and each sample is quantized into a sixteen-bit integer. The resulting stream of numbers represents the waveform digitally and can be processed, stored, or transmitted over a network. Speech recognition systems take this raw audio data and convert it into text using acoustic and language models.',
    voice: 'Alex',
    pauseAfter: 1500,
  },
  {
    label: 'Long 3 — conversational (fast speech)',
    text: 'Hey so I was thinking about the architecture and I think we should probably switch to a streaming approach instead of the current batch processing because right now there is a noticeable delay between when the user finishes speaking and when the transcript appears on screen. If we can reduce that to under five hundred milliseconds I think the whole experience would feel much more natural and responsive.',
    voice: 'Fred',
    pauseAfter: 1500,
  },
];

// ── Helpers ───────────────────────────────────────────────────────────────────

function findFreePort(start = 19080) {
  return new Promise((resolve, reject) => {
    let port = start;
    const tryPort = () => {
      const srv = net.createServer();
      srv.listen(port, '127.0.0.1', () => {
        const p = srv.address().port;
        srv.close(() => resolve(p));
      });
      srv.on('error', () => { if (++port < start + 20) tryPort(); else reject(new Error('No free port')); });
    };
    tryPort();
  });
}

function waitForPort(port, timeout = 30_000) {
  const deadline = Date.now() + timeout;
  return new Promise((resolve, reject) => {
    const poll = () => {
      if (Date.now() > deadline) return reject(new Error('Timeout waiting for server'));
      const sock = net.createConnection(port, '127.0.0.1');
      sock.on('connect', () => { sock.destroy(); resolve(); });
      sock.on('error', () => setTimeout(poll, 300));
    };
    setTimeout(poll, 800);
  });
}

/**
 * Generate speech WAV via macOS `say` + `afconvert`, then return as raw 48kHz stereo 16-bit PCM.
 * Returns the raw PCM Buffer (no WAV header).
 */
function generatePCM(text, voice, outDir) {
  const aiffPath = path.join(outDir, `speech_${Date.now()}.aiff`);
  const wavPath  = path.join(outDir, `speech_${Date.now()}.wav`);

  // 1. Generate AIFF via macOS say
  execSync(`say -v "${voice}" -o "${aiffPath}" "${text.replace(/"/g, '\\"')}"`, { stdio: 'pipe' });

  // 2. Convert AIFF → 48kHz stereo 16-bit WAV using afconvert (built into macOS)
  //    LEI16 = little-endian signed 16-bit integer
  execSync(
    `afconvert -f WAVE -d LEI16@48000 -c 2 "${aiffPath}" "${wavPath}"`,
    { stdio: 'pipe' },
  );

  // 3. Read WAV and strip the 44-byte header to get raw PCM
  const wav = fs.readFileSync(wavPath);
  const pcm = wav.slice(44);

  fs.unlinkSync(aiffPath);
  fs.unlinkSync(wavPath);
  return pcm;
}

/** Add silence (zeros) padding */
function silenceBuffer(durationMs, sampleRate = 48_000, channels = 2) {
  const samples = Math.round(durationMs * sampleRate / 1000) * channels * 2;
  return Buffer.alloc(samples);
}

/** Word error rate: Levenshtein on word arrays */
function wer(ref, hyp) {
  const r = ref.toLowerCase().replace(/[^a-z0-9 ]/g, '').split(/\s+/);
  const h = hyp.toLowerCase().replace(/[^a-z0-9 ]/g, '').split(/\s+/);
  // dp
  const dp = Array.from({ length: r.length + 1 }, (_, i) =>
    Array.from({ length: h.length + 1 }, (_, j) => (i === 0 ? j : j === 0 ? i : 0))
  );
  for (let i = 1; i <= r.length; i++) {
    for (let j = 1; j <= h.length; j++) {
      if (r[i-1] === h[j-1]) dp[i][j] = dp[i-1][j-1];
      else dp[i][j] = 1 + Math.min(dp[i-1][j], dp[i][j-1], dp[i-1][j-1]);
    }
  }
  return dp[r.length][h.length] / r.length;
}

// ── Lightweight STT client (bypasses Electron app module) ─────────────────────

class WhisperServerClient extends EventEmitter {
  constructor(port) {
    super();
    this.port = port;
    this.pcmBuffer = [];
    this.inferenceRunning = false;
    this.inferenceQueue = [];
    this.checkTimer = null;

    this.sampleRate = 48_000;
    this.numChannels = 2;
  }

  write(chunk) {
    this.pcmBuffer.push(chunk);
    if (!this.checkTimer) this._scheduleCheck();
  }

  _scheduleCheck() {
    this.checkTimer = setTimeout(() => {
      this.checkTimer = null;
      this._maybeFlush();
      if (this.pcmBuffer.length > 0) this._scheduleCheck();
    }, 300);
  }

  _maybeFlush() {
    if (this.pcmBuffer.length === 0) return;
    const raw = Buffer.concat(this.pcmBuffer);
    const samples = this._rawToFloat32Mono16k(raw);
    const totalMs = (samples.length / 16_000) * 1000;

    if (totalMs < 1000) return;

    const tailSamples = Math.round(700 * 16_000 / 1000);
    const tail = samples.slice(Math.max(0, samples.length - tailSamples));
    const tailRms = this._rms(tail);
    const overallRms = this._rms(samples);

    if (overallRms < 0.005) { this.pcmBuffer = []; return; }

    const isSilentTail = tailRms < 0.005;
    const isLong = totalMs >= 8_000;

    if (!isSilentTail && !isLong) return;

    this.pcmBuffer = [];
    console.log(
      `  → Flushing ${totalMs.toFixed(0)}ms  overallRms=${overallRms.toFixed(4)}  tailRms=${tailRms.toFixed(4)}`
    );
    this._enqueue(samples);
  }

  async flushAll() {
    if (this.checkTimer) { clearTimeout(this.checkTimer); this.checkTimer = null; }
    // Flush any remaining buffer
    if (this.pcmBuffer.length > 0) {
      const raw = Buffer.concat(this.pcmBuffer);
      this.pcmBuffer = [];
      const samples = this._rawToFloat32Mono16k(raw);
      const totalMs = (samples.length / 16_000) * 1000;
      if (totalMs >= 1_000) {
        console.log(`  → Force-flush ${totalMs.toFixed(0)}ms`);
        this._enqueue(samples);
      }
    }
    // Always wait for any in-flight inference (e.g. auto-flushed by _maybeFlush)
    while (this.inferenceRunning || this.inferenceQueue.length > 0) {
      await new Promise(r => setTimeout(r, 100));
    }
  }

  _enqueue(samples) {
    const wav = this._toWav(samples, 16_000);
    this.inferenceQueue.push(wav);
    if (!this.inferenceRunning) return this._drain();
  }

  async _drain() {
    this.inferenceRunning = true;
    try {
      while (this.inferenceQueue.length > 0) {
        const wav = this.inferenceQueue.shift();
        await this._infer(wav);
      }
    } finally {
      this.inferenceRunning = false;
    }
  }

  async _infer(wavBuf) {
    const tmp = path.join(os.tmpdir(), `test-whisper-${Date.now()}.wav`);
    try {
      fs.writeFileSync(tmp, wavBuf);
      const form = new FormData();
      form.append('file', new Blob([fs.readFileSync(tmp)], { type: 'audio/wav' }), 'audio.wav');
      form.append('response_format', 'json');
      form.append('temperature', '0.0');
      form.append('language', 'en');

      const res = await fetch(`http://127.0.0.1:${this.port}/inference`, {
        method: 'POST', body: form,
        signal: AbortSignal.timeout(20_000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);

      const json = await res.json();
      const text = this._filter(json);
      if (text) this.emit('transcript', text);
    } finally {
      try { fs.unlinkSync(tmp); } catch {}
    }
  }

  _filter(json) {
    let raw = '';
    if (Array.isArray(json?.transcription)) {
      raw = json.transcription.map(s => String(s.text ?? '')).join(' ');
    } else if (typeof json?.text === 'string') {
      raw = json.text;
    }
    return raw
      .replace(/\[\d{2}:\d{2}:\d{2}[.,]\d{3}\s*(?:-->|→)\s*\d{2}:\d{2}:\d{2}[.,]\d{3}\]/g, '')
      .replace(/\[BLANK_AUDIO\]/gi, '')
      .replace(/\([^)]{1,40}\)/g, '')
      .replace(/\n+/g, ' ')
      .replace(/\s{2,}/g, ' ')
      .trim();
  }

  _rawToFloat32Mono16k(pcm) {
    const bpf = 2 * this.numChannels;
    const frames = Math.floor(pcm.length / bpf);
    const target = Math.floor(frames * 16_000 / this.sampleRate);
    const out = new Float32Array(target);
    const ratio = this.sampleRate / 16_000;
    for (let i = 0; i < target; i++) {
      const src = Math.min(Math.floor(i * ratio), frames - 1);
      let sum = 0;
      for (let c = 0; c < this.numChannels; c++) {
        const off = src * bpf + c * 2;
        if (off + 1 < pcm.length) sum += pcm.readInt16LE(off);
      }
      out[i] = (sum / this.numChannels) / 32768.0;
    }
    return out;
  }

  _rms(s) {
    if (!s.length) return 0;
    let sum = 0;
    for (let i = 0; i < s.length; i++) sum += s[i] * s[i];
    return Math.sqrt(sum / s.length);
  }

  _toWav(samples, sr) {
    const data = samples.length * 2;
    const buf = Buffer.allocUnsafe(44 + data);
    buf.write('RIFF', 0); buf.writeUInt32LE(36 + data, 4); buf.write('WAVE', 8);
    buf.write('fmt ', 12); buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20);
    buf.writeUInt16LE(1, 22); buf.writeUInt32LE(sr, 24); buf.writeUInt32LE(sr * 2, 28);
    buf.writeUInt16LE(2, 32); buf.writeUInt16LE(16, 34);
    buf.write('data', 36); buf.writeUInt32LE(data, 40);
    for (let i = 0; i < samples.length; i++) {
      buf.writeInt16LE(Math.round(Math.max(-1, Math.min(1, samples[i])) * 32767), 44 + i * 2);
    }
    return buf;
  }
}

// ── Main ──────────────────────────────────────────────────────────────────────

async function main() {
  // Validate prerequisites
  if (!fs.existsSync(BINARY)) {
    console.error(`✗ whisper-server binary not found at:\n  ${BINARY}`);
    process.exit(1);
  }
  if (!MODEL_PATH) {
    console.error(`✗ Model ggml-${modelArg}.bin not found. Download it first:`);
    console.error(`  curl -L https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-${modelArg}.bin -o /tmp/ggml-${modelArg}.bin`);
    process.exit(1);
  }

  // Check say is available
  try { execSync('which say', { stdio: 'pipe' }); } catch {
    console.error('✗ macOS `say` command not found — required for test audio generation');
    process.exit(1);
  }

  console.log('\n══════════════════════════════════════════════');
  console.log(' WhisperCppSTT Isolated Pipeline Test');
  console.log('══════════════════════════════════════════════');
  console.log(` Binary: ${path.relative(ROOT, BINARY)}`);
  console.log(` Model:  ${path.relative(path.dirname(MODEL_PATH), MODEL_PATH)} (${(fs.statSync(MODEL_PATH).size / 1024 / 1024).toFixed(0)} MB)`);
  console.log('');

  // Launch whisper-server
  const port = await findFreePort();
  console.log(`▶ Starting whisper-server on port ${port}…`);

  const server = spawn(BINARY, [
    '--model', MODEL_PATH,
    '--port', String(port),
    '--host', '127.0.0.1',
    '--threads', String(Math.min(4, os.cpus().length)),
    '--best-of', '1',
    '--beam-size', '-1',
    '--suppress-nst',
    '--no-context',
    '--language', 'en',
  ], {
    env: { ...process.env, PATH: `/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:${process.env.PATH}` },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let serverLog = '';
  server.stderr.on('data', d => { serverLog += d; process.stdout.write('\x1b[2m' + d + '\x1b[0m'); });
  server.on('exit', code => { if (code !== null) console.log(`\nServer exited (code=${code})`); });

  await waitForPort(port);
  console.log('✓ Server ready\n');

  // Run tests
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'whisper-test-'));
  const results = [];

  for (let i = 0; i < TESTS.length; i++) {
    const { label, text, voice, pauseAfter } = TESTS[i];
    const t = TESTS[i];
    console.log(`─────────────────────────────────────────────`);
    console.log(`Test ${i + 1}/${TESTS.length}${t.label ? `  [${t.label}]` : ''}`);
    console.log(`  Expected: "${text}"`);

    // Generate PCM
    let pcm;
    try {
      pcm = generatePCM(text, voice, tmpDir);
    } catch (e) {
      console.error(`  ✗ Failed to generate audio: ${e.message}`);
      continue;
    }

    // Add silence at end to trigger flush
    const silence = silenceBuffer(pauseAfter);
    const fullPcm = Buffer.concat([pcm, silence]);
    console.log(`  Audio:   ${(fullPcm.length / 1024).toFixed(0)} KB raw PCM, ~${(fullPcm.length / (48_000 * 2 * 2) * 1000).toFixed(0)}ms`);

    // Create client
    const client = new WhisperServerClient(port);
    const transcripts = [];
    const startTime = Date.now();

    client.on('transcript', t => {
      const elapsed = Date.now() - startTime;
      console.log(`  \x1b[32m✓ Decoded (+${elapsed}ms): "${t}"\x1b[0m`);
      transcripts.push(t);
    });

    // Feed PCM in real-time chunks (simulating 100ms audio capture callbacks)
    const chunkSize = Math.round(CHUNK_BYTES);
    let offset = 0;
    const feedStart = Date.now();

    while (offset < fullPcm.length) {
      const chunk = fullPcm.slice(offset, offset + chunkSize);
      client.write(chunk);
      offset += chunkSize;
      // Simulate real-time — wait for the interval
      const elapsed = Date.now() - feedStart;
      const expectedTime = (offset / (48_000 * 2 * 2)) * 1000;
      const waitMs = Math.max(0, expectedTime - elapsed);
      if (waitMs > 0) await new Promise(r => setTimeout(r, waitMs));
    }

    // Force-flush any remaining audio
    await client.flushAll();

    const decoded = transcripts.join(' ').trim();
    const wordErr = transcripts.length > 0 ? wer(text, decoded) : 1.0;
    const passed = wordErr <= 0.3; // ≤30% WER = pass

    console.log(`  Decoded: "${decoded || '(nothing)'}"`);
    console.log(`  WER:     ${(wordErr * 100).toFixed(1)}%  ${passed ? '\x1b[32m✓ PASS\x1b[0m' : '\x1b[31m✗ FAIL\x1b[0m'}`);

    results.push({ text, decoded, wer: wordErr, passed });
  }

  // Summary
  console.log('\n══════════════════════════════════════════════');
  console.log(' Summary');
  console.log('══════════════════════════════════════════════');
  const passed = results.filter(r => r.passed).length;
  const avgWer = results.length > 0
    ? (results.reduce((s, r) => s + r.wer, 0) / results.length * 100).toFixed(1)
    : 'N/A';
  console.log(` Passed:  ${passed}/${results.length}`);
  console.log(` Avg WER: ${avgWer}%`);

  if (passed === results.length) {
    console.log('\n \x1b[32m✓ All tests passed\x1b[0m\n');
  } else {
    console.log(`\n \x1b[31m✗ ${results.length - passed} test(s) failed\x1b[0m\n`);
  }

  // Cleanup
  server.kill('SIGTERM');
  try { fs.rmSync(tmpDir, { recursive: true }); } catch {}
}

main().catch(e => {
  console.error('\nFatal error:', e.message);
  process.exit(1);
});
