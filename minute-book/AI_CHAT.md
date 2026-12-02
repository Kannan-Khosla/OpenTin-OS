# AI chat questions in Analytics

Staff can see what shoppers ask the opentin.ca chat assistant in **Analytics → Website → AI chat** (`/analytics/ai-chat`): each question, when it was asked, what the assistant did (answered, safe fallback, sent to the contact page, page offered), how many products it showed, and a short chat id so questions from one chat can be read together. Ranges: 7, 28 or 90 days.

## How it flows

```
opentin.ca chat widget ──► chatbot server (Cloud Run)
                              │  logs the question (masked), as before
                              └─► POST https://<OpenTin OS>/hooks/chatbot/question   Bearer OPENTIN_CHATBOT_INGEST_TOKEN
                                     │  Node gateway: token check, JSON only, 8 KB max, 120/minute
                                     └─► private Analytics POST /analytics/internal/chat-questions
                                            key derived from the Analytics secret; validated, masked again, stored
                                            (table opentin_analytics.chat_questions)
```

- The chatbot sends in a background thread with a 5 second timeout, so a slow or offline OpenTin OS never delays a shopper's reply. A failed send is noted in the chatbot's own log (`os_forward_failed`).
- What is kept: the question with emails, phone numbers and postal codes masked (by the bot and again by Analytics), outcome, tool names, product ids shown, the offered opentin.ca page, handoff flag and a random per-tab chat id. No IP address, name, email, browser details or reply text.
- Reading the page needs the normal OpenTin OS sign-in with Analytics access. The intake route can only add questions; it cannot read anything.

## Switch it on

Both sides are off until configured.

1. Make one random token (at least 32 characters), for example `node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"`.
2. OpenTin OS (Heroku config var): `OPENTIN_CHATBOT_INGEST_TOKEN=<token>`. Release so the migration creates `chat_questions` (`scripts/os-release.mjs` runs `analytics/migrate.py`, which only adds tables).
3. Chatbot (Cloud Run): `OPENTIN_OS_CHAT_URL=https://<OpenTin OS host>/hooks/chatbot/question` and `OPENTIN_OS_CHAT_TOKEN=<token>` (store the token as a Secret Manager secret, not a plain variable). Redeploy.
4. Ask the assistant one question on opentin.ca, then open Analytics → AI chat.

Without the token the route answers 404. Rotate by changing the value on both sides.

## Tests

- `npm --prefix minute-book test` includes `tests/chatbot-intake.test.mjs` (token, method, type, size, rate limit, forwarding key and host, off by default).
- `analytics/tests/test_chat_log.py` (validation and masking, derived-key-only intake, staff sign-in for the page, ordering, ranges, escaping).
- Chatbot repo: `tests/test_os_forward.py` (off by default, HTTPS only, never raises, real HTTP send).
