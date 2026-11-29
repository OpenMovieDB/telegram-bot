// Кнопки решения по сообщению несут чат: модерируется несколько чатов. Кнопки,
// отправленные до этого, чата не несут — сообщение в них из CHAT_ID.
export const MODERATION_BAN_ACTION = /^modban_(\d+)(?:_(-\d+))?_(\d+)$/;
export const MODERATION_KEEP_ACTION = /^modkeep_(\d+)(?:_(-\d+))?$/;

export const createReviewKeyboard = (userId: number, chatId: number, messageId: number) => ({
  reply_markup: {
    inline_keyboard: [
      [
        {
          text: '🚫 Заблокировать и удалить сообщения',
          callback_data: `modban_${userId}_${chatId}_${messageId}`,
        },
      ],
      [
        {
          text: '✅ Не блокировать',
          callback_data: `modkeep_${userId}_${chatId}`,
        },
      ],
    ],
  },
});

export const createUnbanKeyboard = (userId: number, username: string) => ({
  reply_markup: {
    inline_keyboard: [
      [
        {
          text: '✅ Разбанить пользователя',
          callback_data: `unban_${userId}`,
        },
      ],
      [
        {
          text: '❌ Оставить в бане',
          callback_data: `ignore_${userId}`,
        },
      ],
    ],
  },
});

export const createUnbanConfirmationKeyboard = (userId: number) => ({
  reply_markup: {
    inline_keyboard: [
      [
        {
          text: '🔄 Очистить кэш пользователя',
          callback_data: `clear_cache_${userId}`,
        },
      ],
    ],
  },
});
