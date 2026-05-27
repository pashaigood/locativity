/**
 * WisperStreamingSTT - WebSocket streaming STT for the local faster-whisper service.
 *
 * The server expects raw PCM signed 16-bit little-endian, mono, 16 kHz audio.
 * Natively capture can run at a different sample rate, so this adapter downsamples
 * each chunk before sending it over the WebSocket.
 */

import { EventEmitter } from 'events';
import WebSocket from 'ws';
import { RECOGNITION_LANGUAGES } from '../config/languages';

const TARGET_SAMPLE_RATE = 16_000;
const DEFAULT_BASE_URL = 'https://192.168.1.111:3000';
const RECONNECT_BASE_DELAY_MS = 500;
const RECONNECT_MAX_DELAY_MS = 10_000;
const RECONNECT_MAX_ATTEMPTS = 10;
const MAX_BUFFERED_CHUNKS = 500;

export interface WisperStreamingOptions {
    baseUrl?: string;
    beamSize?: number;
    silenceThreshold?: number;
}

type WisperServerEvent =
    | { type: 'status'; message?: string }
    | { type: 'interim'; text?: string; language?: string }
    | { type: 'final'; text?: string; language?: string; duration?: number }
    | { type: 'error'; message?: string };

export class WisperStreamingSTT extends EventEmitter {
    private ws: WebSocket | null = null;
    private isActive = false;
    private shouldReconnect = false;
    private isConnecting = false;
    private isOpen = false;

    private sampleRate = 48_000;
    private numChannels = 1;
    private languageCode = 'auto';
    private readonly baseUrl: string;
    private readonly beamSize: number;
    private readonly silenceThreshold: number;

    private reconnectAttempts = 0;
    private reconnectTimer: NodeJS.Timeout | null = null;
    private buffer: Buffer[] = [];
    private lastDetectedLanguage: string | null = null;

    constructor(options: WisperStreamingOptions = {}) {
        super();
        this.baseUrl = normalizeBaseUrl(options.baseUrl || DEFAULT_BASE_URL);
        this.beamSize = clampInteger(options.beamSize ?? 3, 1, 5);
        this.silenceThreshold = clampNumber(options.silenceThreshold ?? 1.5, 0.5, 3);
    }

    public setSampleRate(rate: number): void {
        if (!Number.isFinite(rate) || rate <= 0 || this.sampleRate === rate) return;
        this.sampleRate = rate;
        console.log(`[WisperStreaming] Sample rate set to ${rate}`);
    }

    public setAudioChannelCount(count: number): void {
        if (!Number.isFinite(count) || count <= 0 || this.numChannels === count) return;
        this.numChannels = Math.max(1, Math.floor(count));
        console.log(`[WisperStreaming] Channel count set to ${this.numChannels}`);
    }

    public setRecognitionLanguage(key: string): void {
        if (!key || key === 'auto') {
            this.languageCode = 'auto';
        } else {
            this.languageCode = RECOGNITION_LANGUAGES[key]?.iso639 || key;
        }

        console.log(`[WisperStreaming] Language set to ${this.languageCode}`);
        if (this.isActive) this.restartStream();
    }

    public setCredentials(_path: string): void { }

    public start(): void {
        if (this.isActive) return;
        this.isActive = true;
        this.shouldReconnect = true;
        this.reconnectAttempts = 0;
        this.connect();
    }

    public stop(): void {
        this.shouldReconnect = false;
        this.clearReconnectTimer();

        if (this.ws) {
            try {
                this.ws.close(1000, 'client stop');
            } catch {
                // Ignore shutdown races.
            }
            this.ws = null;
        }

        this.isActive = false;
        this.isConnecting = false;
        this.isOpen = false;
        this.buffer = [];
        console.log('[WisperStreaming] Stopped');
    }

    public write(chunk: Buffer): void {
        if (!this.isActive || chunk.length === 0) return;

        const pcm16Mono16k = this.convertToMono16k(chunk);
        if (pcm16Mono16k.length === 0) return;

        if (!this.ws || this.ws.readyState !== WebSocket.OPEN || !this.isOpen) {
            this.buffer.push(pcm16Mono16k);
            if (this.buffer.length > MAX_BUFFERED_CHUNKS) this.buffer.shift();

            if (!this.isConnecting && this.shouldReconnect && !this.reconnectTimer) {
                this.connect();
            }
            return;
        }

        try {
            this.ws.send(pcm16Mono16k);
        } catch (error: any) {
            console.error('[WisperStreaming] Send error:', error?.message);
        }
    }

    public notifySpeechEnded(): void {
        // Server-side silence_threshold controls phrase finalization.
    }

    private restartStream(): void {
        const savedBuffer = [...this.buffer];
        this.stop();
        this.start();
        this.buffer = savedBuffer;
    }

    private connect(): void {
        if (this.isConnecting || !this.shouldReconnect) return;

        this.isConnecting = true;
        const streamUrl = this.buildStreamUrl();
        console.log(`[WisperStreaming] Connecting to ${streamUrl}`);

        try {
            this.ws = new WebSocket(streamUrl, { rejectUnauthorized: false });

            this.ws.on('open', () => {
                if (!this.shouldReconnect || !this.isActive) {
                    this.ws?.close();
                    this.ws = null;
                    this.isConnecting = false;
                    return;
                }

                this.isConnecting = false;
                this.isOpen = true;
                this.reconnectAttempts = 0;
                console.log('[WisperStreaming] Connected');

                const buffered = this.buffer.splice(0);
                for (const bufferedChunk of buffered) {
                    try { this.ws?.send(bufferedChunk); } catch { }
                }
            });

            this.ws.on('message', (data) => {
                this.handleServerMessage(data);
            });

            this.ws.on('error', (error: Error) => {
                console.error('[WisperStreaming] Error:', error.message);
                this.emit('error', error);
            });

            this.ws.on('close', (code: number, reason: Buffer) => {
                console.log(`[WisperStreaming] Closed (code=${code}, reason=${reason.toString() || '(empty)'})`);
                this.isOpen = false;
                this.isConnecting = false;
                this.ws = null;

                if (this.shouldReconnect && code !== 1000) {
                    this.scheduleReconnect();
                }
            });
        } catch (error: any) {
            this.isConnecting = false;
            console.error('[WisperStreaming] Initialization error:', error?.message);
            this.emit('error', error instanceof Error ? error : new Error(String(error)));
            this.scheduleReconnect();
        }
    }

    private handleServerMessage(data: WebSocket.RawData): void {
        let event: WisperServerEvent;
        try {
            event = JSON.parse(data.toString());
        } catch {
            return;
        }

        if (event.type === 'status') {
            console.log(`[WisperStreaming] ${event.message || 'ready'}`);
            return;
        }

        if (event.type === 'error') {
            this.emit('error', new Error(event.message || 'Wisper server error'));
            return;
        }

        if (event.type !== 'interim' && event.type !== 'final') return;

        const text = (event.text || '').trim();
        if (!text) return;

        if (event.language && event.language !== this.lastDetectedLanguage) {
            this.lastDetectedLanguage = event.language;
            this.emit('languageDetected', event.language);
        }

        this.emit('transcript', {
            text,
            isFinal: event.type === 'final',
            confidence: 1.0,
        });
    }

    private scheduleReconnect(): void {
        if (!this.shouldReconnect) return;

        if (this.reconnectAttempts >= RECONNECT_MAX_ATTEMPTS) {
            this.emit('error', new Error('WisperStreamingSTT: max reconnect attempts exceeded'));
            return;
        }

        const delay = Math.min(
            RECONNECT_BASE_DELAY_MS * Math.pow(2, this.reconnectAttempts),
            RECONNECT_MAX_DELAY_MS
        );
        this.reconnectAttempts++;

        console.log(`[WisperStreaming] Reconnecting in ${delay}ms (attempt ${this.reconnectAttempts}/${RECONNECT_MAX_ATTEMPTS})`);
        this.reconnectTimer = setTimeout(() => {
            this.reconnectTimer = null;
            this.connect();
        }, delay);
    }

    private clearReconnectTimer(): void {
        if (!this.reconnectTimer) return;
        clearTimeout(this.reconnectTimer);
        this.reconnectTimer = null;
    }

    private buildStreamUrl(): string {
        const url = new URL('/api/wisper/stream', this.baseUrl);
        url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
        url.searchParams.set('language', this.languageCode);
        url.searchParams.set('beam_size', String(this.beamSize));
        url.searchParams.set('silence_threshold', String(this.silenceThreshold));
        return url.toString();
    }

    private convertToMono16k(chunk: Buffer): Buffer {
        const bytesPerSample = 2;
        const bytesPerFrame = bytesPerSample * this.numChannels;
        const inputFrameCount = Math.floor(chunk.length / bytesPerFrame);
        if (inputFrameCount <= 0) return Buffer.alloc(0);

        const outputFrameCount = Math.max(1, Math.floor(inputFrameCount * TARGET_SAMPLE_RATE / this.sampleRate));
        const output = Buffer.alloc(outputFrameCount * bytesPerSample);
        const ratio = this.sampleRate / TARGET_SAMPLE_RATE;

        for (let i = 0; i < outputFrameCount; i++) {
            const sourceFrame = Math.min(Math.floor(i * ratio), inputFrameCount - 1);
            let sum = 0;

            for (let channel = 0; channel < this.numChannels; channel++) {
                const offset = sourceFrame * bytesPerFrame + channel * bytesPerSample;
                sum += chunk.readInt16LE(offset);
            }

            const monoSample = clampInteger(Math.round(sum / this.numChannels), -32768, 32767);
            output.writeInt16LE(monoSample, i * bytesPerSample);
        }

        return output;
    }
}

function normalizeBaseUrl(baseUrl: string): string {
    const trimmed = baseUrl.trim() || DEFAULT_BASE_URL;
    return trimmed.endsWith('/') ? trimmed : `${trimmed}/`;
}

function clampInteger(value: number, min: number, max: number): number {
    return Math.max(min, Math.min(max, Math.round(value)));
}

function clampNumber(value: number, min: number, max: number): number {
    return Math.max(min, Math.min(max, value));
}
