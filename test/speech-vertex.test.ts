import { describe, expect, it } from 'vitest';
import { speechProvider } from '@/media/speech/providers';
import { conn, drain, env } from './speech-helpers';

const root = 'https://aiplatform.googleapis.com/v1/projects/demo-project/locations/global';
const c = (over: Parameters<typeof conn>[1] = {}) => conn('vertex', { baseUrl: root, ...over });
const pcm = new Uint8Array([1, 0, 2, 0, 3, 0, 4, 0, 5, 0, 6, 0]);
const data = btoa(String.fromCharCode(...pcm));
const audio = { candidates: [{ content: { parts: [{ inlineData: { mimeType: 'audio/l16;rate=24000', data } }] } }] };
function wav() {
  const a = new Uint8Array(44 + pcm.length); const d = new DataView(a.buffer);
  const tag = (at: number, s: string) => a.set(new TextEncoder().encode(s), at);
  tag(0, 'RIFF'); d.setUint32(4, a.length - 8, true); tag(8, 'WAVE'); tag(12, 'fmt ');
  d.setUint32(16, 16, true); d.setUint16(20, 1, true); d.setUint16(22, 1, true); d.setUint32(24, 24000, true);
  d.setUint32(28, 48000, true); d.setUint16(32, 2, true); d.setUint16(34, 16, true);
  tag(36, 'data'); d.setUint32(40, pcm.length, true); a.set(pcm, 44);
  return new Blob([a], { type: 'audio/wav' });
}
describe('Vertex AI TTS', () => {
  const p = speechProvider('vertex')!;
  it('uses the native streaming REST endpoint and PCM response', async () => {
    const e = env(() => new Response(`data: ${JSON.stringify(audio)}\n\n`, { headers: { 'content-type': 'text/event-stream' } }));
    const out = await p.synthesize(e, { conn: c(), text: 'Hello', voice: { kind: 'voice', id: 'voice_example' } });
    expect(out.sampleRate).toBe(24000);
    expect(await drain(out.chunks)).toEqual(pcm);
    expect(e.calls[0]?.url).toBe(`${root}/publishers/google/models/gemini-3.8-flash-tts:streamGenerateContent?alt=sse`);
    expect(e.calls[0]?.body).toMatchObject({ contents: [{ role: 'user', parts: [{ text: 'Hello' }] }], generationConfig: { responseModalities: ['AUDIO'], speechConfig: { voiceConfig: { voice: 'voice_example' } } } });
    expect(new Headers(e.calls[0]?.init.headers).get('x-goog-api-key')).toBe('KEY');
  });
  it('uses Bearer credentials when provided in advanced headers', async () => {
    const e = env(() => Response.json(audio));
    await p.synthesize(e, { conn: c({ headers: { Authorization: 'Bearer token' } }), text: 'Hello', voice: null });
    const h = new Headers(e.calls[0]?.init.headers);
    expect(h.get('authorization')).toBe('Bearer token'); expect(h.has('x-goog-api-key')).toBe(false);
  });
  it('creates stored cloned voices without a model field', async () => {
    const e = env(() => Response.json({ id: 'voice_test' }), { ref: wav(), consent: wav() });
    expect(await p.createClone!(e, c(), { kind: 'clone', audio: 'ref', consent: 'consent' })).toBe('voice_test');
    expect(e.calls[0]?.url).toBe('https://aiplatform.googleapis.com/v1beta1/projects/demo-project/locations/global/voices');
    expect(e.calls[0]?.body).toMatchObject({ store: true, voice: { type: 'VOICE_TYPE_REPLICATED', replicated: { sourceAudio: { mimeType: 'audio/wav' }, consentAudio: { mimeType: 'audio/wav' } } } });
    expect((e.calls[0]?.body as { voice: object }).voice).not.toHaveProperty('model');
  });
  it('requires consent and correctly encoded WAVs before sending', async () => {
    const e = env(() => Response.json({}), { ref: new Blob(['bad']), consent: wav() });
    await expect(p.createClone!(e, c(), { kind: 'clone', audio: 'ref' })).rejects.toThrow('consent');
    await expect(p.createClone!(e, c(), { kind: 'clone', audio: 'ref', consent: 'consent' })).rejects.toThrow('24000 Hz');
    expect(e.calls).toHaveLength(0);
  });
  it('lists voices with pageSize and pagination', async () => {
    const e = env((call) => new URL(call.url).searchParams.has('pageToken') ? Response.json({ voices: [{ id: 'voice_b' }] }) : Response.json({ voices: [{ id: 'voice_a', displayName: 'A' }], nextPageToken: 'next' }));
    const r = await p.search!(e, c(), ' warm ');
    expect(r.map(v => v.id)).toEqual(['voice_a', 'voice_b']);
    expect(new URL(e.calls[0]!.url).searchParams.get('pageSize')).toBe('50');
    expect(new URL(e.calls[1]!.url).searchParams.get('pageToken')).toBe('next');
  });
  it('preserves HTTP and streaming errors', async () => {
    const e = env(() => Response.json({ error: { message: 'forbidden' } }, { status: 403 }));
    await expect(p.synthesize(e, { conn: c(), text: 'Hello', voice: null })).rejects.toThrow('forbidden');
    const out = await p.synthesize(env(() => new Response('data: {"error":{"message":"quota"}}\n\n', { headers: { 'content-type': 'text/event-stream' } })), { conn: c(), text: 'Hello', voice: null });
    await expect(drain(out.chunks)).rejects.toThrow('quota');
  });
  it('keeps Gemini Developer API intact', () => expect(speechProvider('gemini')!.defaults.baseUrl).toBe('https://generativelanguage.googleapis.com/v1beta'));
});
