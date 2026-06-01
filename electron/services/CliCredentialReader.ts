/**
 * CliCredentialReader - Reads OAuth tokens written by installed CLI tools
 *
 * Instead of implementing our own OAuth flow, we piggyback on credentials
 * that the user has already obtained by running `claude auth login` or
 * `codex auth login`. This is exactly how openclaw/openclaw does it:
 * read the credential file, use the Bearer token directly.
 *
 * Supported tools:
 *  - Claude CLI  → ~/.claude/.credentials.json  (+ macOS Keychain "Claude AI")
 *  - Codex CLI   → ~/.codex/auth.json            (+ macOS Keychain "Codex Auth")
 */

import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import type { CodexReasoningEffort, CurlProvider } from './CredentialsManager';

// ── File paths ────────────────────────────────────────────────────────────────

const CLAUDE_CRED_FILE = path.join(os.homedir(), '.claude', '.credentials.json');
const CODEX_AUTH_FILE  = path.join(
    process.env.CODEX_HOME ? path.resolve(process.env.CODEX_HOME) : path.join(os.homedir(), '.codex'),
    'auth.json',
);

// ── Types ─────────────────────────────────────────────────────────────────────

export interface CliCredential {
    accessToken: string;
    refreshToken?: string;
    /** Unix ms */
    expiresAt: number;
    /** Decorated email / account hint, may be absent */
    email?: string;
}

export interface CliAuthStatus {
    claude: { found: boolean; expired: boolean; email?: string; expiresAt?: number };
    codex:  { found: boolean; expired: boolean; email?: string; expiresAt?: number };
}

// ── Claude ────────────────────────────────────────────────────────────────────

/**
 * Read Claude CLI credentials.
 * Priority: macOS Keychain → ~/.claude/.credentials.json
 */
export function readClaudeCredential(): CliCredential | null {
    // 1. macOS Keychain
    if (process.platform === 'darwin') {
        const kc = readClaudeKeychain();
        if (kc) return kc;
    }

    // 2. File
    return readClaudeFile();
}

function readClaudeKeychain(): CliCredential | null {
    try {
        const raw = execFileSync(
            'security',
            ['find-generic-password', '-s', 'Claude AI', '-w'],
            { encoding: 'utf8', timeout: 5000, stdio: ['pipe', 'pipe', 'pipe'] },
        ).trim();
        const data = JSON.parse(raw) as Record<string, unknown>;
        return parseClaudeOauthBlob(data?.claudeAiOauth);
    } catch {
        return null;
    }
}

function readClaudeFile(): CliCredential | null {
    try {
        if (!fs.existsSync(CLAUDE_CRED_FILE)) return null;
        const data = JSON.parse(fs.readFileSync(CLAUDE_CRED_FILE, 'utf8')) as Record<string, unknown>;
        return parseClaudeOauthBlob(data?.claudeAiOauth);
    } catch {
        return null;
    }
}

function parseClaudeOauthBlob(blob: unknown): CliCredential | null {
    if (!blob || typeof blob !== 'object') return null;
    const b = blob as Record<string, unknown>;
    const accessToken = b.accessToken;
    const expiresAt   = b.expiresAt;
    if (typeof accessToken !== 'string' || !accessToken) return null;
    if (typeof expiresAt !== 'number' || !Number.isFinite(expiresAt) || expiresAt <= 0) return null;
    return {
        accessToken,
        refreshToken: typeof b.refreshToken === 'string' ? b.refreshToken : undefined,
        expiresAt,
    };
}

// ── Codex ─────────────────────────────────────────────────────────────────────

/**
 * Read Codex CLI credentials.
 * Priority: macOS Keychain → ~/.codex/auth.json
 */
export function readCodexCredential(): CliCredential | null {
    // 1. macOS Keychain — skip for now (requires path-hash computation)
    //    File fallback is sufficient for most users.

    // 2. File
    return readCodexFile();
}

function readCodexFile(): CliCredential | null {
    try {
        if (!fs.existsSync(CODEX_AUTH_FILE)) return null;
        const data = JSON.parse(fs.readFileSync(CODEX_AUTH_FILE, 'utf8')) as Record<string, unknown>;
        const tokens = data.tokens as Record<string, unknown> | undefined;
        if (!tokens || typeof tokens !== 'object') return null;

        const accessToken  = tokens.access_token;
        const refreshToken = tokens.refresh_token;
        if (typeof accessToken !== 'string' || !accessToken) return null;

        // Fallback expiry: file mtime + 1h (same as openclaw)
        let expiresAt: number;
        try {
            const jwtExp = decodeJwtExp(accessToken);
            expiresAt = jwtExp ?? (fs.statSync(CODEX_AUTH_FILE).mtimeMs + 60 * 60 * 1000);
        } catch {
            expiresAt = Date.now() + 60 * 60 * 1000;
        }

        return {
            accessToken,
            refreshToken: typeof refreshToken === 'string' ? refreshToken : undefined,
            expiresAt,
        };
    } catch {
        return null;
    }
}

// ── Helpers ───────────────────────────────────────────────────────────────────

function decodeJwtExp(token: string): number | null {
    try {
        const parts = token.split('.');
        if (parts.length < 2) return null;
        const payload = JSON.parse(Buffer.from(parts[1], 'base64').toString('utf8')) as Record<string, unknown>;
        const exp = payload.exp;
        if (typeof exp !== 'number' || exp <= 0) return null;
        return exp * 1000; // s → ms
    } catch {
        return null;
    }
}

function isExpired(expiresAt: number): boolean {
    return Date.now() >= expiresAt - 60_000; // 1 min safety margin
}

// ── Status ────────────────────────────────────────────────────────────────────

export function getCliAuthStatus(): CliAuthStatus {
    const claude = readClaudeCredential();
    const codex  = readCodexCredential();

    return {
        claude: claude
            ? { found: true, expired: isExpired(claude.expiresAt), expiresAt: claude.expiresAt, email: claude.email }
            : { found: false, expired: false },
        codex: codex
            ? { found: true, expired: isExpired(codex.expiresAt), expiresAt: codex.expiresAt, email: codex.email }
            : { found: false, expired: false },
    };
}

// ── CurlProvider builders ─────────────────────────────────────────────────────

/**
 * Build a CurlProvider for Claude CLI token.
 * Uses the Anthropic Messages API with the OAuth Bearer token.
 * responsePath: "content[0].text"
 */
export function buildClaudeCurlProvider(cred: CliCredential, model = 'claude-opus-4-7'): CurlProvider {
    const curlCommand = [
        `curl https://api.anthropic.com/v1/messages`,
        `-H 'Authorization: Bearer ${cred.accessToken}'`,
        `-H 'anthropic-version: 2023-06-01'`,
        `-H 'Content-Type: application/json'`,
        `--data '{"model":"${model}","max_tokens":8192,"messages":[{"role":"user","content":"{{TEXT}}"}]}'`,
    ].join(' \\\n  ');

    return {
        id: 'claude-cli',
        name: 'Claude (CLI Auth)',
        curlCommand,
        responsePath: 'content[0].text',
    };
}

/**
 * Build a CurlProvider for Codex CLI token.
 *
 * Codex CLI OAuth tokens are ChatGPT consumer tokens — they do NOT work
 * against api.openai.com/v1/chat/completions (that requires billing).
 * They work against chatgpt.com/backend-api using the OpenAI Responses API
 * format. This is how openclaw/openclaw does it (endpointClass "openai-codex",
 * host "chatgpt.com", api "openai-codex-responses").
 */
export function buildCodexCurlProvider(
    cred: CliCredential,
    model = 'gpt-5.5',
    reasoningEffort: CodexReasoningEffort = 'medium',
): CurlProvider {
    // NOTE: This curlCommand is NOT executed directly — the Codex CLI provider
    // uses CodexCliProvider.callCodexCli() instead (which handles the special
    // headers, SSE streaming, and account-id extraction that Cloudflare requires).
    // The curlCommand field is kept as metadata for model ID extraction and display.
    const curlCommand = [
        `curl https://chatgpt.com/backend-api/codex/responses`,
        `-H 'Authorization: Bearer ${cred.accessToken}'`,
        `-H 'chatgpt-account-id: <extracted-from-jwt>'`,
        `-H 'originator: pi'`,
        `-H 'OpenAI-Beta: responses=experimental'`,
        `-H 'accept: text/event-stream'`,
        `-H 'Content-Type: application/json'`,
        `--data '{"model":"${model}","stream":true,"reasoning":{"effort":"${reasoningEffort}"},"input":[{"role":"user","content":"{{TEXT}}"}]}'`,
    ].join(' \\\n  ');

    return {
        id: 'codex-cli',
        name: 'OpenAI Codex (CLI Auth)',
        curlCommand,
        responsePath: 'output[0].content[0].text',
    };
}
