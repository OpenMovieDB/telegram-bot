import { BotUpdate } from '../bot.update';
import { CHANNEL_DISCUSSION_CHAT_ID, DEVELOPER_CHANNEL_ID } from '../constants/chats.const';
import { SafeTelegramHelper } from '../helpers/safe-telegram.helper';
import { MembershipService } from '../membership/membership.service';
import { MODERATION_BAN_ACTION, MODERATION_KEEP_ACTION } from './keyboards/moderation.keyboards';
import { ModerationService } from './moderation.service';

// Требование владельца 2026-11-30: «проверять в группе и в чате юзеров … чат канал @mdwit0r / Можно так же мне
// слать как в чата omdb если пользователь нам неизвестен он не наш клиент - то предлагать его мне на модерацию
// если я баню удалять все». Путь: апдейт Telegram → BotUpdate → ModerationService/MembershipService → Telegram/account.
// Подменён только внешний мир: Bot API, account-service, Redis.

const COMMUNITY = -1001665946947; // @omdb_dev, CHAT_ID в проде
const CHANNEL = DEVELOPER_CHANNEL_ID; // @mdwit0r
const CHANNEL_CHAT = CHANNEL_DISCUSSION_CHAT_ID; // обсуждение канала @mdwit0r
const ALL_BAN_TARGETS = [COMMUNITY, CHANNEL, CHANNEL_CHAT];
const ADMIN = 776078743;
const STRANGER = 555;
const CLIENT = 777;

class FakeRedis {
  private kv = new Map<string, string>();
  private lists = new Map<string, string[]>();
  async exists(key: string) {
    return this.kv.has(key) || this.lists.has(key) ? 1 : 0;
  }
  async get(key: string) {
    return this.kv.get(key) ?? null;
  }
  async setex(key: string, _ttl: number, value: string) {
    this.kv.set(key, value);
  }
  async lpush(key: string, value: string) {
    const list = this.lists.get(key) ?? [];
    list.unshift(value);
    this.lists.set(key, list);
    return list.length;
  }
  async ltrim(key: string, start: number, stop: number) {
    this.lists.set(key, (this.lists.get(key) ?? []).slice(start, stop + 1));
  }
  async expire() {
    return 1;
  }
  async lrange(key: string) {
    return [...(this.lists.get(key) ?? [])];
  }
  async del(...keys: string[]) {
    for (const key of keys) {
      this.kv.delete(key);
      this.lists.delete(key);
    }
  }
}

// chatAllowed, groupMembers, channelMembers — таблицы в account: живут дольше бота и его кэша.
function setup(
  opts: {
    accountDown?: boolean;
    banFails?: boolean;
    allowFails?: boolean;
    chatAllowed?: Set<number>;
    groupMembers?: Map<number, any>;
    channelMembers?: Map<number, any>;
    bannedMembers?: Map<number, any>;
    chatProfile?: Record<string, any>;
  } = {},
) {
  const chatAllowed = opts.chatAllowed ?? new Set<number>();
  const groupMembers = opts.groupMembers ?? new Map<number, any>();
  const channelMembers = opts.channelMembers ?? new Map<number, any>();
  const bannedMembers = opts.bannedMembers ?? new Map<number, any>();
  const telegram = {
    sendMessage: jest.fn().mockResolvedValue({ message_id: 1 }),
    banChatMember: opts.banFails
      ? jest.fn().mockRejectedValue(new Error('not enough rights'))
      : jest.fn().mockResolvedValue(true),
    unbanChatMember: jest.fn().mockResolvedValue(true),
    deleteMessage: jest.fn().mockResolvedValue(true),
    getChat: jest.fn().mockResolvedValue(
      opts.chatProfile ?? {
        id: STRANGER,
        username: `u${STRANGER}`,
        first_name: 'Spam',
        bio: 'https://t.me/spam_vpn_bot',
        personal_chat: { id: -100777, username: 'dirty_ch', title: 'Dirty Channel' },
      },
    ),
  };
  const accountClient = {
    getByTelegramId: jest.fn(async (id: number) => {
      if (opts.accountDown) throw new Error('account unavailable');
      return id === CLIENT ? { id: 'acc-client', telegram_id: CLIENT } : null;
    }),
    upsertByTelegramId: jest.fn(async (id: number) => ({ id: `acc-${id}`, telegram_id: id, api_key: 'K' })),
    updateTelegramProfile: jest.fn().mockResolvedValue(undefined),
    allowInChats: jest.fn(async (id: number) => {
      if (opts.accountDown || opts.allowFails) throw new Error('account unavailable');
      chatAllowed.add(id);
    }),
    disallowInChats: jest.fn(async (id: number) => {
      if (opts.accountDown) throw new Error('account unavailable');
      chatAllowed.delete(id);
    }),
    isAllowedInChats: jest.fn(async (id: number) => {
      if (opts.accountDown) throw new Error('account unavailable');
      return chatAllowed.has(id);
    }),
    upsertCommunityMember: jest.fn(async (scope: 'group' | 'channel', id: number, member: any) => {
      if (opts.accountDown) throw new Error('account unavailable');
      (scope === 'group' ? groupMembers : channelMembers).set(id, member);
    }),
    removeCommunityMember: jest.fn(async (scope: 'group' | 'channel', id: number) => {
      if (opts.accountDown) throw new Error('account unavailable');
      (scope === 'group' ? groupMembers : channelMembers).delete(id);
    }),
    recordBannedMember: jest.fn(async (id: number, member: any) => {
      if (opts.accountDown) throw new Error('account unavailable');
      bannedMembers.set(id, member);
    }),
    removeBannedMember: jest.fn(async (id: number) => {
      if (opts.accountDown) throw new Error('account unavailable');
      bannedMembers.delete(id);
    }),
    checkMembership: jest.fn().mockResolvedValue({
      membership_required: false,
      telegram_linked: true,
      in_chat: true,
      in_channel: true,
      key_state: 'active',
      key_state_before: 'active',
    }),
  };
  const redis = new FakeRedis();
  const config = { get: (key: string) => ({ CHAT_ID: String(COMMUNITY), ADMIN_CHAT_ID: String(ADMIN) }[key]) };
  const moderation = new ModerationService(
    { telegram } as any,
    accountClient as any,
    { getOrThrow: () => redis } as any,
    config as any,
  );
  const membership = new MembershipService({ telegram } as any, accountClient as any, config as any);
  const update = new BotUpdate(
    {} as any,
    {} as any,
    {} as any,
    config as any,
    {} as any,
    moderation,
    {} as any,
    accountClient as any,
    membership,
  );
  return { update, telegram, accountClient, chatAllowed, groupMembers, channelMembers, bannedMembers };
}

function groupMessage(
  chatId: number,
  messageId: number,
  from: number,
  extra: Record<string, any> = {},
): Record<string, any> {
  const title = chatId === CHANNEL_CHAT ? 'Женя пишет код Chat' : 'Developer Community | Open Movie Database';
  const message = {
    message_id: messageId,
    chat: { id: chatId, type: 'supergroup', title },
    from: { id: from, username: `u${from}`, first_name: 'Spam' },
    text: 'купи крипту',
    ...extra,
  };
  return { update: { message }, chat: message.chat, from: message.from };
}

// Владелец жмёт кнопку из присланного ему уведомления: данные кнопки идут через те же
// регулярки, что и в @Action.
function adminPress(sendMessage: jest.Mock, buttonIndex: number, call = 0) {
  const [, text, extra] = sendMessage.mock.calls[call];
  const data: string = extra.reply_markup.inline_keyboard[buttonIndex][0].callback_data;
  const pattern = data.startsWith('modban_') ? MODERATION_BAN_ACTION : MODERATION_KEEP_ACTION;
  return pressData(data, pattern, text);
}

function pressData(data: string, pattern: RegExp, text = 'Username: @u555') {
  return {
    from: { id: ADMIN },
    chat: { id: ADMIN, type: 'private' },
    match: data.match(pattern),
    update: { callback_query: { data, message: { text } } },
    answerCbQuery: jest.fn().mockResolvedValue(undefined),
    editMessageText: jest.fn().mockResolvedValue(undefined),
  } as any;
}

beforeEach(() => {
  jest.spyOn(SafeTelegramHelper, 'safeSend').mockImplementation(async (fn: () => Promise<any>) => {
    try {
      return await fn();
    } catch {
      return undefined;
    }
  });
});

afterEach(() => jest.restoreAllMocks());

describe('Модерация: незнакомец в чате канала @mdwit0r', () => {
  it('сообщение незнакомца в обсуждении канала уходит владельцу на модерацию с чатом и ссылкой', async () => {
    const { update, telegram } = setup();

    await update.onGroupText(groupMessage(CHANNEL_CHAT, 40, STRANGER) as any);

    expect(telegram.sendMessage).toHaveBeenCalledTimes(1);
    const [to, text, extra] = telegram.sendMessage.mock.calls[0];
    expect(to).toBe(ADMIN);
    expect(text).toContain('Чат: Женя пишет код Chat');
    expect(text).toContain('User ID: 555');
    expect(text).toContain('https://t.me/c/2098724877/40');
    expect(extra.reply_markup.inline_keyboard.flat().map((b: any) => b.callback_data)).toEqual([
      `modban_555_${CHANNEL_CHAT}_40`,
      'modkeep_555',
    ]);
    // Ничего не удаляется и не банится без решения владельца
    expect(telegram.banChatMember).not.toHaveBeenCalled();
    expect(telegram.deleteMessage).not.toHaveBeenCalled();
  });

  it('медиа незнакомца в обсуждении канала тоже уходит на модерацию', async () => {
    const { update, telegram } = setup();
    const ctx = groupMessage(CHANNEL_CHAT, 41, STRANGER, { text: undefined, sticker: { file_id: 'x' } });

    await update.onGroupMessage(ctx as any);

    expect(telegram.sendMessage).toHaveBeenCalledTimes(1);
    expect(telegram.sendMessage.mock.calls[0][1]).toContain('Без текста');
  });

  it('наш клиент пишет в обсуждении канала — владельца не беспокоят', async () => {
    const { update, telegram } = setup();

    await update.onGroupText(groupMessage(CHANNEL_CHAT, 42, CLIENT) as any);

    expect(telegram.sendMessage).not.toHaveBeenCalled();
  });

  it('пост канала, автоматически пересланный в обсуждение, не модерируется', async () => {
    const { update, telegram, accountClient } = setup();
    const ctx = groupMessage(CHANNEL_CHAT, 43, 777000, {
      is_automatic_forward: true,
      sender_chat: { id: -1002101039467, type: 'channel' },
    });

    await update.onGroupText(ctx as any);

    expect(accountClient.getByTelegramId).not.toHaveBeenCalled();
    expect(telegram.sendMessage).not.toHaveBeenCalled();
  });

  it('сообщение от имени канала или анонимного админа не модерируется', async () => {
    const { update, telegram } = setup();
    const ctx = groupMessage(CHANNEL_CHAT, 44, 136817688, { sender_chat: { id: -100999, type: 'channel' } });

    await update.onGroupText(ctx as any);

    expect(telegram.sendMessage).not.toHaveBeenCalled();
  });

  it('чужой чат, где бот есть, не модерируется', async () => {
    const { update, telegram, accountClient } = setup();

    await update.onGroupText(groupMessage(-100123, 1, STRANGER) as any);

    expect(accountClient.getByTelegramId).not.toHaveBeenCalled();
    expect(telegram.sendMessage).not.toHaveBeenCalled();
  });

  it('account недоступен — никого не трогаем и владельцу не шлём (fail open)', async () => {
    const { update, telegram } = setup({ accountDown: true });

    await update.onGroupText(groupMessage(CHANNEL_CHAT, 45, STRANGER) as any);

    expect(telegram.sendMessage).not.toHaveBeenCalled();
    expect(telegram.banChatMember).not.toHaveBeenCalled();
  });
});

describe('Модерация: сообщество @omdb_dev работает как раньше', () => {
  it('незнакомец в сообществе уходит на модерацию, кнопки несут чат сообщества', async () => {
    const { update, telegram } = setup();

    await update.onGroupText(groupMessage(COMMUNITY, 10, STRANGER) as any);

    const [, text, extra] = telegram.sendMessage.mock.calls[0];
    expect(text).toContain('https://t.me/c/1665946947/10');
    expect(extra.reply_markup.inline_keyboard[0][0].callback_data).toBe(`modban_555_${COMMUNITY}_10`);
  });

  it('повторные сообщения во время проверки владельцу не дублируются', async () => {
    const { update, telegram } = setup();

    await update.onGroupText(groupMessage(COMMUNITY, 10, STRANGER) as any);
    await update.onGroupText(groupMessage(COMMUNITY, 11, STRANGER) as any);
    await update.onGroupText(groupMessage(CHANNEL_CHAT, 50, STRANGER) as any);

    expect(telegram.sendMessage).toHaveBeenCalledTimes(1);
  });
});

describe('Модерация: «заблокировать» удаляет всё', () => {
  it('бан сносит все сообщения, банит везде (группа, канал, обсуждение) с revoke_messages, пишет био в banned_members и чистит базы', async () => {
    const groupMembers = new Map([[STRANGER, { status: 'member' }]]);
    const channelMembers = new Map([[STRANGER, { status: 'member' }]]);
    const chatAllowed = new Set<number>();
    const bannedMembers = new Map<number, any>();
    const { update, telegram } = setup({ groupMembers, channelMembers, chatAllowed, bannedMembers });
    await update.onGroupText(groupMessage(CHANNEL_CHAT, 40, STRANGER) as any);
    await update.onGroupText(groupMessage(CHANNEL_CHAT, 41, STRANGER) as any);
    await update.onGroupText(groupMessage(COMMUNITY, 12, STRANGER) as any);
    chatAllowed.add(STRANGER);

    const press = adminPress(telegram.sendMessage, 0);
    await update.onModerationBan(press);

    expect(telegram.banChatMember.mock.calls.map((c: any[]) => c[0]).sort()).toEqual([...ALL_BAN_TARGETS].sort());
    for (const call of telegram.banChatMember.mock.calls) {
      expect(call[1]).toBe(STRANGER);
      expect(call[3]).toEqual({ revoke_messages: true });
    }
    expect(telegram.deleteMessage.mock.calls.map((c: any[]) => `${c[0]}:${c[1]}`).sort()).toEqual(
      [`${CHANNEL_CHAT}:40`, `${CHANNEL_CHAT}:41`, `${COMMUNITY}:12`].sort(),
    );
    expect(groupMembers.has(STRANGER)).toBe(false);
    expect(channelMembers.has(STRANGER)).toBe(false);
    expect(chatAllowed.has(STRANGER)).toBe(false);
    expect(bannedMembers.get(STRANGER)).toEqual({
      username: `u${STRANGER}`,
      first_name: 'Spam',
      last_name: '',
      bio: 'https://t.me/spam_vpn_bot',
      personal_channel_id: -100777,
      personal_channel_username: 'dirty_ch',
      personal_channel_title: 'Dirty Channel',
      sample_message: 'купи крипту',
      source: 'moderation',
    });
    expect(press.editMessageText.mock.calls[0][0]).toContain('заблокирован');
  });

  it('кнопка, отправленная до этой правки (без чата), банит везде и удаляет в сообществе', async () => {
    const { update, telegram } = setup();

    await update.onModerationBan(pressData('modban_555_10', MODERATION_BAN_ACTION));

    expect(telegram.deleteMessage).toHaveBeenCalledWith(COMMUNITY, 10);
    expect(telegram.banChatMember).toHaveBeenCalledWith(COMMUNITY, STRANGER, undefined, { revoke_messages: true });
    expect(telegram.banChatMember).toHaveBeenCalledWith(CHANNEL, STRANGER, undefined, { revoke_messages: true });
    expect(telegram.banChatMember).toHaveBeenCalledWith(CHANNEL_CHAT, STRANGER, undefined, { revoke_messages: true });
  });

  it('Telegram отказал в бане везде — владелец видит «не удалось», таблицы участников и banned_members не тронуты', async () => {
    const groupMembers = new Map([[STRANGER, { status: 'member' }]]);
    const bannedMembers = new Map<number, any>();
    const { update, telegram } = setup({ banFails: true, groupMembers, bannedMembers });
    await update.onGroupText(groupMessage(CHANNEL_CHAT, 40, STRANGER) as any);

    const press = adminPress(telegram.sendMessage, 0);
    await update.onModerationBan(press);

    expect(press.editMessageText.mock.calls[0][0]).toContain('Не удалось заблокировать');
    expect(groupMembers.has(STRANGER)).toBe(true);
    expect(bannedMembers.has(STRANGER)).toBe(false);
    expect(telegram.getChat).not.toHaveBeenCalled();
  });

  it('сбой getChat не срывает бан: сохраняются sample_message и username, базы чистятся', async () => {
    const groupMembers = new Map([[STRANGER, { status: 'member' }]]);
    const bannedMembers = new Map<number, any>();
    const { update, telegram } = setup({ groupMembers, bannedMembers });
    telegram.getChat.mockRejectedValue(new Error('chat not found'));
    await update.onGroupText(groupMessage(CHANNEL_CHAT, 40, STRANGER) as any);

    const press = adminPress(telegram.sendMessage, 0);
    await update.onModerationBan(press);

    expect(press.editMessageText.mock.calls[0][0]).toContain('заблокирован');
    expect(groupMembers.has(STRANGER)).toBe(false);
    expect(bannedMembers.get(STRANGER)).toEqual({
      username: `u${STRANGER}`,
      first_name: '',
      last_name: '',
      bio: '',
      personal_channel_id: null,
      personal_channel_username: '',
      personal_channel_title: '',
      sample_message: 'купи крипту',
      source: 'moderation',
    });
  });

  it('сбой recordBannedMember не срывает бан и очистку group_members/channel_members/chat_allowed', async () => {
    const groupMembers = new Map([[STRANGER, { status: 'member' }]]);
    const channelMembers = new Map([[STRANGER, { status: 'member' }]]);
    const chatAllowed = new Set<number>();
    const { update, telegram, accountClient } = setup({ groupMembers, channelMembers, chatAllowed });
    accountClient.recordBannedMember.mockRejectedValue(new Error('account down'));
    await update.onGroupText(groupMessage(CHANNEL_CHAT, 40, STRANGER) as any);
    chatAllowed.add(STRANGER);

    const press = adminPress(telegram.sendMessage, 0);
    await update.onModerationBan(press);

    expect(press.editMessageText.mock.calls[0][0]).toContain('заблокирован');
    expect(groupMembers.has(STRANGER)).toBe(false);
    expect(channelMembers.has(STRANGER)).toBe(false);
    expect(chatAllowed.has(STRANGER)).toBe(false);
  });

  it('медиа без текста не пишет UI-заглушку в sample_message; многострочный текст с кавычками сохраняется целиком', async () => {
    const bannedMembers = new Map<number, any>();
    const { update, telegram } = setup({ bannedMembers });
    await update.onGroupMessage(
      groupMessage(CHANNEL_CHAT, 41, STRANGER, { text: undefined, sticker: { file_id: 'x' } }) as any,
    );
    await update.onModerationBan(adminPress(telegram.sendMessage, 0));
    expect(bannedMembers.get(STRANGER).sample_message).toBe('');

    const multiline = 'Лучший "VPN"\nhttps://t.me/spam_vpn';
    const second = setup({ bannedMembers });
    await second.update.onGroupText(groupMessage(CHANNEL_CHAT, 42, STRANGER, { text: multiline }) as any);
    await second.update.onModerationBan(adminPress(second.telegram.sendMessage, 0));
    expect(bannedMembers.get(STRANGER).sample_message).toBe(multiline);
  });

  it('фото с caption передаёт caption на модерацию и сохраняет его в sample_message при бане', async () => {
    const bannedMembers = new Map<number, any>();
    const { update, telegram } = setup({ bannedMembers });
    await update.onGroupMessage(
      groupMessage(CHANNEL_CHAT, 43, STRANGER, { text: undefined, photo: [{}], caption: 'Скидки на VPN' }) as any,
    );
    await update.onModerationBan(adminPress(telegram.sendMessage, 0));
    expect(bannedMembers.get(STRANGER).sample_message).toBe('Скидки на VPN');
  });

  it('разбан снимает бан во всех трёх местах, удаляет из banned_members, ключ API не выдаёт и больше не проверяет', async () => {
    const bannedMembers = new Map([[STRANGER, { bio: 'spam' }]]);
    const { update, telegram, accountClient } = setup({ bannedMembers });
    const press = pressData('unban_555', /^unban_(\d+)$/);

    await update.onUnbanUser(press);
    await update.onGroupText(groupMessage(CHANNEL_CHAT, 80, STRANGER) as any);

    expect(telegram.unbanChatMember.mock.calls.map((c: any[]) => c[0]).sort()).toEqual([...ALL_BAN_TARGETS].sort());
    expect(bannedMembers.has(STRANGER)).toBe(false);
    expect(accountClient.upsertByTelegramId).not.toHaveBeenCalled();
    expect(accountClient.updateTelegramProfile).not.toHaveBeenCalled();
    expect(press.editMessageText.mock.calls[0][0]).toContain('разбанен во всех чатах');
    expect(press.editMessageText.mock.calls[0][0]).not.toContain('Токен');
    expect(telegram.sendMessage).not.toHaveBeenCalled();
  });

  it('Telegram не снял бан ни в одном чате — владелец видит ошибку, запись в banned_members остаётся', async () => {
    const bannedMembers = new Map([[STRANGER, { bio: 'spam' }]]);
    const { update, telegram } = setup({ bannedMembers });
    telegram.unbanChatMember.mockRejectedValue(new Error('not enough rights'));
    const press = pressData('unban_555', /^unban_(\d+)$/);

    await update.onUnbanUser(press);

    expect(press.editMessageText.mock.calls[0][0]).toContain('Ошибка при разбане');
    expect(bannedMembers.has(STRANGER)).toBe(true);
  });

  it('сбой removeBannedMember не срывает разбан', async () => {
    const { update, accountClient } = setup();
    accountClient.removeBannedMember.mockRejectedValue(new Error('account down'));
    const press = pressData('unban_555', /^unban_(\d+)$/);

    await update.onUnbanUser(press);

    expect(press.editMessageText.mock.calls[0][0]).toContain('разбанен во всех чатах');
  });
});

// Владелец 2026-11-30: «он там не обязхательно будет в апи моем тогда а чисто в чатах то есть токен не нужно ему
// давать» — «не блокировать» не заводит аккаунт и не выдаёт ключ API.
describe('Модерация: «не блокировать»', () => {
  for (const [name, chat, msg] of [
    ['в обсуждении канала', CHANNEL_CHAT, 40],
    ['в сообществе', COMMUNITY, 10],
  ] as const) {
    it(`${name}: сообщение остаётся, аккаунт и ключ API не заводятся`, async () => {
      const { update, telegram, accountClient } = setup();
      await update.onGroupText(groupMessage(chat, msg, STRANGER) as any);

      const press = adminPress(telegram.sendMessage, 1);
      await update.onModerationKeep(press);

      expect(accountClient.upsertByTelegramId).not.toHaveBeenCalled();
      expect(accountClient.updateTelegramProfile).not.toHaveBeenCalled();
      expect(telegram.deleteMessage).not.toHaveBeenCalled();
      expect(telegram.banChatMember).not.toHaveBeenCalled();
      expect(press.editMessageText.mock.calls[0][0]).toContain('не заблокирован');
    });
  }

  it('после «не блокировать» его сообщения в обоих чатах больше не приходят на модерацию', async () => {
    const { update, telegram } = setup();
    await update.onGroupText(groupMessage(CHANNEL_CHAT, 40, STRANGER) as any);
    await update.onModerationKeep(adminPress(telegram.sendMessage, 1));

    await update.onGroupText(groupMessage(CHANNEL_CHAT, 70, STRANGER) as any);
    await update.onGroupText(groupMessage(COMMUNITY, 71, STRANGER) as any);

    expect(telegram.sendMessage).toHaveBeenCalledTimes(1);
  });

  it('кнопка «не блокировать» из старого уведомления работает', async () => {
    const { update, accountClient } = setup();
    const press = pressData('modkeep_555', MODERATION_KEEP_ACTION);

    await update.onModerationKeep(press);

    expect(press.match).not.toBeNull();
    expect(accountClient.upsertByTelegramId).not.toHaveBeenCalled();
    expect(press.answerCbQuery).toHaveBeenCalledWith('✅ Оставлено без блокировки');
  });
});

// Владелец 2026-11-30: «ну зачсем мне блят ьв кеше бота … таблицу сделал в базе отдельную?» — решение
// «оставить в чатах» хранится в account (chat_allowed), а не только в кэше бота.
describe('Модерация: решение владельца хранится в базе', () => {
  it('«не блокировать» записывается в account, а не только в кэш', async () => {
    const { update, telegram, chatAllowed } = setup();
    await update.onGroupText(groupMessage(CHANNEL_CHAT, 40, STRANGER) as any);

    await update.onModerationKeep(adminPress(telegram.sendMessage, 1));

    expect(chatAllowed.has(STRANGER)).toBe(true);
  });

  it('после потери кэша бота (вытеснение, новый Dragonfly) человек не возвращается на модерацию', async () => {
    const table = new Set<number>();
    const before = setup({ chatAllowed: table });
    await before.update.onGroupText(groupMessage(CHANNEL_CHAT, 40, STRANGER) as any);
    await before.update.onModerationKeep(adminPress(before.telegram.sendMessage, 1));

    const after = setup({ chatAllowed: table }); // тот же account, пустой кэш
    await after.update.onGroupText(groupMessage(COMMUNITY, 90, STRANGER) as any);

    expect(after.telegram.sendMessage).not.toHaveBeenCalled();
    expect(after.accountClient.upsertByTelegramId).not.toHaveBeenCalled();
  });

  it('разбан тоже записывается в account и переживает потерю кэша', async () => {
    const table = new Set<number>();
    const before = setup({ chatAllowed: table });
    await before.update.onUnbanUser(pressData('unban_555', /^unban_(\d+)$/));

    const after = setup({ chatAllowed: table });
    await after.update.onGroupText(groupMessage(CHANNEL_CHAT, 91, STRANGER) as any);

    expect(table.has(STRANGER)).toBe(true);
    expect(after.telegram.sendMessage).not.toHaveBeenCalled();
  });

  it('account не сохранил решение — владелец видит ошибку, человек остаётся на проверке', async () => {
    const { update, telegram } = setup({ allowFails: true });
    await update.onGroupText(groupMessage(CHANNEL_CHAT, 40, STRANGER) as any);

    const press = adminPress(telegram.sendMessage, 1);
    await update.onModerationKeep(press);

    expect(press.answerCbQuery).toHaveBeenCalledWith('❌ Произошла ошибка');
    expect(press.editMessageText).not.toHaveBeenCalled();
  });

  it('account не сохранил решение при разбане — бан не снят, ошибка с кнопкой повтора, повтор доводит до конца', async () => {
    const table = new Set<number>();
    const down = setup({ allowFails: true, chatAllowed: table });
    const press = pressData('unban_555', /^unban_(\d+)$/);

    await down.update.onUnbanUser(press);

    expect(down.telegram.unbanChatMember).not.toHaveBeenCalled();
    const [text, extra] = press.editMessageText.mock.calls[0];
    expect(text).toContain('Ошибка при разбане');
    expect(extra.reply_markup.inline_keyboard[0][0].callback_data).toBe('unban_555');

    const up = setup({ chatAllowed: table });
    const retry = pressData('unban_555', /^unban_(\d+)$/);
    await up.update.onUnbanUser(retry);

    expect(table.has(STRANGER)).toBe(true);
    expect(up.telegram.unbanChatMember).toHaveBeenCalledTimes(ALL_BAN_TARGETS.length);
    expect(retry.editMessageText.mock.calls[0][0]).toContain('разбанен во всех чатах');
  });

  it('Telegram не снял бан — решение уже сохранено, ошибка с кнопкой повтора', async () => {
    const { update, telegram, chatAllowed } = setup();
    telegram.unbanChatMember.mockRejectedValue(new Error('not enough rights'));
    const press = pressData('unban_555', /^unban_(\d+)$/);

    await update.onUnbanUser(press);

    expect(chatAllowed.has(STRANGER)).toBe(true);
    const [text, extra] = press.editMessageText.mock.calls[0];
    expect(text).toContain('Ошибка при разбане');
    expect(extra.reply_markup.inline_keyboard[0][0].callback_data).toBe('unban_555');
  });
});

describe('Учёт участников через chat_member (отдельно от API)', () => {
  const memberUpdate = (chatId: number, userId: number, status: string, extra: Record<string, any> = {}) =>
    ({
      update: {
        chat_member: {
          chat: { id: chatId },
          new_chat_member: {
            status,
            ...extra,
            user: { id: userId, is_bot: false, username: `u${userId}`, first_name: 'Name', last_name: 'Last' },
          },
        },
      },
    } as any);

  it('вступление в группу и канал ведётся в отдельных таблицах без создания API-аккаунтов', async () => {
    const { update, accountClient, groupMembers, channelMembers } = setup();

    await update.onChatMember(memberUpdate(COMMUNITY, STRANGER, 'member'));
    await update.onChatMember(memberUpdate(CHANNEL, STRANGER, 'member'));

    expect(groupMembers.get(STRANGER)).toMatchObject({ username: 'u555', first_name: 'Name', status: 'member' });
    expect(channelMembers.get(STRANGER)).toMatchObject({ username: 'u555', first_name: 'Name', status: 'member' });
    expect(accountClient.upsertByTelegramId).not.toHaveBeenCalled();
  });

  it('выход или кик удаляет только из соответствующей таблицы', async () => {
    const { update, groupMembers, channelMembers } = setup();

    await update.onChatMember(memberUpdate(COMMUNITY, STRANGER, 'member'));
    await update.onChatMember(memberUpdate(CHANNEL, STRANGER, 'member'));
    await update.onChatMember(memberUpdate(COMMUNITY, STRANGER, 'left'));

    expect(groupMembers.has(STRANGER)).toBe(false);
    expect(channelMembers.has(STRANGER)).toBe(true);

    await update.onChatMember(memberUpdate(CHANNEL, STRANGER, 'kicked'));
    expect(channelMembers.has(STRANGER)).toBe(false);
  });

  it('вступление в обсуждение канала не попадает ни в group_members, ни в channel_members, ни в API', async () => {
    const { update, accountClient, groupMembers, channelMembers } = setup();

    await update.onChatMember(memberUpdate(CHANNEL_CHAT, STRANGER, 'member'));

    expect(groupMembers.size).toBe(0);
    expect(channelMembers.size).toBe(0);
    expect(accountClient.upsertByTelegramId).not.toHaveBeenCalled();
  });
});
