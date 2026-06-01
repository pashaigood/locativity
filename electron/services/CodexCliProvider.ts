/**
 * CodexCliProvider
 *
 * Calls the ChatGPT backend Codex Responses API using an OAuth access token
 * from the Codex CLI (~/.codex/auth.json).
 *
 * Key facts (confirmed from pi-ai openai-codex-responses.ts source):
 *  - URL: https://chatgpt.com/backend-api/codex/responses
 *  - Requires SSE streaming (stream: true) — no stream:false endpoint
 *  - Requires chatgpt-account-id header (extracted from JWT)
 *  - Requires originator: pi header
 *  - Requires OpenAI-Beta: responses=experimental header
 *  - Uses Responses API format: { instructions, input: [{role,content}] }
 *
 * Implementation uses Node.js https module directly to avoid ESM/CJS issues
 * with @mariozechner/pi-ai (ESM-only package).
 */

import https from 'https';
import os from 'os';
import fs from 'fs';
import path from 'path';
import { readCodexCredential } from './CliCredentialReader';
import type { CodexReasoningEffort } from './CredentialsManager';

const CODEX_URL_PATH = '/backend-api/codex/responses';
const CODEX_HOST     = 'chatgpt.com';
const JWT_CLAIM_PATH = 'https://api.openai.com/auth';

// ─── JWT helpers ──────────────────────────────────────────────────────────────

function extractAccountId(token: string): string {
    const parts = token.split('.');
    if (parts.length < 2) throw new Error('Invalid JWT token');
    const payload = JSON.parse(
        Buffer.from(parts[1], 'base64url').toString('utf8'),
    ) as Record<string, unknown>;
    const auth = payload[JWT_CLAIM_PATH] as Record<string, unknown> | undefined;
    const accountId = auth?.chatgpt_account_id;
    if (typeof accountId !== 'string' || !accountId) {
        throw new Error('chatgpt_account_id not found in JWT. Is this a valid Codex CLI token?');
    }
    return accountId;
}

// ─── SSE parsing ─────────────────────────────────────────────────────────────

function parseSseChunk(raw: string): string {
    // One SSE block: may contain multiple "data: ..." lines
    let text = '';
    for (const line of raw.split('\n')) {
        if (!line.startsWith('data:')) continue;
        const data = line.slice(5).trim();
        if (!data || data === '[DONE]') continue;
        try {
            const event = JSON.parse(data) as Record<string, unknown>;
            // OpenAI Responses API streaming event for text
            if (event.type === 'response.output_text.delta') {
                text += (event.delta as string) ?? '';
            }
            // Error event
            if (event.type === 'error') {
                const msg = (event as { message?: string }).message || JSON.stringify(event);
                throw new Error(`Codex API error: ${msg}`);
            }
            // Failed response
            if (event.type === 'response.failed') {
                const r = event as { response?: { error?: { message?: string } } };
                throw new Error(r.response?.error?.message ?? 'Codex response failed');
            }
        } catch (e) {
            if ((e as Error).message?.startsWith('Codex')) throw e;
            // JSON parse errors are fine — skip malformed chunks
        }
    }
    return text;
}

// ─── Main call ────────────────────────────────────────────────────────────────

/**
 * Send a message to the Codex CLI API and return the text response.
 *
 * @param userMessage - The user message to send
 * @param modelId     - Codex model ID, e.g. 'gpt-5.5'
 * @param systemPrompt - Optional system prompt (sent as "instructions")
 * @param imagePath   - Optional path to a screenshot/image file to include
 */
export function callCodexCli(
    userMessage: string,
    modelId: string,
    systemPrompt?: string,
    imagePath?: string,
    reasoningEffort: CodexReasoningEffort = 'medium',
): Promise<string> {
    return new Promise((resolve, reject) => {
        const cred = readCodexCredential();
        if (!cred) {
            return reject(new Error(
                'No Codex CLI credentials found. Run `codex auth login` first.',
            ));
        }

        let accountId: string;
        try {
            accountId = extractAccountId(cred.accessToken);
        } catch (e) {
            return reject(e);
        }

        // Build content array — text always first, image appended if provided
        const contentParts: unknown[] = [{ type: 'input_text', text: userMessage }];
        if (imagePath) {
            try {
                const ext = path.extname(imagePath).toLowerCase().replace('.', '');
                const mimeType = ext === 'jpg' || ext === 'jpeg' ? 'image/jpeg' : 'image/png';
                const b64 = fs.readFileSync(imagePath).toString('base64');
                contentParts.push({
                    type: 'input_image',
                    image_url: `data:${mimeType};base64,${b64}`,
                });
            } catch (e) {
                console.warn('[CodexCliProvider] Failed to read image, sending text only:', e);
            }
        }

        const bodyObj: Record<string, unknown> = {
            model:        modelId,
            store:        false,
            stream:       true,
            instructions: systemPrompt ?? '',   // required field — empty string is valid
            input:        [{ role: 'user', content: contentParts }],
            reasoning:    { effort: reasoningEffort },
            text:         { verbosity: 'low' },
            include:      ['reasoning.encrypted_content'],
        };

        const bodyStr  = JSON.stringify(bodyObj);
        const bodyBuf  = Buffer.from(bodyStr, 'utf8');
        const platform = `${os.platform()} ${os.release()}; ${os.arch()}`;

        const req = https.request(
            {
                hostname: CODEX_HOST,
                path:     CODEX_URL_PATH,
                method:   'POST',
                headers:  {
                    'Authorization':       `Bearer ${cred.accessToken}`,
                    'chatgpt-account-id':  accountId,
                    'originator':          'pi',
                    'User-Agent':          `pi (${platform})`,
                    'OpenAI-Beta':         'responses=experimental',
                    'accept':              'text/event-stream',
                    'content-type':        'application/json',
                    'content-length':      bodyBuf.byteLength,
                },
            },
            (res) => {
                // Non-200 → collect error body
                if (res.statusCode !== 200) {
                    let errBody = '';
                    res.on('data', (c: Buffer) => { errBody += c.toString('utf8'); });
                    res.on('end', () =>
                        reject(new Error(
                            `Codex API ${res.statusCode}: ${errBody.slice(0, 400)}`,
                        )),
                    );
                    return;
                }

                let buffer  = '';
                let fullText = '';

                res.setEncoding('utf8');
                res.on('data', (chunk: string) => {
                    buffer += chunk;

                    // SSE blocks are separated by \n\n
                    let idx = buffer.indexOf('\n\n');
                    while (idx !== -1) {
                        const block = buffer.slice(0, idx);
                        buffer = buffer.slice(idx + 2);
                        try {
                            fullText += parseSseChunk(block);
                        } catch (e) {
                            reject(e);
                            res.destroy();
                            return;
                        }
                        idx = buffer.indexOf('\n\n');
                    }
                });

                res.on('end', () => {
                    // Parse any remaining buffer
                    if (buffer.trim()) {
                        try { fullText += parseSseChunk(buffer); } catch {}
                    }
                    if (!fullText) {
                        reject(new Error('Codex API returned empty response'));
                    } else {
                        resolve(fullText);
                    }
                });

                res.on('error', reject);
            },
        );

        req.on('error', reject);
        req.write(bodyBuf);
        req.end();
    });
}

/**
 * Streaming variant used by the live assistant UI.
 */
export async function* streamCodexCli(
    userMessage: string,
    modelId: string,
    systemPrompt?: string,
    imagePath?: string,
    reasoningEffort: CodexReasoningEffort = 'medium',
): AsyncGenerator<string, void, unknown> {
    const cred = readCodexCredential();
    if (!cred) {
        throw new Error('No Codex CLI credentials found. Run `codex auth login` first.');
    }

    const accountId = extractAccountId(cred.accessToken);

    const contentParts: unknown[] = [{ type: 'input_text', text: userMessage }];
    if (imagePath) {
        try {
            const ext = path.extname(imagePath).toLowerCase().replace('.', '');
            const mimeType = ext === 'jpg' || ext === 'jpeg' ? 'image/jpeg' : 'image/png';
            const b64 = fs.readFileSync(imagePath).toString('base64');
            contentParts.push({
                type: 'input_image',
                image_url: `data:${mimeType};base64,${b64}`,
            });
        } catch (e) {
            console.warn('[CodexCliProvider] Failed to read image, sending text only:', e);
        }
    }

    const bodyObj: Record<string, unknown> = {
        model:        modelId,
        store:        false,
        stream:       true,
        instructions: systemPrompt ?? '',
        input:        [{ role: 'user', content: contentParts }],
        reasoning:    { effort: reasoningEffort },
        text:         { verbosity: 'low' },
        include:      ['reasoning.encrypted_content'],
    };

    const bodyBuf  = Buffer.from(JSON.stringify(bodyObj), 'utf8');
    const platform = `${os.platform()} ${os.release()}; ${os.arch()}`;

    const response = await new Promise<import('http').IncomingMessage>((resolve, reject) => {
        const req = https.request(
            {
                hostname: CODEX_HOST,
                path:     CODEX_URL_PATH,
                method:   'POST',
                headers:  {
                    'Authorization':       `Bearer ${cred.accessToken}`,
                    'chatgpt-account-id':  accountId,
                    'originator':          'pi',
                    'User-Agent':          `pi (${platform})`,
                    'OpenAI-Beta':         'responses=experimental',
                    'accept':              'text/event-stream',
                    'content-type':        'application/json',
                    'content-length':      bodyBuf.byteLength,
                },
            },
            (res) => {
                if (res.statusCode !== 200) {
                    let errBody = '';
                    res.on('data', (c: Buffer) => { errBody += c.toString('utf8'); });
                    res.on('end', () =>
                        reject(new Error(
                            `Codex API ${res.statusCode}: ${errBody.slice(0, 400)}`,
                        )),
                    );
                    return;
                }
                resolve(res);
            },
        );

        req.on('error', reject);
        req.write(bodyBuf);
        req.end();
    });

    let buffer = '';
    response.setEncoding('utf8');

    for await (const chunk of response) {
        buffer += String(chunk);

        let idx = buffer.indexOf('\n\n');
        while (idx !== -1) {
            const block = buffer.slice(0, idx);
            buffer = buffer.slice(idx + 2);
            const text = parseSseChunk(block);
            if (text) yield text;
            idx = buffer.indexOf('\n\n');
        }
    }

    if (buffer.trim()) {
        const text = parseSseChunk(buffer);
        if (text) yield text;
    }
}
