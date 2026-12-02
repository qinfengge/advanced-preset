/** Gemini 3.8 TTS on Vertex AI, using its native REST API. */
import type { SpeechConnection, SpeechProvider, VoiceOption, VoiceRef } from '../types';
import { SpeechError, base64Bytes, blobBase64, ensureOk, mergeBody, mergeHeaders, sseData, stripWavHeader } from '../util';
import { gemini } from './gemini';

const BASE = 'https://aiplatform.googleapis.com/v1/projects/PROJECT_ID/locations/global';

function endpoints(conn: SpeechConnection) {
  const raw = conn.baseUrl.trim() || BASE;
  let url: URL;
  try { url = new URL(raw); } catch { throw new SpeechError('Vertex AI: invalid Base URL.'); }
  const match = /^\/v1\/projects\/([a-z][a-z0-9-]*|[0-9]+)\/locations\/global(?:\/publishers\/google)?\/?$/.exec(url.pathname);
  if (url.origin !== 'https://aiplatform.googleapis.com' || url.username || url.password || url.search || url.hash || !match) {
    throw new SpeechError('Vertex AI: enter https://aiplatform.googleapis.com/v1/projects/YOUR_PROJECT_ID/locations/global');
  }
  const root = `/projects/${match[1]}/locations/global`;
  return { models: `${url.origin}/v1${root}/publishers/google/models`, voices: `${url.origin}/v1beta1${root}/voices` };
}

function headers(conn: SpeechConnection) {
  const out = mergeHeaders(conn, { 'Content-Type': 'application/json', 'x-goog-api-key': conn.apiKey.trim() });
  const auth = Object.keys(out).find((k) => k.toLowerCase() === 'authorization');
  if (auth) {
    for (const k of Object.keys(out)) if (k.toLowerCase() === 'x-goog-api-key') delete out[k];
  }
  if (!Object.keys(out).some((k) => ['authorization', 'x-goog-api-key'].includes(k.toLowerCase()))) {
    throw new SpeechError('Vertex AI: provide an API key or an Authorization: Bearer access token in advanced headers.');
  }
  return out;
}

function voiceId(voice: VoiceRef | null): string {
  if (!voice) return gemini.voices[0]?.id ?? 'Kore';
  if (voice.id) return voice.id;
  throw new SpeechError('The replicated voice has not been created yet.');
}

type VertexResponse = {
  error?: { message?: string; status?: string };
  candidates?: { finishReason?: string; content?: { parts?: { inlineData?: { data?: string; mimeType?: string } }[] } }[];
};

async function* audioChunks(resp: Response, signal?: AbortSignal): AsyncGenerator<Uint8Array> {
  let got = false;
  function* decode(j: VertexResponse) {
    if (j.error) throw new SpeechError(`Vertex AI: ${j.error.message ?? j.error.status ?? 'stream error'}`);
    for (const part of j.candidates?.[0]?.content?.parts ?? []) {
      if (!part.inlineData?.data) continue;
      const mime = part.inlineData.mimeType;
      if (mime && !/^audio\/(?:l16|wav|x-wav|pcm)(?:;|$)/i.test(mime)) {
        throw new SpeechError(`Vertex AI: unsupported audio format ${mime}; use 24 kHz PCM/WAV.`);
      }
      got = true;
      yield base64Bytes(part.inlineData.data);
    }
  }
  if (/json/i.test(resp.headers.get('content-type') ?? '')) {
    const data = await resp.json() as VertexResponse | VertexResponse[];
    for (const j of Array.isArray(data) ? data : [data]) yield* decode(j);
  } else {
    for await (const data of sseData(resp, signal)) {
      if (data === '[DONE]') break;
      yield* decode(JSON.parse(data) as VertexResponse);
    }
  }
  if (!got) throw new SpeechError('Vertex AI returned no audio.');
}

// Google verifies the speaker's consent; accept only the documented WAV encoding.
async function wavPart(blob: Blob, label: string) {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  const view = new DataView(bytes.buffer);
  const tag = (at: number) => String.fromCharCode(...bytes.subarray(at, at + 4));
  let valid = false;
  if (bytes.length >= 44 && tag(0) === 'RIFF' && tag(8) === 'WAVE') {
    for (let at = 12; at + 8 <= bytes.length;) {
      const size = view.getUint32(at + 4, true);
      if (at + 8 + size > bytes.length) break;
      if (tag(at) === 'fmt ' && size >= 16) {
        valid = view.getUint16(at + 8, true) === 1 && view.getUint16(at + 10, true) === 1
          && view.getUint32(at + 12, true) === 24000 && view.getUint16(at + 22, true) === 16;
        break;
      }
      at += 8 + size + (size & 1);
    }
  }
  if (!valid) throw new SpeechError(`Vertex AI: ${label} must be WAV (PCM16LE, mono, 24000 Hz).`);
  return { mimeType: 'audio/wav', data: await blobBase64(blob) };
}

export const vertex: SpeechProvider = {
  ...gemini,
  api: 'vertex',
  defaults: { baseUrl: BASE, model: 'gemini-3.8-flash-tts' },

  async synthesize(env, { conn, text, voice, signal }) {
    const { models } = endpoints(conn);
    const model = conn.model.trim() || this.defaults.model;
    if (!this.models.includes(model)) throw new SpeechError('Vertex AI: choose Gemini 3.8 Flash TTS or Flash-Lite TTS.');
    const body = mergeBody(conn, {
      contents: [{ role: 'user', parts: [{ text }] }],
      generationConfig: { responseModalities: ['AUDIO'], speechConfig: { voiceConfig: { voice: voiceId(voice) } } },
    });
    const resp = await ensureOk(await env.fetch(`${models}/${encodeURIComponent(model)}:streamGenerateContent?alt=sse`, {
      method: 'POST', headers: headers(conn), body: JSON.stringify(body), signal,
    }));
    return { sampleRate: 24000, chunks: stripWavHeader(audioChunks(resp, signal)) };
  },

  async createClone(env, conn, ref, signal) {
    const { voices } = endpoints(conn);
    const [source, consent] = await Promise.all([env.blob(ref.audio), ref.consent ? env.blob(ref.consent) : undefined]);
    if (!source) throw new SpeechError('Reference audio not found.');
    if (!consent) throw new SpeechError('Vertex AI voice replication needs a consent recording.');
    const [sourceAudio, consentAudio] = await Promise.all([wavPart(source, 'reference audio'), wavPart(consent, 'consent audio')]);
    const resp = await ensureOk(await env.fetch(voices, {
      method: 'POST', headers: headers(conn), signal,
      body: JSON.stringify({ store: true, voice: {
        type: 'VOICE_TYPE_REPLICATED', displayName: `Advanced Preset ${new Date().toISOString().slice(0, 10)}`,
        replicated: { sourceAudio, consentAudio },
      } }),
    }));
    const j = await resp.json() as { id?: string };
    if (!j.id) throw new SpeechError('Vertex AI did not return a voice id.');
    return j.id;
  },

  async search(env, conn, query, signal) {
    const { voices } = endpoints(conn);
    const url = new URL(voices);
    if (query.trim()) url.searchParams.set('search', query.trim());
    url.searchParams.set('pageSize', '50');
    const auth = headers(conn);
    type V = { id?: string; displayName?: string; display_name?: string; description?: string; languageCode?: string; language_code?: string; accent?: string };
    type Page = { voices?: V[]; nextPageToken?: string; next_page_token?: string };
    const results = new Map<string, VoiceOption>();
    const tokens = new Set<string>();
    // Return at most 100 entries per UI search; narrow the search to browse more.
    for (let page = 0; page < 2; page++) {
      const resp = await ensureOk(await env.fetch(url.toString(), { method: 'GET', headers: auth, signal }));
      const j = await resp.json() as Page;
      for (const v of j.voices ?? []) {
        if (!v.id) continue;
        const meta = [v.languageCode ?? v.language_code, v.accent].filter(Boolean).join(', ');
        results.set(v.id, { id: v.id, name: v.displayName || v.display_name || v.id, description: [meta && `(${meta})`, v.description].filter(Boolean).join(' ') || undefined });
      }
      const next = j.nextPageToken ?? j.next_page_token;
      if (!next || tokens.has(next)) break;
      tokens.add(next);
      url.searchParams.set('pageToken', next);
    }
    return [...results.values()];
  },
};
