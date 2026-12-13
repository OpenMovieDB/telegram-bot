import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectBot } from 'nestjs-telegraf';
import { Markup, Telegraf } from 'telegraf';
import { ChatMember, ChatMemberUpdated } from 'typegram/manage';
import { BOT_NAME } from '../constants/bot-name.const';
import { BUTTONS, MEMBERSHIP_BUTTONS } from '../constants/buttons.const';
import { DEVELOPER_CHANNEL_ID } from '../constants/chats.const';
import { MEMBERSHIP } from '../constants/scenes.const';
import { CommandEnum } from '../enum/command.enum';
import { Context } from '../interfaces/context.interface';
import { AccountClient, CommunityScope } from '../account/account.client';
import { MembershipCheckWire } from '../account/dto/account-response.dto';
import { SafeTelegramHelper } from '../helpers/safe-telegram.helper';
import { accountTariffName } from '../utils/tariff-display.util';

export type MembershipStep = 'chat' | 'channel';

export interface MembershipScreen {
  text: string;
  keyboard: ReturnType<typeof Markup.inlineKeyboard>;
}

// The free key is held by the community chat and the developer channel. account
// decides (key_state and the membership check); this service only renders the
// answer: the steps in the message the user is looking at, and a notice when
// the key stops or works again. It also syncs all chat_member joins/leaves into
// account's separate group_members and channel_members tables without creating
// API accounts.
@Injectable()
export class MembershipService {
  private readonly logger = new Logger(MembershipService.name);
  private readonly chatId: number;
  private readonly channelId: number;

  constructor(
    @InjectBot(BOT_NAME) private readonly bot: Telegraf<Context>,
    private readonly accountClient: AccountClient,
    private readonly configService: ConfigService,
  ) {
    this.chatId = Number(this.configService.get('CHAT_ID'));
    this.channelId = Number(this.configService.get('CHANNEL_ID')) || DEVELOPER_CHANNEL_ID;
  }

  // The free tariff was picked: the first unmet step, or the key right away when
  // the user is already in the chat and on the channel.
  async startSteps(ctx: Context, accountId: string): Promise<void> {
    const check = await this.accountClient.checkMembership(accountId);
    await this.show(ctx, await this.stepScreen(accountId, check));
  }

  // «проверить» under a step. The check covers both conditions, so a user who
  // left the chat between the steps is sent back to step 1. The alert names what
  // is missing only when the pressed step is not passed; a passed chat step just
  // moves on to the channel. Buttons sent before the step was in their data
  // carry none and alert on anything missing.
  async onStepCheck(ctx: Context, step?: MembershipStep): Promise<void> {
    const account = await this.accountClient.getByTelegramId(ctx.from.id);
    if (!account) {
      await ctx.answerCbQuery();
      await ctx.scene.enter(CommandEnum.START);
      return;
    }
    ctx.session.accountId = account.id;

    const check = await this.accountClient.checkMembership(account.id);
    const passed = check.key_state === 'active' || (step === 'chat' && check.in_chat);
    if (passed) {
      await ctx.answerCbQuery();
    } else {
      await ctx.answerCbQuery(unmetAlert(check), { show_alert: true });
    }
    await this.show(ctx, await this.stepScreen(account.id, check));
  }

  // «проверить» under the stopped notice.
  async onResumeCheck(ctx: Context): Promise<void> {
    const account = await this.accountClient.getByTelegramId(ctx.from.id);
    if (!account) {
      await ctx.answerCbQuery();
      await ctx.scene.enter(CommandEnum.START);
      return;
    }
    ctx.session.accountId = account.id;

    const check = await this.accountClient.checkMembership(account.id);
    if (check.key_state === 'active') {
      await ctx.answerCbQuery();
      await this.show(ctx, { text: MEMBERSHIP.resumed, keyboard: Markup.inlineKeyboard([]) });
      return;
    }
    await ctx.answerCbQuery(unmetAlert(check), { show_alert: true });
    await this.show(ctx, this.stoppedScreen(accountTariffName(account.tariff), check));
  }

  // A member joined or left the chat or the channel. Every non-bot join/update
  // in @omdb_dev or @mdwit0r is synced into account's group_members /
  // channel_members without creating an API account; leaves/kicks delete the row.
  // For existing API accounts, only the two transitions the user must know about
  // produce a message: the key stopped, the key works again.
  async onChatMember(update: ChatMemberUpdated): Promise<void> {
    const user = update.new_chat_member.user;
    if (user.is_bot) return;

    await this.syncCommunityMember(update);

    const account = await this.accountClient.getByTelegramId(user.id);
    if (!account) return;

    const check = await this.accountClient.checkMembership(account.id);
    if (check.key_state_before === 'active' && check.key_state === 'stopped') {
      await this.send(user.id, this.stoppedScreen(accountTariffName(account.tariff), check));
    } else if (check.key_state_before === 'stopped' && check.key_state === 'active') {
      await this.send(user.id, { text: MEMBERSHIP.resumed, keyboard: Markup.inlineKeyboard([]) });
    }
  }

  private resolveScope(chatId?: number): CommunityScope | null {
    if (chatId === this.chatId) return 'group';
    if (chatId === this.channelId) return 'channel';
    return null;
  }

  private async syncCommunityMember(update: ChatMemberUpdated): Promise<void> {
    const scope = this.resolveScope(update.chat?.id);
    if (!scope) return;

    const member = update.new_chat_member;
    const user = member.user;
    try {
      if (isActiveChatMember(member)) {
        await this.accountClient.upsertCommunityMember(scope, user.id, {
          username: user.username ?? '',
          first_name: user.first_name ?? '',
          last_name: user.last_name ?? '',
          status: member.status,
        });
      } else {
        await this.accountClient.removeCommunityMember(scope, user.id);
      }
    } catch (error) {
      this.logger.error(`syncCommunityMember(${scope}, ${user.id}) failed: ${(error as Error).message}`);
    }
  }

  stoppedScreen(tariffName: string, check: MembershipCheckWire): MembershipScreen {
    const join = [];
    if (!check.in_chat) join.push([BUTTONS[CommandEnum.JOIN_CHAT]]);
    if (!check.in_channel) join.push([MEMBERSHIP_BUTTONS.JOIN_CHANNEL]);
    return {
      text: MEMBERSHIP.stopped(tariffName, check.in_chat, check.in_channel),
      keyboard: Markup.inlineKeyboard([...join, [MEMBERSHIP_BUTTONS.RESUME], [BUTTONS[CommandEnum.UPDATE_TARIFF]]]),
    };
  }

  private async stepScreen(accountId: string, check: MembershipCheckWire): Promise<MembershipScreen> {
    if (check.key_state === 'active') {
      const account = await this.accountClient.getById(accountId);
      const condition = check.membership_required
        ? { tariffName: accountTariffName(account.tariff), requestsLimit: account.tariff.requests_limit }
        : undefined;
      return {
        text: MEMBERSHIP.token(account.api_key, condition),
        keyboard: Markup.inlineKeyboard([[BUTTONS[CommandEnum.DOCUMENTATION]], [BUTTONS[CommandEnum.HOME]]]),
      };
    }
    if (!check.in_chat) {
      return {
        text: MEMBERSHIP.chatStep,
        keyboard: Markup.inlineKeyboard([
          [BUTTONS[CommandEnum.JOIN_CHAT]],
          [MEMBERSHIP_BUTTONS.CHECK_CHAT],
          [MEMBERSHIP_BUTTONS.BACK],
        ]),
      };
    }
    if (!check.in_channel) {
      return {
        text: MEMBERSHIP.channelStep,
        keyboard: Markup.inlineKeyboard([
          [MEMBERSHIP_BUTTONS.JOIN_CHANNEL],
          [MEMBERSHIP_BUTTONS.CHECK_CHANNEL],
          [MEMBERSHIP_BUTTONS.BACK],
        ]),
      };
    }
    throw new Error(`account ${accountId}: chat and channel joined, key is ${check.key_state}`);
  }

  // Inside a button press the screen replaces the pressed message; otherwise it
  // is a new message.
  private async show(ctx: Context, screen: MembershipScreen): Promise<void> {
    if (ctx.callbackQuery) {
      await SafeTelegramHelper.safeSend(
        () => ctx.editMessageText(screen.text, { parse_mode: 'HTML', ...screen.keyboard }),
        `Membership screen to ${ctx.from.id}`,
      );
      return;
    }
    await ctx.replyWithHTML(screen.text, screen.keyboard);
  }

  private async send(telegramId: number, screen: MembershipScreen): Promise<void> {
    await SafeTelegramHelper.safeSend(
      () => this.bot.telegram.sendMessage(telegramId, screen.text, { parse_mode: 'HTML', ...screen.keyboard }),
      `Membership notice to ${telegramId}`,
    );
  }
}

function unmetAlert(check: MembershipCheckWire): string {
  return check.in_chat ? MEMBERSHIP.notInChannel : MEMBERSHIP.notInChat;
}

function isActiveChatMember(member: ChatMember): boolean {
  if (member.status === 'creator' || member.status === 'administrator' || member.status === 'member') {
    return true;
  }
  if (member.status === 'restricted') {
    return member.is_member === true;
  }
  return false;
}
