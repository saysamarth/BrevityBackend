# Backend source layout

```
index.js                 Express app entry (Vercel builds this file)
jobs/ingest.js           Scheduled ingest job (GitHub Actions)
scripts/                 One-off maintenance scripts
config/sources.json      News feed list (data, edited without code changes)
public/                  Static HTML served by the API

src/
  config/                db connection, passport
  middleware/            auth, error handler
  helpers/               small HTML/JWT helpers
  shared/                email + Cloudinary integrations, email templates
  providers/
    llm/                 LLMProvider interface (Gemini today; Claude/OpenAI pluggable)
    sources/             NewsSource interface (RSS today; APIs pluggable)
  modules/               one folder per feature: <name>.routes.js, <name>.controller.js, models, logic
    auth/  users/  bookmarks/  reactions/  news/  feed/  chat/  ingest/
```

Rules of thumb:
- A feature's routes, controller, models and logic live together in `src/modules/<feature>/`.
- Modules may depend on `src/shared`, `src/providers`, `src/config` and on another module's
  model; anything reusable across features moves to `src/shared`.
- External services sit behind an interface in `src/providers` so they can be swapped by config.
