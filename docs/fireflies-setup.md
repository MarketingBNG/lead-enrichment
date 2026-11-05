# Fireflies setup

## API key
In Fireflies, open Integrations, then Fireflies API, and copy the key into `FIREFLIES_API_KEY`. `FIREFLIES_API_URL` defaults to `https://api.fireflies.ai/graphql`. The adapter (`service/src/adapters/fireflies/client.ts`) uses:

- `transcript(id)`: title, date, participants, organizer_email, transcript_url, sentences {speaker_name, text, start_time} and summary {overview, action_items}.
- `transcripts(fromDate, limit, skip)`: the poll fallback, `listCompletedSince`.

Docs: https://docs.fireflies.ai/graphql-api/query/transcript and https://docs.fireflies.ai/graphql-api/query/transcripts

## Webhook
1. In Fireflies, open Settings, then Developer settings, then Webhooks.
2. Set the URL to `https://<your-sales-os-host>/webhooks/fireflies`.
3. Set a **secret** and copy it into `FIREFLIES_WEBHOOK_SECRET`.
4. Fireflies sends `{"meetingId": "...", "eventType": "Transcription completed", "clientReferenceId": "..."}`.
5. The signature arrives in header `x-hub-signature`: a hex HMAC-SHA256 of the **raw** request body, keyed with the secret. A `sha256=` prefix is also accepted. The route must verify the signature against the raw bytes, before JSON parsing (`verifyFirefliesSignature(rawBody, header, secret)`).

Docs: https://docs.fireflies.ai/graphql-api/webhooks. // VERIFY the header name and format against a live delivery.

## Data handling (D6)
Sales OS stores only the transcript URL, the summary and the extracted facts. The full transcript stays in Fireflies.
