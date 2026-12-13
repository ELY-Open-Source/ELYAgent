# Ely Hub (Cloudflare Workers)

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/ELY-Open-Source/ELYAgent/tree/main/hub-cloudflare)

## Local development

```bash
cp .dev.vars.example .dev.vars
# set HUB_SECRET in .dev.vars
npm ci
npm run check
npm run dev
npm test
```

## Routes

- `GET /`, `POST /`: Pairing page (`HUB_SECRET`)
- `POST /api/pair`: Exchange one-time 8-character pairing code for a machine or device token
- `GET /api/machines`: Machine directory (`Authorization: Bearer <token>`)
- `GET /api/uplink`: Machine WebSocket uplink (`Authorization: Bearer <machine_token>`)
- `GET /api/m/<machine_id>`: Client WebSocket tunnel (`Authorization: Bearer <token>`)
