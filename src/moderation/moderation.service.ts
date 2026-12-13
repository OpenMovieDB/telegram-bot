import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { RedisService } from '@liaoliaots/nestjs-redis';
import { InjectBot } from 'nestjs-telegraf';
import { Telegraf } from 'telegraf';
import Redis from 'ioredis';

import { AccountClient } from '../account/account.client';
import { AccountResponseDto } from '../account/dto/account-response.dto';
import { Context } from '../interfaces/context.interface';
import { BOT_NAME } from '../constants/bot-name.const';
import { SafeTelegramHelper } from '../helpers/safe-telegram.helper';
import { CHANNEL_DISCUSSION_CHAT_ID, DEVELOPER_CHANNEL_ID } from '../constants/chats.const';
import { createReviewKeyboard } from './keyboards/moderation.keyboards';

const REVIEW_NO_TEXT_PLACEHOLDER = 'Без текста (медиа или другой тип сообщения)';

interface TelegramUserChatInfo {
  username?: string;
  first_name?: string;
  last_name?: string;
  bio?: string;
  personal_chat?: {
    id?: number;
    username?: string;
    title?: string;
  };
}

// Извлекает текст спам-сообщения из текста уведомления админу (один формат с
// sendAdminReviewRequest). Заглушка для медиа без текста превращается в ''.
export function extractSampleMessageFromReview(reviewText: string): string {
  const match = reviewText.match(/💬 Сообщение: "([\s\S]*?)"(?=\n(?:🔗 |\nСообщение оставлено)|$)/);
  if (!match) return '';
  return match[1] === REVIEW_NO_TEXT_PLACEHOLDER ? '' : match[1];
}

@Injectable()
export class ModerationService {
  private readonly logger = new Logger(ModerationService.name);
  private readonly redis: Redis;
  private readonly chatId: number;
  private readonly channelId: number;
  private readonly adminChatId: number;
  // Чаты под модерацией входящих сообщений: сообщество @omdb_dev (CHAT_ID) и обсуждение канала @mdwit0r.
  private readonly moderatedChatIds: number[];
  // Все площадки для бана/разбана: сообщество @omdb_dev, канал @mdwit0r и обсуждение канала.
  private readonly banTargetIds: number[];

  private readonly SPAM_USER_PREFIX = 'spam:user:';
  private readonly SPAM_CHECK_PREFIX = 'spam:checked:';
  private readonly SPAM_PENDING_PREFIX = 'spam:pending:';
  private readonly CACHE_TTL = 3600; // 1 hour
  private readonly CHECK_COOLDOWN = 600; // 10 minutes
  private readonly PENDING_TTL = 86400; // 24 hours — ждём решения владельца, не дёргая его повторно
  private readonly PENDING_MESSAGES_LIMIT = 50; // сколько сообщений копим на удаление по одному решению
  private readonly APPROVED_TTL = 2592000; // 30 days — владелец решил не блокировать

  constructor(
    @InjectBot(BOT_NAME)
    private readonly bot: Telegraf<Context>,
    private readonly accountClient: AccountClient,
    private readonly redisService: RedisService,
    private readonly configService: ConfigService,
  ) {
    this.redis = this.redisService.getOrThrow();
    this.chatId = Number(configService.get('CHAT_ID'));
    this.channelId = Number(configService.get('CHANNEL_ID')) || DEVELOPER_CHANNEL_ID;
    this.adminChatId = Number(configService.get('ADMIN_CHAT_ID'));
    this.moderatedChatIds = [this.chatId, CHANNEL_DISCUSSION_CHAT_ID];
    this.banTargetIds = [this.chatId, this.channelId, CHANNEL_DISCUSSION_CHAT_ID];
  }

  isModeratedChat(chatId: number): boolean {
    return this.moderatedChatIds.includes(chatId);
  }

  async checkAndModerateUser(ctx: Context & { update: any }): Promise<void> {
    try {
      const message = ctx.update.message;
      // Пост канала, пересланный в обсуждение, и сообщение от имени чата: автор —
      // не человек, решать о нём нечего.
      if (message.sender_chat || message.is_automatic_forward) return;

      const chat = message.chat;
      const userId = message.from.id;
      const username = message.from.username || message.from.first_name || 'Unknown';
      const messageText = message.text || message.caption;

      // Пользователь уже ждёт решения владельца: сообщение не трогаем, только копим
      // его id, чтобы удалить всё разом, если владелец решит блокировать.
      if (await this.redis.exists(`${this.SPAM_PENDING_PREFIX}${userId}`)) {
        await this.trackPendingMessage(userId, chat.id, message.message_id);
        return;
      }

      // Проверяем кулдаун для избежания спама проверок
      const cooldownKey = `${this.SPAM_CHECK_PREFIX}${userId}`;
      const lastCheck = await this.redis.get(cooldownKey);
      if (lastCheck) {
        this.logger.debug(`User ${userId} check on cooldown, skipping`);
        return;
      }

      // Быстрая проверка в кэше
      const isUserAllowed = await this.checkUserInCache(userId);
      if (isUserAllowed === true) {
        this.logger.debug(`User ${userId} found in cache as allowed`);
        return;
      }

      if (isUserAllowed === false) {
        // Пользователь уже проверен и не найден в базе
        await this.requestAdminReview(ctx, { userId, username, messageText });
        return;
      }

      // Проверка в account-service
      // Клиент API или человек, которого владелец оставил в чатах (решение хранится
      // в account, chat_allowed) — на проверку не отправляется.
      let user: AccountResponseDto | null = null;
      let allowed = false;
      try {
        user = await this.checkUserInAccount(userId);
        if (!user) allowed = await this.accountClient.isAllowedInChats(userId);
      } catch (accountError) {
        // account недоступен — НЕ модерируем пользователя, только логируем
        this.logger.error(
          `account-service error when checking user ${userId} (@${username}), skipping moderation:`,
          accountError,
        );
        return;
      }

      if (user) {
        // Пользователь найден - кэшируем положительный результат
        await this.cacheUserCheck(userId, true);
        this.logger.log(`User ${userId} (@${username}) verified from database`);
      } else if (allowed) {
        await this.cacheUserCheck(userId, true, this.APPROVED_TTL);
        this.logger.log(`User ${userId} (@${username}) kept in chats by the owner earlier`);
      } else {
        // Пользователь не найден — сообщение не трогаем, отправляем владельцу на проверку
        await this.cacheUserCheck(userId, false);
        await this.requestAdminReview(ctx, { userId, username, messageText });
      }

      // Устанавливаем кулдаун для проверок
      await this.redis.setex(cooldownKey, this.CHECK_COOLDOWN, Date.now().toString());
    } catch (error) {
      this.logger.error(`Error in checkAndModerateUser for userId ${ctx.from?.id}:`, error);
    }
  }

  private async checkUserInCache(userId: number): Promise<boolean | null> {
    try {
      const cacheKey = `${this.SPAM_USER_PREFIX}${userId}`;
      const result = await this.redis.get(cacheKey);

      if (result === null) return null; // Не в кэше
      return result === 'exists';
    } catch (error) {
      this.logger.error(`Error checking user cache for ${userId}:`, error);
      return null;
    }
  }

  private async checkUserInAccount(userId: number): Promise<AccountResponseDto | null> {
    // Read-only резолв: модерация не должна создавать аккаунты.
    // null означает "пользователь не найден", ошибка означает "account недоступен".
    return this.accountClient.getByTelegramId(userId);
  }

  private async cacheUserCheck(userId: number, exists: boolean, ttl: number = this.CACHE_TTL): Promise<void> {
    try {
      const cacheKey = `${this.SPAM_USER_PREFIX}${userId}`;
      const value = exists ? 'exists' : 'not_exists';
      await this.redis.setex(cacheKey, ttl, value);

      this.logger.debug(`Cached user check for ${userId}: ${value}`);
    } catch (error) {
      this.logger.error(`Error caching user check for ${userId}:`, error);
    }
  }

  // Сообщение остаётся в чате, пользователь не блокируется: решение принимает владелец
  // кнопками в админ-чате. До его ответа повторные сообщения того же пользователя
  // уведомление не дублируют.
  private async requestAdminReview(
    ctx: Context & { update: any },
    userInfo: { userId: number; username: string; messageText: string },
  ): Promise<void> {
    try {
      const { userId, username, messageText } = userInfo;
      const { chat, message_id: messageId } = ctx.update.message;

      const pendingCount = await this.trackPendingMessage(userId, chat.id, messageId);
      if (pendingCount > 1) {
        this.logger.debug(`Review for user ${userId} already pending, not notifying admin again`);
        return;
      }

      this.logger.warn(`Suspicious message ${messageId} from user ${userId} (@${username}) sent to admin review`);

      await this.sendAdminReviewRequest(userId, username, messageText, chat, messageId);
    } catch (error) {
      this.logger.error(`Error requesting admin review for user ${userInfo.userId}:`, error);
    }
  }

  // Копим сообщения пользователя, ожидающего решения владельца, вместе с чатом:
  // удалить сообщение можно только в его чате. Возвращает, сколько сообщений уже
  // накоплено (1 — это первое, по нему шлётся уведомление).
  private async trackPendingMessage(userId: number, chatId: number, messageId: number): Promise<number> {
    const pendingKey = `${this.SPAM_PENDING_PREFIX}${userId}`;
    const count = await this.redis.lpush(pendingKey, `${chatId}:${messageId}`);
    await this.redis.ltrim(pendingKey, 0, this.PENDING_MESSAGES_LIMIT - 1);
    await this.redis.expire(pendingKey, this.PENDING_TTL);
    return count;
  }

  private async sendAdminReviewRequest(
    userId: number,
    username: string,
    messageText: string,
    chat: { id: number; title?: string },
    messageId: number,
  ): Promise<void> {
    try {
      const truncatedText = messageText?.slice(0, 200) || REVIEW_NO_TEXT_PLACEHOLDER;
      const messageLink = this.buildMessageLink(chat.id, messageId);
      const notificationText =
        `⚠️ Сообщение от незарегистрированного пользователя\n\n` +
        `🏠 Чат: ${chat.title ?? chat.id}\n` +
        `👤 User ID: ${userId}\n` +
        `📝 Username: @${username}\n` +
        `💬 Сообщение: "${truncatedText}"\n` +
        (messageLink ? `🔗 ${messageLink}\n` : '') +
        `\nСообщение оставлено в чате. Заблокировать — сообщения этого пользователя будут удалены.`;

      await SafeTelegramHelper.safeSend(
        () =>
          this.bot.telegram.sendMessage(
            this.adminChatId,
            notificationText,
            createReviewKeyboard(userId, chat.id, messageId),
          ),
        `Admin review request about user ${userId}`,
      );
    } catch (error) {
      this.logger.error(`Error sending admin review request for user ${userId}:`, error);
    }
  }

  private buildMessageLink(chatId: number, messageId: number): string | null {
    const raw = String(chatId);
    if (!raw.startsWith('-100')) return null;
    return `https://t.me/c/${raw.slice(4)}/${messageId}`;
  }

  // Решение владельца «заблокировать»: бан везде (@omdb_dev, @mdwit0r, обсуждение
  // канала) с revoke_messages: true + удаление накопленных сообщений + сохранение
  // снимка профиля/био в banned_members + очистка group_members, channel_members и chat_allowed.
  // chatId/messageId — сообщение с кнопки; кнопки до чатов в данных указывают на CHAT_ID.
  async banUser(
    userId: number,
    chatId: number | undefined,
    messageId: number,
    sampleMessage?: string,
    fallbackUsername?: string,
  ): Promise<boolean> {
    try {
      this.logger.log(`Banning user ${userId} by admin decision across group, channel, and discussion`);

      let banned = false;
      for (const id of this.banTargetIds) {
        const result = await SafeTelegramHelper.safeSend(
          () => this.bot.telegram.banChatMember(id, userId, undefined, { revoke_messages: true }),
          `Ban user ${userId} in chat ${id} by admin decision`,
        );
        banned = banned || result !== undefined;
      }

      const pendingKey = `${this.SPAM_PENDING_PREFIX}${userId}`;
      const collected = await this.redis.lrange(pendingKey, 0, -1);
      const messages = new Set<string>([`${chatId ?? this.chatId}:${messageId}`]);
      for (const entry of collected) {
        // Записи до чатов в данных — голый id сообщения в CHAT_ID.
        messages.add(entry.includes(':') ? entry : `${this.chatId}:${entry}`);
      }

      for (const entry of messages) {
        const [chat, message] = entry.split(':').map(Number);
        if (!Number.isFinite(chat) || !Number.isFinite(message)) continue;
        await SafeTelegramHelper.safeSend(
          () => this.bot.telegram.deleteMessage(chat, message),
          `Delete message ${message} in chat ${chat} from user ${userId}`,
        );
      }

      if (banned) {
        await this.recordBannedProfile(userId, sampleMessage, fallbackUsername);
        await this.cleanupBannedUserRecords(userId);
      }

      await this.cacheUserCheck(userId, false);
      await this.redis.del(pendingKey);

      this.logger.log(`Deleted ${messages.size} message(s) from banned user ${userId}`);

      return banned;
    } catch (error) {
      this.logger.error(`Error banning user ${userId}:`, error);
      return false;
    }
  }

  private async recordBannedProfile(userId: number, sampleMessage?: string, fallbackUsername?: string): Promise<void> {
    try {
      const chat = (await SafeTelegramHelper.safeSend(
        () => this.bot.telegram.getChat(userId),
        `Fetch profile/bio of banned user ${userId}`,
        0,
      )) as TelegramUserChatInfo | undefined;
      const personalChat = chat?.personal_chat;
      const username = chat?.username ?? (fallbackUsername && fallbackUsername !== 'Unknown' ? fallbackUsername : '');
      await this.accountClient.recordBannedMember(userId, {
        username,
        first_name: chat?.first_name ?? '',
        last_name: chat?.last_name ?? '',
        bio: chat?.bio ?? '',
        personal_channel_id: typeof personalChat?.id === 'number' ? personalChat.id : null,
        personal_channel_username: personalChat?.username ?? '',
        personal_channel_title: personalChat?.title ?? '',
        sample_message: sampleMessage ?? '',
        source: 'moderation',
      });
    } catch (error) {
      this.logger.error(`Failed to record banned profile for user ${userId}: ${(error as Error).message}`);
    }
  }

  private async cleanupBannedUserRecords(userId: number): Promise<void> {
    const cleanups: Array<[string, () => Promise<void>]> = [
      ['group_members', () => this.accountClient.removeCommunityMember('group', userId)],
      ['channel_members', () => this.accountClient.removeCommunityMember('channel', userId)],
      ['chat_allowed', () => this.accountClient.disallowInChats(userId)],
    ];
    for (const [target, run] of cleanups) {
      try {
        await run();
      } catch (error) {
        this.logger.error(`Failed to remove banned user ${userId} from ${target}: ${(error as Error).message}`);
      }
    }
  }

  // Решение владельца «не блокировать»: сообщение остаётся, пользователь больше не
  // попадает на проверку. Аккаунт и ключ API ему не заводятся: он участник чата, не
  // обязательно клиент API. Решение хранится в account (таблица chat_allowed), кэш
  // бота — только ускорение. account недоступен — ошибка уходит владельцу: решение
  // не сохранено, кнопку надо нажать ещё раз.
  async approveUser(userId: number): Promise<void> {
    await this.accountClient.allowInChats(userId);
    await this.cacheUserCheck(userId, true, this.APPROVED_TTL);
    await this.redis.del(`${this.SPAM_PENDING_PREFIX}${userId}`, `${this.SPAM_CHECK_PREFIX}${userId}`);

    this.logger.log(`Admin approved user ${userId}, message kept in chat`);
  }

  // Разбан = «не блокировать» + снятие бана везде (@omdb_dev, @mdwit0r, обсуждение).
  // Сначала сохраняется решение: если account не ответил, в Telegram ничего не меняется
  // и повтор кнопки начинает с чистого листа; повтор после сохранения безвреден.
  // Ключ API не выдаётся. true — решение сохранено и хотя бы в одном месте бан снят.
  async unbanUser(userId: number): Promise<boolean> {
    try {
      this.logger.log(`Unbanning user ${userId} by admin request`);

      await this.approveUser(userId);

      let unbanned = false;
      for (const id of this.banTargetIds) {
        const result = await SafeTelegramHelper.safeSend(
          () => this.bot.telegram.unbanChatMember(id, userId, { only_if_banned: true }),
          `Unban user ${userId} in chat ${id}`,
        );
        unbanned = unbanned || result !== undefined;
      }
      if (!unbanned) return false;

      try {
        await this.accountClient.removeBannedMember(userId);
      } catch (error) {
        this.logger.error(`Failed to remove unbanned user ${userId} from banned_members: ${(error as Error).message}`);
      }

      this.logger.log(`Unbanned user ${userId}`);
      return true;
    } catch (error) {
      this.logger.error(`Error unbanning user ${userId}:`, error);
      return false;
    }
  }

  async clearUserCache(userId: number): Promise<void> {
    try {
      const cacheKey = `${this.SPAM_USER_PREFIX}${userId}`;
      const cooldownKey = `${this.SPAM_CHECK_PREFIX}${userId}`;
      const pendingKey = `${this.SPAM_PENDING_PREFIX}${userId}`;

      await this.redis.del(cacheKey, cooldownKey, pendingKey);

      this.logger.log(`Cleared cache for user ${userId}`);
    } catch (error) {
      this.logger.error(`Error clearing cache for user ${userId}:`, error);
    }
  }
}
