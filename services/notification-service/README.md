# notification-service

**Language**: Node.js 20 / Express  
**Port**: 8087

## Role

Industry-agnostic notification delivery. Consumes the single entity-events topic
(`KAFKA_TOPIC_ENTITY_EVENTS`, default `entity.events`) and, for each event that
carries a `title`:

- pushes it to an in-memory ring buffer streamed to the ops dashboard via SSE, and
- inserts it into the owner's Postgres-backed inbox when it has an `owner_id`.

The service contains no entity types, states, or message text. The entity engine
renders `title`/`body` from the industry config
(`entities.<type>.states.<state>.notification`) before publishing. Events without
a `title` (plain lifecycle signals) are ignored.

## Key endpoints

- `GET /api/v1/notifications/stream` — SSE stream (EventSource)
- `GET /api/v1/notifications?limit=20` — recent notifications
- `GET /health`

## Dynatrace instrumentation

OneAgent auto-instrumentation. Kafka consumer spans captured automatically.

## Build

```bash
npm install
npm run dev
```
