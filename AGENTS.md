# telegram-bot

[Общий справочник инфраструктуры](/home/mdwit/projects/kinoflow/infrastructure/INFRASTRUCTURE.md) — размещение, доступ, секреты, выкат и проверка.

> **Authoritative doc: [CLAUDE.md](CLAUDE.md) — read it FIRST; this file is only an anchor.**

**v3 is LIVE in prod since 2026-07-04** — two bots, one image (`mdwit/kp-bot`): kp-bot=@kinopoiskdev_bot, poiskkino-bot=@poiskkinodev_bot. Stateless façade over auth (identity), account (entitlement) and billing (payments); the bot owns NO domain data — Redis holds only scene/session state and the moderation spam-cache. Mongo is gone. The old "unmerged v2 — do not commit/push" freeze is **lifted**; deploys go via GitHub Actions on push to main.

## Rules

- **Every** Telegram API call goes through `SafeTelegramHelper.safeSend()` — never `bot.telegram.*` or raw `ctx.*` directly.
- Payment/subscription outcomes arrive ONLY via NATS JetStream `billing.>` (per-bot durable via `NATS_DURABLE`); no bot-side payment pollers; `DISABLE_SCHEDULERS=true` on pods.
- Tariff UI is catalog-driven from billing `/v1/tariffs` (`display_name`, `sort_order`, `prices[]` rows) — never hardcode tariff enums/scenes; a new tariff in billing must show up with zero bot changes.
- `payment_flags.attemptId` is the billing `Idempotency-Key`; it rotates on tariff/months change and after a cancel.
- `AccountClient` is the composition facade (auth identity + account entitlement); scenes/services inject only it, never `AuthClient` directly.
- HTML parse mode everywhere; scene copy in `scenes.const.ts`.

## Commands

```bash
npm run build
npm run start:dev
npm test
npm run test -- --testPathPattern=<pattern>
npm run lint
```
