# Vertex AI TTS (experimental)

Adds a separate Vertex AI speech provider while keeping the Gemini Developer API provider unchanged.

## Build and install

Use Node.js 24 and pnpm 10.34.5. Run `pnpm install --frozen-lockfile`, `pnpm typecheck`, `pnpm test`, and `pnpm build`. SillyTavern loads the bundled files in dist, not the TypeScript source. Rebuild before installing this branch. Back up the existing Advanced Preset extension and settings; do not load two copies. Petals Preset itself does not need modification.

## Settings

- API: Vertex AI
- Base URL: `https://aiplatform.googleapis.com/v1/projects/YOUR_PROJECT_ID/locations/global`
- Model: `gemini-3.8-flash-tts` or `gemini-3.8-flash-lite-tts`
- API Key: a service-account-bound API key if supported by the requested method. Alternatively set Authorization to Bearer YOUR_ACCESS_TOKEN in advanced headers. Authorization takes precedence; tokens are not automatically refreshed.
- Reference audio and the same speaker's genuine consent recording: 24 kHz mono PCM16LE WAV. Follow Google's official consent requirements.

The provider sends native streamGenerateContent and Voices API requests, caches created voice IDs via AP's existing clone mechanism, and lists up to two pages per search. Never commit credentials or send them through an untrusted proxy.

## Limitations

Live Google calls, API-key authentication for Voices, promotional-credit eligibility and browser installation require verification with a real project. The new tests mock API responses. The source changes require rebuilding dist. OAuth auto-refresh is not implemented.

Official references:
- https://docs.cloud.google.com/gemini-enterprise-agent-platform/models/text-to-speech/overview
- https://docs.cloud.google.com/gemini-enterprise-agent-platform/models/text-to-speech/voice-replication
