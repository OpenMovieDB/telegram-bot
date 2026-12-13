# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

PoiskKino API Telegram bot (@poiskkinodev_bot) — a **stateless Telegram façade** over three Go services (v3 split): **auth-service** (identity: users, telegram linkage, telegram-auth confirm — the identity source-of-truth), **account-service** (entitlement: API tokens, usage, tariff/subscription read-model), and **billing-service** (payments, subscriptions, tariff catalog). The bot owns NO domain data: its only storage is Redis for scene/session state and the moderation spam-cache. Built with NestJS 11 + Telegraf.

> ✅ **v3 is LIVE in prod since 2026-07-04** — merged, pushed, and deployed (two bots, one image: kp-bot=@kinopoiskdev_bot, poiskkino-bot=@poiskkinodev_bot). The old AGENT-GUARDRAILS commit/push freeze is lifted.

## Development Commands

```bash
npm run start:dev              # Start with hot reload
npm run build                  # Build for production
npm test                       # Run Jest tests
npm run test -- --testPathPattern=<pattern>  # Single test file
npm run lint                   # ESLint with auto-fix
npm run format                 # Prettier format
```

Local stack (account :8091, billing :8092, NATS, Redis): `docker compose -f docker-compose.local.yml -f docker-compose.smoke.yml up -d` from the workspace root; bot env in `.env`.

## Architecture

### Request flow

Telegram message → **Middleware stack** (rebrandBlocker → session → commandArgs) → **BotUpdate** handler → **Scene** → **AccountClient / BillingClient (HTTP)**. `AccountClient` is a **composition facade**: it calls **auth-service** for identity and **account-service** for entitlement via the low-level `AuthClient` (`src/auth/auth.client.ts`) it injects, then composes the stable `AccountResponseDto`. Scenes/services inject only `AccountClient`.

Payment/subscription outcomes flow the other way: billing's transactional outbox → JetStream `billing.>` → **BillingEventsConsumer** (durable `telegram-bot-events`) → Telegram message. There is no bot-side payment poller and no local payment state.

### Ownership (one owner per entity)

- **auth-service** (`src/auth/auth.client.ts`, `/svc/*` + `X-Service-Token`, service-token label `bot`): identity source-of-truth — users (create telegram-only / username-only "external"), telegram linkage (`in_chat`, `telegram_username`, `link-telegram`), telegram-auth confirm (`POST /svc/telegram/confirm`), user lookup (by id / telegram / username / list). The bot's `account id` (`ctx.session.accountId`, `AccountResponseDto.id`) is the **auth `user_id` (uuid)**. `AuthClient` is low-level — only `AccountClient` injects it.
- **account-service** (`src/account/account.client.ts`, `/svc/*` + `X-Service-Token`, label `bot`): entitlement read-model — API tokens (issue/rotate — rotation carries the remaining daily limit inside account; `GET /svc/accounts/:id` lazy-provisions the account+token), usage stats (`GET /svc/accounts/:id/usage`), token→owner resolve (`GET /svc/accounts/by-token`). The bot never reads rate-limit counter keys from Redis. `AccountClient` is the composition facade over auth + account (see Request flow).
- **billing-service** (`src/billing/billing.client.ts`, internal token; user calls add `X-User-ID`): payments (create with `Idempotency-Key`, cancel, recent), admin cash/invoice/confirm, subscription grant/expiring, tariff catalog.
- **bot Redis**: Telegraf sessions, `payment_flags:<tg_id>` (tariffId/months/attemptId, 1h TTL — `SessionStateService`), moderation spam-cache.

### Key pieces

1. **BotUpdate** (`src/bot.update.ts`) — central handler: `/start` (+ dashboard-auth deep links via account RPC), admin `/pay` `/confirm` (gated on `ctx.chat.id === ADMIN_CHAT_ID`), `@Action`/`@Hears` routing, group moderation events.
2. **Scenes** (`src/scenes/`) — Telegraf scenes extend `AbstractScene`; tariff-selection scenes extend `TariffPickScene` (`src/abstract/tariff-pick.scene.ts`), which handles catalog-driven `tariff_<id>` buttons. The screens are universal: ANY free tariff (`isFreeTariff` = `is_default`/no price rows) → ISSUE_TOKEN, ANY paid one → SELECT_MONTHS → PAYMENT — no per-tariff binding.
3. **Tariff catalog** (`src/tariff/tariff.service.ts`) — read-through cache (5 min TTL + instant invalidation on the `billing.tariff.catalog.updated` NATS event) over billing `/v1/tariffs`. The bot renders the catalog as-is: admin's `sort_order` (no bot-side re-sort), `display_name`, `description`, ⭐ for `is_popular` (`src/utils/tariff-display.util.ts`). Periods/prices come ONLY from `tariff.prices[]` (billing sells exact rows — no `monthly × N` formula). Admin flows (`/pay`, create-user, update-user-subscription) use `GET /v1/admin/tariffs` (hidden 🔒 included, archived never). A new tariff in billing must show up with zero bot changes.
4. **PaymentService** (`src/payment/payment.service.ts`) — stateless façade: resolves the payer's account UUID, relays to billing, translates billing error codes (`payment_pending`, `downgrade_not_allowed`) into the scene contract.
5. **BillingEventsConsumer** (`src/nats/billing-events.consumer.ts`) — durable JetStream consumer for `billing.payment.{paid,failed}` + `billing.subscription.{expiring,expired}`; resolves account UUID → telegram_id and notifies. Disabled (with a warning) when `NATS_URL` is unset.
6. **SafeTelegramHelper** (`src/helpers/safe-telegram.helper.ts`) — wraps Telegram API calls (retry + timeout). Never call `bot.telegram.*` directly.
7. **ModerationService** (`src/moderation/`) — group spam gate; resolves users via account **read-only** (`getByTelegramId`, never upserts); «не блокировать» and unban never create an account or an API key — the decision is stored in account (`chat_allowed`, `PUT/GET/DELETE /svc/chat-allowed/{telegram_id}`), the bot cache only speeds up the check. Ban and unban apply across all three places (`CHAT_ID` `@omdb_dev`, `DEVELOPER_CHANNEL_ID` `@mdwit0r`, `CHANNEL_DISCUSSION_CHAT_ID`); ban passes `revoke_messages: true` and cleans up `group_members`, `channel_members`, and `chat_allowed`.
8. **MembershipService** (`src/membership/`) — the free key's two steps (community chat, developer channel) for accounts account marks with the condition, plus full member roster sync via `chat_member` (`PUT/DELETE /svc/community-members/{group|channel}/{telegram_id}`) separately from API accounts. account decides (`key_state` none/active/stopped on the entitlement, `POST /svc/accounts/:id/membership/check`); the bot only renders: `/start` without a key → START (tariffs), free tariff → steps in the same message, `membership_*` buttons are global actions, `chat_member` updates (enabled via `allowedUpdates`) → sync rosters + notice only on active→stopped and stopped→active.

## Important Conventions

- **Scene creation**: extend `AbstractScene` (or `TariffPickScene` for catalog pickers), register as provider in `BotModule`, config in `src/constants/scenes.const.ts`, name in `CommandEnum`.
- **Idempotency**: `payment_flags.attemptId` is the billing `Idempotency-Key`. It rotates on tariff/months change and after a cancel — a stale key would return the old payment.
- **User-facing tariff names** come from `display_name` (catalog), `code` is for logs/lookup only.
- **HTML parse mode** everywhere; scene copy lives in `scenes.const.ts`.
- **Errors**: `AllExceptionFilter` logs every exception and answers in private chats (incl. callback queries).
- The broad `@Action` regex in `bot.update.ts` excludes scene-local action prefixes (`tariff_`, `months_`, `user_`, …) — add new prefixes there when introducing scene actions.

## Deployment

[Общий справочник инфраструктуры](/home/mdwit/projects/kinoflow/infrastructure/INFRASTRUCTURE.md) — размещение, активный чарт и секреты. Required env: `BOT_TOKEN`, `REDIS_URL`, `CHAT_ID`, `ADMIN_CHAT_ID`, `AUTH_SERVICE_URL/TOKEN`, `ACCOUNT_SERVICE_URL/TOKEN`, `BILLING_SERVICE_URL/TOKEN`, `NATS_URL`, `UPDATE_API_BASE_URL`; optional `ENABLE_HTTP_SERVER` (health endpoint :3000), `TELEGRAM_API_ROOT`, `SKIP_REBRAND_BLOCKER`, `DISABLE_SCHEDULERS`. `MONGO_URI` is gone — the bot has no Mongo. The two `*_TOKEN` values are the bot's service token at auth/account (label `bot`).

## Деньги владельца (READ THIS — без исключений)

**Любое лишнее, не прошенное действие — это потеря моих средств. Ты обязан их ценить и
стараться минимизировать траты, а не распыляться.**

- Делается РОВНО то, что попрошено. Претензия к существующему блоку/файлу/экрану — это
  задание на него, а не разрешение сдать всё, что у тебя накопилось в очереди.
- Прежде чем завести новую сущность (блок, страница, ручка, витрина, таблица, сервис) —
  назови вопрос, на который она отвечает и на который НЕ отвечает ни одна существующая.
  Не можешь назвать одной фразой — это дубль, не делай.
- Не понял, что означает число или зачем нужен экран, — спроси. Понимание объёмом не
  заменяется: несколько блоков с одними и теми же цифрами под разными названиями — признак
  того, что ты не разобрался, а не признак полноты.
- Цена лишней сущности умножается: контракт + тесты + ручка + витрина + ревью. Расширение
  рамки — главная статья расходов, а не мелочь на полях.
- Находка внутри задачи не расширяет задачу. Её место в отчёте мне, а не в следующем действии.
- Веер агентов и длинные прогоны стоят денег: цену крупного фан-аута назови ДО запуска.

Кейс 2026-08-07 (etna, ad-board): просьба была подправить ОДИН существующий блок — полоса
перекрывала текст, вместить в две строки — и показать nobanner. Вместо этого выкачено шесть
блоков, возвращающих одни и те же числа под разными именами, раскладка развалилась, стенд
дважды упал, а откатом снесены ровно те правки, которых я ждал. Дословно: «кто тебя просил
остальное что-то добавлять и менять?».
