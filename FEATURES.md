# 🚀 Natively Features

This document outlines the core technical features and implementations within the Natively project.

## Local Speech-to-Text (Whisper)

Natively implements two distinct approaches for local speech-to-text (STT) inference to balance ultra-low latency and cross-platform compatibility.

### 1. High-Performance C++ / Metal GPU Pipeline (`WhisperCppSTT.ts`)
This is the primary pipeline designed for real-time, ultra-low latency inference using a compiled `whisper.cpp` server.

- **Hardware Acceleration:** Supports Metal GPU on macOS for instantaneous transcriptions.
- **Persistent VRAM Loading:** The model (e.g., `ggml-base.bin`, `ggml-tiny.bin`) is loaded into GPU memory once upon server startup. This eliminates cold-start latency for each new sentence.
- **Adaptive Buffering & VAD:** Audio is continuously buffered in PCM format. A polling loop checks the buffer every 300ms. If the last 700ms contain silence (RMS < 0.005), or if continuous speech exceeds 8 seconds without pauses, the chunk is instantly flushed and processed.
- **Process Isolation:** The Node.js main process converts the PCM buffer to WAV and sends it via an HTTP POST request to the local background `whisper-server`. This isolates the heavy ML workload and prevents blocking the main Electron thread.
- **Hallucination Filtering:** The response is aggressively stripped of Whisper hallucinations (e.g., infinitely repeating words) and meta-tokens like `[BLANK_AUDIO]`, `[MUSIC]`, or `(applause)`.

### 2. Fallback Pure JS / ONNX Pipeline (`LocalWhisperSTT.ts`)
A fallback pipeline that runs entirely within the Node.js process using `@xenova/transformers`.

- **Zero Dependencies:** Downloads and runs HuggingFace models using the ONNX Web format, requiring no separate C++ compilation or background server.
- **Fixed-Interval Inference:** Instead of dynamic silence detection (VAD), this pipeline accumulates audio and forces inference at fixed 5-second intervals.
- **In-Process Pipeline:** Converts signed 16-bit PCM to 16kHz Float32 arrays and feeds them directly into the JS pipeline.
