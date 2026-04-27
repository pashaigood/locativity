#!/usr/bin/env node
/**
 * Build whisper.cpp with Metal GPU support at install time.
 * Runs cmake configure + build inside node_modules/nodejs-whisper/cpp/whisper.cpp.
 * Safe to re-run — cmake skips already-built objects.
 */

const { execSync } = require('child_process');
const path = require('path');
const fs = require('fs');

const whisperCppDir = path.join(__dirname, '..', 'node_modules', 'nodejs-whisper', 'cpp', 'whisper.cpp');

if (!fs.existsSync(whisperCppDir)) {
  console.log('[build-whisper-cpp] nodejs-whisper not found, skipping.');
  process.exit(0);
}

const binaryPath = path.join(whisperCppDir, 'build', 'bin', 'whisper-cli');
if (fs.existsSync(binaryPath)) {
  console.log('[build-whisper-cpp] whisper-cli already built, skipping.');
  process.exit(0);
}

// Ensure cmake is available — prefer homebrew location
const extraPath = '/opt/homebrew/bin:/usr/local/bin';
const env = { ...process.env, PATH: `${extraPath}:${process.env.PATH || ''}` };

try {
  execSync('cmake --version', { env, stdio: 'pipe' });
} catch {
  console.warn('[build-whisper-cpp] cmake not found — skipping whisper.cpp build.');
  console.warn('  Install cmake with: brew install cmake');
  process.exit(0);
}

const cpus = (() => {
  try {
    return parseInt(execSync('sysctl -n hw.logicalcpu', { encoding: 'utf8' }).trim(), 10) || 4;
  } catch {
    return 4;
  }
})();

console.log('[build-whisper-cpp] Configuring whisper.cpp with Metal support...');
execSync('cmake -B build -DGGML_METAL=ON', { cwd: whisperCppDir, env, stdio: 'inherit' });

console.log(`[build-whisper-cpp] Building whisper-cli (using ${cpus} cores)...`);
execSync(`cmake --build build --config Release -j${cpus}`, { cwd: whisperCppDir, env, stdio: 'inherit' });

console.log('[build-whisper-cpp] Done.');
