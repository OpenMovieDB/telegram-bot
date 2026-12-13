import { MembershipService } from './membership.service';
import { MembershipCheckWire } from '../account/dto/account-response.dto';
import { CHANNEL_DISCUSSION_CHAT_ID, DEVELOPER_CHANNEL_ID } from '../constants/chats.const';

const COMMUNITY = -1001665946947;

const account = {
  id: 'acc-1',
  api_key: 'KEY-1',
  key_state: 'active',
  telegram_id: 42,
  tariff: { id: 't1', name: 'FREE', display_name: 'Демо', requests_limit: 200 },
};

const check = (over: Partial<MembershipCheckWire>): MembershipCheckWire => ({
  membership_required: true,
  telegram_linked: true,
  in_chat: true,
  in_channel: true,
  key_state: 'active',
  key_state_before: 'active',
  ...over,
});

function makeCtx(overrides: Record<string, any> = {}) {
  return {
    from: { id: 42 },
    session: {} as Record<string, any>,
    callbackQuery: { data: 'membership_check' },
    answerCbQuery: jest.fn().mockResolvedValue(undefined),
    editMessageText: jest.fn().mockResolvedValue(undefined),
    replyWithHTML: jest.fn().mockResolvedValue(undefined),
    scene: { enter: jest.fn().mockResolvedValue(undefined) },
    ...overrides,
  };
}

function buttons(markup: any): string[] {
  return markup.reply_markup.inline_keyboard.flat().map((button: any) => button.callback_data ?? button.url);
}

describe('MembershipService', () => {
  let accountClient: Record<string, jest.Mock>;
  let sendMessage: jest.Mock;
  let service: MembershipService;

  beforeEach(() => {
    accountClient = {
      getByTelegramId: jest.fn().mockResolvedValue(account),
      getById: jest.fn().mockResolvedValue(account),
      checkMembership: jest.fn(),
      upsertCommunityMember: jest.fn().mockResolvedValue(undefined),
      removeCommunityMember: jest.fn().mockResolvedValue(undefined),
    };
    sendMessage = jest.fn().mockResolvedValue(undefined);
    const configService = { get: jest.fn((key: string) => ({ CHAT_ID: String(COMMUNITY) }[key])) };
    service = new MembershipService({ telegram: { sendMessage } } as any, accountClient as any, configService as any);
  });

  describe('steps', () => {
    it('starts with the chat when the user is in neither', async () => {
      accountClient.checkMembership.mockResolvedValue(
        check({ in_chat: false, in_channel: false, key_state: 'none', key_state_before: 'none' }),
      );
      const ctx = makeCtx();
      await service.startSteps(ctx as any, 'acc-1');

      const [text, extra] = ctx.editMessageText.mock.calls[0];
      expect(text).toContain('Шаг 1 из 2');
      expect(buttons(extra)).toEqual(['https://t.me/+hdOSHbV8SJo2NmJi', 'membership_check:chat', 'membership_back']);
    });

    it('skips the chat step for a user already in the chat', async () => {
      accountClient.checkMembership.mockResolvedValue(
        check({ in_channel: false, key_state: 'none', key_state_before: 'none' }),
      );
      const ctx = makeCtx();
      await service.startSteps(ctx as any, 'acc-1');

      const [text, extra] = ctx.editMessageText.mock.calls[0];
      expect(text).toContain('Шаг 2 из 2');
      expect(buttons(extra)).toEqual(['https://t.me/mdwit0r', 'membership_check:channel', 'membership_back']);
    });

    it('shows the key with its condition once both are met', async () => {
      accountClient.checkMembership.mockResolvedValue(check({ key_state_before: 'none' }));
      const ctx = makeCtx();
      await service.onStepCheck(ctx as any);

      expect(ctx.answerCbQuery).toHaveBeenCalledWith();
      const [text, extra] = ctx.editMessageText.mock.calls[0];
      expect(text).toContain('<code>KEY-1</code>');
      expect(text).toContain('Демо: 200 запросов в сутки');
      expect(buttons(extra)).toEqual(['https://poiskkino.dev/documentation', 'HOME']);
    });

    it('moves from a passed chat step to the channel without an alert', async () => {
      accountClient.checkMembership.mockResolvedValue(
        check({ in_channel: false, key_state: 'none', key_state_before: 'none' }),
      );
      const ctx = makeCtx();
      await service.onStepCheck(ctx as any, 'chat');

      expect(ctx.answerCbQuery).toHaveBeenCalledWith();
      expect(ctx.editMessageText.mock.calls[0][0]).toContain('Шаг 2 из 2');
    });

    it('alerts when the chat step is not passed', async () => {
      accountClient.checkMembership.mockResolvedValue(
        check({ in_chat: false, in_channel: false, key_state: 'none', key_state_before: 'none' }),
      );
      const ctx = makeCtx();
      await service.onStepCheck(ctx as any, 'chat');

      expect(ctx.answerCbQuery).toHaveBeenCalledWith(expect.stringContaining('@omdb_dev'), { show_alert: true });
    });

    it('alerts when the channel step is not passed', async () => {
      accountClient.checkMembership.mockResolvedValue(
        check({ in_channel: false, key_state: 'none', key_state_before: 'none' }),
      );
      const ctx = makeCtx();
      await service.onStepCheck(ctx as any, 'channel');

      expect(ctx.answerCbQuery).toHaveBeenCalledWith(expect.stringContaining('@mdwit0r'), { show_alert: true });
    });

    it('alerts and returns to the chat when the user left it before the channel step', async () => {
      accountClient.checkMembership.mockResolvedValue(
        check({ in_chat: false, in_channel: false, key_state: 'none', key_state_before: 'none' }),
      );
      const ctx = makeCtx();
      await service.onStepCheck(ctx as any, 'channel');

      expect(ctx.answerCbQuery).toHaveBeenCalledWith(expect.stringContaining('@omdb_dev'), { show_alert: true });
      expect(ctx.editMessageText.mock.calls[0][0]).toContain('Шаг 1 из 2');
    });

    it('alerts on anything missing under a button sent without the step', async () => {
      accountClient.checkMembership.mockResolvedValue(
        check({ in_channel: false, key_state: 'none', key_state_before: 'none' }),
      );
      const ctx = makeCtx();
      await service.onStepCheck(ctx as any);

      expect(ctx.answerCbQuery).toHaveBeenCalledWith(expect.stringContaining('@mdwit0r'), { show_alert: true });
    });

    it('sends a user without an account back to the tariffs', async () => {
      accountClient.getByTelegramId.mockResolvedValue(null);
      const ctx = makeCtx();
      await service.onStepCheck(ctx as any);

      expect(accountClient.checkMembership).not.toHaveBeenCalled();
      expect(ctx.scene.enter).toHaveBeenCalledWith('START');
    });
  });

  describe('chat_member', () => {
    const update = (
      userId: number,
      opts: {
        chatId?: number;
        status?: string;
        isMember?: boolean;
        isBot?: boolean;
        username?: string;
        firstName?: string;
        lastName?: string;
      } = {},
    ) =>
      ({
        chat: { id: opts.chatId ?? DEVELOPER_CHANNEL_ID },
        new_chat_member: {
          status: opts.status ?? 'left',
          ...(opts.isMember !== undefined ? { is_member: opts.isMember } : {}),
          user: {
            id: userId,
            is_bot: opts.isBot ?? false,
            username: opts.username,
            first_name: opts.firstName ?? 'User',
            last_name: opts.lastName,
          },
        },
      } as any);

    it('tells the owner the key stopped, naming what they left', async () => {
      accountClient.checkMembership.mockResolvedValue(check({ in_channel: false, key_state: 'stopped' }));
      await service.onChatMember(update(42));

      const [chatId, text, extra] = sendMessage.mock.calls[0];
      expect(chatId).toBe(42);
      expect(text).toContain('ты вышел из канала @mdwit0r');
      expect(buttons(extra)).toEqual(['https://t.me/mdwit0r', 'membership_resume', 'UPDATE_TARIFF']);
    });

    it('tells the owner the key works again', async () => {
      accountClient.checkMembership.mockResolvedValue(check({ key_state_before: 'stopped' }));
      await service.onChatMember(update(42, { status: 'member' }));

      expect(sendMessage).toHaveBeenCalledWith(42, '✅ Токен снова работает.', expect.anything());
    });

    it('stays silent when the key did not change', async () => {
      accountClient.checkMembership.mockResolvedValue(
        check({ in_channel: false, key_state: 'none', key_state_before: 'none' }),
      );
      await service.onChatMember(update(42));

      expect(sendMessage).not.toHaveBeenCalled();
    });

    it('records group and channel joins even for users without an API account', async () => {
      accountClient.getByTelegramId.mockResolvedValue(null);

      await service.onChatMember(
        update(8, { chatId: COMMUNITY, status: 'member', username: 'novice', firstName: 'Ivan', lastName: 'Petrov' }),
      );
      await service.onChatMember(
        update(9, { chatId: DEVELOPER_CHANNEL_ID, status: 'member', username: 'sub', firstName: 'Anna' }),
      );

      expect(accountClient.upsertCommunityMember).toHaveBeenNthCalledWith(1, 'group', 8, {
        username: 'novice',
        first_name: 'Ivan',
        last_name: 'Petrov',
        status: 'member',
      });
      expect(accountClient.upsertCommunityMember).toHaveBeenNthCalledWith(2, 'channel', 9, {
        username: 'sub',
        first_name: 'Anna',
        last_name: '',
        status: 'member',
      });
      expect(accountClient.checkMembership).not.toHaveBeenCalled();
      expect(sendMessage).not.toHaveBeenCalled();
    });

    it('treats restricted with is_member=true as active and is_member=false/left/kicked as removal', async () => {
      accountClient.getByTelegramId.mockResolvedValue(null);

      await service.onChatMember(update(10, { chatId: COMMUNITY, status: 'restricted', isMember: true }));
      await service.onChatMember(update(11, { chatId: COMMUNITY, status: 'restricted', isMember: false }));
      await service.onChatMember(update(12, { chatId: DEVELOPER_CHANNEL_ID, status: 'kicked' }));

      expect(accountClient.upsertCommunityMember).toHaveBeenCalledWith(
        'group',
        10,
        expect.objectContaining({ status: 'restricted' }),
      );
      expect(accountClient.removeCommunityMember).toHaveBeenCalledWith('group', 11);
      expect(accountClient.removeCommunityMember).toHaveBeenCalledWith('channel', 12);
    });

    it('ignores bots and chats outside @omdb_dev and @mdwit0r for community rosters', async () => {
      accountClient.getByTelegramId.mockResolvedValue(null);

      await service.onChatMember(update(7, { chatId: COMMUNITY, status: 'member', isBot: true }));
      await service.onChatMember(update(13, { chatId: CHANNEL_DISCUSSION_CHAT_ID, status: 'member' }));

      expect(accountClient.upsertCommunityMember).not.toHaveBeenCalled();
      expect(accountClient.removeCommunityMember).not.toHaveBeenCalled();
      expect(accountClient.checkMembership).not.toHaveBeenCalled();
    });

    it('still notifies API account owner if community roster sync fails', async () => {
      accountClient.upsertCommunityMember.mockRejectedValue(new Error('account down'));
      accountClient.checkMembership.mockResolvedValue(check({ key_state_before: 'stopped' }));

      await service.onChatMember(update(42, { chatId: COMMUNITY, status: 'member' }));

      expect(sendMessage).toHaveBeenCalledWith(42, '✅ Токен снова работает.', expect.anything());
    });
  });
});
