# StoryWeaver connector for Claude

A small MCP server (`worker.js`) that runs on Cloudflare Workers (free plan) and lets Claude:

- list stories and read them in reading order (text, choices, writers, existing feedback)
- show contributions per group and per student
- read and set the teacher's feedback checklist
- add, list and remove feedback notes on passages
- create, edit and delete passages (renaming updates links), stories and groups
- change every Teacher-panel setting (writing open/paused, start passage, read-aloud, pictures, "Check my writing", feedback visibility, checklist)

## Setup

1. Cloudflare dashboard → Workers & Pages → Create → Worker, name it `storyweaver-connector`, paste `worker.js`, deploy.
2. Worker → Settings → Variables and Secrets:
   - `DATABASE_URL` (text): `https://storyweaver-burgbreite-default-rtdb.europe-west1.firebasedatabase.app`
   - `FIREBASE_SECRET` (secret): Firebase console → Project settings → Service accounts → Database secrets
   - `CONNECTOR_TOKEN` (secret): a long random string
3. claude.ai → Settings → Connectors → Add custom connector, URL:
   `https://storyweaver-connector.<your-subdomain>.workers.dev/mcp/<CONNECTOR_TOKEN>`

Anyone with that URL can read the stories, so keep it private. To revoke it, change `CONNECTOR_TOKEN`.

## Firebase data it uses

- `stories/{s}/meta/criteria` – checklist (one point per line)
- `stories/{s}/meta/feedback` – `false` hides notes from students
- `stories/{s}/feedback/{passageId}/{noteId}` – `{note, quote?, about?, by, at, done?: {name, at}}`
- `stories/{s}/passages/{p}/contrib/{nameKey}` – `{name, w (words added), n (saves), at}`, written by the app on each save
