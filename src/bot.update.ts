import { Logger, UseFilters, UseInterceptors } from '@nestjs/common';
import { Action, Command, Ctx, Hears, InjectBot, On, Start, Update } from 'nestjs-telegraf';
import { Markup, Telegraf } from 'telegraf';
import { BotService } from './bot.service';
import { BOT_NAME } from './constants/bot-name.const';
import { ResponseTimeInterceptor } from './interceptors/response-time-interceptor.service';
import { AllExceptionFilter } from './filters/all-exception.filter';
import { Context } from './interfaces/context.interface';
import { SceneContext } from 'telegraf/typings/scenes';
import { CommandEnum } from './enum/command.enum';
import { BUTTONS } from './constants/buttons.const';
import { ConfigService } from '@nestjs/config';
import { PaymentService } from './payment/payment.service';
import { TariffService } from './tariff/tariff.service';
import { DateTime } from 'luxon';
import { SafeTelegramHelper } from './helpers/safe-telegram.helper';
import { ModerationService } from './moderation/moderation.service';
import {
  createUnbanConfirmationKeyboard,
  createUnbanKeyboard,
  MODERATION_BAN_ACTION,
  MODERATION_KEEP_ACTION,
} from './moderation/keyboards/moderation.keyboards';
import { SessionStateService } from './session/session-state.service';
import {
  AccountClient,
  TelegramAlreadyLinkedError,
  TelegramAuthTokenExpiredError,
  TelegramLinkChangedError,
} from './account/account.client';
import { ConfirmTelegramAuthResponseDto } from './account/dto/confirm-telegram-auth-response.dto';
import { AuthTelegramRequestResponse } from './auth/dto/auth-user-response.dto';
import { MembershipService, MembershipStep } from './membership/membership.service';

// Callback data holds at most 64 bytes: the buttons carry the token's start.
const DASHBOARD_AUTH_KEY_LENGTH = 16;

@Update()
@UseInterceptors(ResponseTimeInterceptor)
@UseFilters(AllExceptionFilter)
export class BotUpdate {
  private readonly adminChatId: number;

  private readonly logger = new Logger(BotUpdate.name);
  constructor(
    @InjectBot(BOT_NAME)
    private readonly bot: Telegraf<Context>,
    private readonly botService: BotService,
    private readonly tariffService: TariffService,
    private readonly configService: ConfigService,
    private readonly paymentService: PaymentService,
    private readonly moderationService: ModerationService,
    private readonly sessionStateService: SessionStateService,
    private readonly accountClient: AccountClient,
    private readonly membershipService: MembershipService,
  ) {
    this.adminChatId = Number(configService.get('ADMIN_CHAT_ID'));
  }

  @Start()
  async onStart(@Ctx() ctx: Context & { update: any }) {
    const message = ctx.update.message;
    if (!['private'].includes(message.chat.type)) {
      await SafeTelegramHelper.safeSend(
        () =>
          ctx.reply('Для работы с ботом, нужно писать ему в личные сообщения', {
            reply_markup: {
              remove_keyboard: true,
            },
          }),
        `Group chat instruction to ${ctx.chat.id}`,
      );
      return;
    }

    const args = ctx.state?.command?.args;
    if (args && args.length === 1 && /^[0-9a-f]{64}$/i.test(args[0])) {
      await this.askDashboardAuth(ctx, args[0]);
      return;
    }

    await this.sessionStateService.clearMessageId(ctx.from.id);

    // Without a key the user starts from the tariffs, the free one included.
    const existing = await this.accountClient.getByTelegramId(ctx.from.id);
    if (existing && existing.key_state !== 'none') {
      ctx.session.accountId = existing.id;
      await ctx.scene.enter(CommandEnum.HOME);
    } else {
      await ctx.scene.enter(CommandEnum.START);
    }
  }

  @Command('admin')
  async onAdminCommand(@Ctx() ctx: Context & { update: any }) {
    const message = ctx.update.message;
    if (!['private'].includes(message.chat.type)) {
      return;
    }

    if (this.isAdmin(ctx)) {
      await ctx.scene.enter(CommandEnum.ADMIN_MENU);
    } else {
      await SafeTelegramHelper.safeSend(
        () => ctx.reply('У вас нет прав для доступа к админ панели'),
        `Unauthorized admin access attempt from ${ctx.from.id}`,
      );
    }
  }

  @Command('pay')
  async onPayCommand(@Ctx() ctx: Context & { update: any }) {
    if (this.isAdmin(ctx)) {
      // /pay <token> <tariff> [months] [endDate dd.MM.yyyy]
      const [token, tariffName, monthCount, endAt] = ctx.state.command.args;
      if (!(token && tariffName)) throw new Error('Не указан один из обязательных параметров!');
      const paymentMonths = Number(monthCount) || 1;
      const endDate = endAt ? DateTime.fromFormat(endAt, 'dd.MM.yyyy').toJSDate() : undefined;

      const tariff = await this.tariffService.resolveForAdmin(tariffName);
      if (!tariff) throw new Error(`Тариф "${tariffName}" не найден в каталоге billing`);

      const payment = await this.paymentService.adminCashPaymentByToken(
        token.toUpperCase(),
        tariff.id,
        paymentMonths,
        '',
        endDate,
      );

      await SafeTelegramHelper.safeSend(
        () => this.bot.telegram.sendMessage(this.adminChatId, `Создан заказ с id: ${payment.payment_id}`),
        'Admin notification: payment created',
      );
    }
  }

  @Command('confirm')
  async onConfirmCommand(@Ctx() ctx: Context & { update: any }) {
    if (this.isAdmin(ctx)) {
      const [paymentId] = ctx.state.command.args;
      if (!paymentId) throw new Error('Не указан один из обязательных параметров!');

      // Force the payment to paid in billing (atomic claim + grant). The user
      // notification arrives via the billing.payment.paid event.
      try {
        await this.paymentService.adminConfirmPayment(paymentId);
        await SafeTelegramHelper.safeSend(
          () => this.bot.telegram.sendMessage(this.adminChatId, `✅ Оплата ${paymentId} подтверждена и обработана`),
          'Admin notification: payment confirmed',
        );
      } catch (error) {
        this.logger.error(`Failed to confirm payment ${paymentId}: ${error.message}`);
        await SafeTelegramHelper.safeSend(
          () =>
            this.bot.telegram.sendMessage(
              this.adminChatId,
              `⚠️ Оплата ${paymentId} не может быть подтверждена: ${error.message}`,
            ),
          'Admin notification: payment error',
        );
      }
    }
  }

  @Command('comfirm')
  async onComfirmCommand(@Ctx() ctx: Context & { update: any }) {
    // Redirect to correct command
    return this.onConfirmCommand(ctx);
  }

  @Action(
    /^(?!unban_|ignore_|modban_|modkeep_|clear_cache_|tariff_|months_|page_|user_|select_tariff_|new_tariff_months_|extend_|back_user_|show_token_|change_token_|change_tariff_|extend_subscription_|back_to_user_|membership_|dashboard_auth:|home_menu$|back_to_menu$|cancel_pending_payment$).*$/,
  )
  async onAnswer(@Ctx() ctx: SceneContext & { update: any }) {
    this.logger.log(ctx);
    try {
      const cbQuery = ctx.update.callback_query;
      if (!['private'].includes(cbQuery.message.chat.type)) return;
      const nextStep = 'data' in cbQuery ? cbQuery.data : null;
      await ctx.scene.enter(nextStep);
    } catch (e) {
      this.logger.log(e);
    }
  }

  // The payment flow sends inline buttons whose handlers live inside the
  // PAYMENT scene (home_menu on the paid-notification, back_to_menu /
  // cancel_pending_payment on the pending-payment message). When the user
  // presses them after the scene is gone (scene left, pod restart), the update
  // lands here — route it instead of dropping the press.
  @Action(['home_menu', 'back_to_menu'])
  async onMenuActionOutsideScene(@Ctx() ctx: Context & { update: any }) {
    if (ctx.chat?.type !== 'private') return;
    await ctx.answerCbQuery().catch(() => undefined);
    await this.sessionStateService.clearAllPaymentFlags(ctx.from.id);
    await ctx.scene.enter(CommandEnum.HOME);
  }

  @Action('cancel_pending_payment')
  async onCancelPendingPaymentOutsideScene(@Ctx() ctx: Context & { update: any }) {
    if (ctx.chat?.type !== 'private') return;

    const cancelled = await this.paymentService.cancelUserPendingPayment(ctx.from.id);
    if (cancelled) {
      await this.sessionStateService.rotatePaymentAttemptId(ctx.from.id);
      await ctx.answerCbQuery('✅ Платеж отменен');
      await SafeTelegramHelper.safeSend(
        () => ctx.editMessageText('✅ Активный платеж успешно отменен.\n\nВыбрать тариф заново можно через меню.'),
        `Cancel pending payment confirmation to ${ctx.from.id}`,
      );
    } else {
      await ctx.answerCbQuery('Активный платеж не найден');
      await SafeTelegramHelper.safeSend(
        () => ctx.editMessageText('Активный платеж не найден. Возможно, он уже был отменен или оплачен.'),
        `Cancel pending payment miss to ${ctx.from.id}`,
      );
    }
    await ctx.scene.enter(CommandEnum.HOME);
  }

  // The free key's buttons carry no scene state: a press after a pod restart
  // works the same.
  @Action(/^membership_check(?::(chat|channel))?$/)
  async onMembershipCheck(@Ctx() ctx: Context & { match: RegExpMatchArray }) {
    if (ctx.chat?.type !== 'private') return;
    await this.membershipService.onStepCheck(ctx, ctx.match[1] as MembershipStep | undefined);
  }

  @Action('membership_resume')
  async onMembershipResume(@Ctx() ctx: Context) {
    if (ctx.chat?.type !== 'private') return;
    await this.membershipService.onResumeCheck(ctx);
  }

  @Action('membership_back')
  async onMembershipBack(@Ctx() ctx: Context) {
    if (ctx.chat?.type !== 'private') return;
    await ctx.answerCbQuery();
    await ctx.scene.enter(CommandEnum.START);
  }

  @On('chat_member')
  async onChatMember(@Ctx() ctx: Context & { update: any }) {
    try {
      await this.membershipService.onChatMember(ctx.update.chat_member);
    } catch (e) {
      this.logger.error(`chat_member ${ctx.update.chat_member?.new_chat_member?.user?.id}: ${(e as Error).message}`);
    }
  }

  @Hears('➕ Создать пользователя')
  async onCreateUserHears(@Ctx() ctx: Context & { update: any }) {
    const message = ctx.update.message;
    if (!['private'].includes(message.chat.type)) return;

    this.logger.log('CREATE_USER button pressed');
    await ctx.scene.enter(CommandEnum.CREATE_USER);
  }

  @Hears('🧾 Создать счет')
  async onCreateInvoiceHears(@Ctx() ctx: Context & { update: any }) {
    const message = ctx.update.message;
    if (!['private'].includes(message.chat.type)) return;

    this.logger.log('CREATE_INVOICE button pressed');
    await ctx.scene.enter(CommandEnum.CREATE_INVOICE);
  }

  @Hears('📋 Список пользователей')
  async onListUsersHears(@Ctx() ctx: Context & { update: any }) {
    const message = ctx.update.message;
    if (!['private'].includes(message.chat.type)) return;

    this.logger.log('LIST_USERS button pressed');
    await ctx.scene.enter(CommandEnum.LIST_USERS);
  }

  @Hears('⏰ Истекающие подписки')
  async onExpiringSubscriptionsHears(@Ctx() ctx: Context & { update: any }) {
    const message = ctx.update.message;
    if (!['private'].includes(message.chat.type)) return;

    this.logger.log('EXPIRING_SUBSCRIPTIONS button pressed');
    await ctx.scene.enter(CommandEnum.EXPIRING_SUBSCRIPTIONS);
  }

  @Hears(BUTTONS[CommandEnum.HOME].text)
  async onMenuHears(@Ctx() ctx: Context & { update: any }) {
    const message = ctx.update.message;

    if (!['private'].includes(message.chat.type)) return;

    try {
      this.logger.log('hears', ctx.message);
      // Clear messageId when navigating via text commands
      await this.sessionStateService.clearMessageId(ctx.from.id);
      const existing = await this.accountClient.getByTelegramId(ctx.from.id);
      if (existing) {
        ctx.session.accountId = existing.id;
        await ctx.scene.enter(CommandEnum.HOME);
      } else {
        await ctx.scene.enter(CommandEnum.START);
      }
    } catch (e) {
      this.logger.log(e);
    }
  }

  @Hears([
    BUTTONS[CommandEnum.GET_ACCESS].text,
    BUTTONS[CommandEnum.QUESTION].text,
    BUTTONS[CommandEnum.I_HAVE_TOKEN].text,
    BUTTONS[CommandEnum.GET_REQUEST_STATS].text,
    BUTTONS[CommandEnum.UPDATE_TARIFF].text,
    BUTTONS[CommandEnum.GET_MY_TOKEN].text,
    BUTTONS[CommandEnum.CHANGE_TOKEN].text,
    BUTTONS[CommandEnum.UPDATE_MOVIE].text,
    BUTTONS[CommandEnum.SET_IMDB_RELATION].text,
    BUTTONS[CommandEnum.CREATE_USER].text,
    BUTTONS[CommandEnum.LIST_USERS].text,
    BUTTONS[CommandEnum.EXPIRING_SUBSCRIPTIONS].text,
  ])
  async onButtonHears(@Ctx() ctx: Context & { update: any }) {
    const message = ctx.update.message;

    // Обрабатываем только в private чатах
    if (!['private'].includes(message.chat.type)) return;

    try {
      const buttonEntry = Object.entries(BUTTONS).find(([_, button]) => button.text === message.text);

      if (!buttonEntry) return;

      const [command] = buttonEntry;

      this.logger.log('stats', ctx.message);
      // Clear messageId when navigating via text commands
      await this.sessionStateService.clearMessageId(ctx.from.id);
      ctx.scene.enter(command);
    } catch (e) {
      this.logger.log(e);
    }
  }

  @On('new_chat_members')
  async onNewChatMembers(@Ctx() ctx: Context & { update: any }) {
    // Регистрирует и отмечает in_chat только вступление в сообщество: вступивший в
    // обсуждение канала нашим клиентом не становится и проходит модерацию.
    if (!this.moderationService.isCommunityChat(ctx.chat?.id)) return;
    await this.botService.createInvitedUser(ctx);
  }

  @On('left_chat_member')
  async onLeftChatMember(@Ctx() ctx: Context & { update: any }) {
    if (!this.moderationService.isCommunityChat(ctx.chat?.id)) return;
    this.logger.log('left_chat_member', ctx);
    this.botService.leftTheChat(ctx);
  }

  @On('text')
  async onGroupText(@Ctx() ctx: Context & { update: any }) {
    const message = ctx.update.message;

    // Проверяем только сообщения в модерируемых чатах
    if (!this.moderationService.isModeratedChat(message.chat.id)) {
      return;
    }

    // Пропускаем private чаты (они обрабатываются отдельно)
    if (message.chat.type === 'private') {
      return;
    }

    // Запускаем проверку пользователя через сервис модерации
    await this.moderationService.checkAndModerateUser(ctx);
  }

  @On('message')
  async onGroupMessage(@Ctx() ctx: Context & { update: any }) {
    const message = ctx.update.message;

    // Проверяем только сообщения в модерируемых чатах
    if (!this.moderationService.isModeratedChat(message.chat.id)) {
      return;
    }

    // Пропускаем private чаты и уже обработанные текстовые сообщения
    if (message.chat.type === 'private' || message.text) {
      return;
    }

    // Проверяем остальные типы сообщений (стикеры, фото, документы и т.д.)
    await this.moderationService.checkAndModerateUser(ctx);
  }

  // Решение владельца по сообщению, отправленному на проверку: заблокировать автора
  // и удалить именно это сообщение.
  @Action(MODERATION_BAN_ACTION)
  async onModerationBan(@Ctx() ctx: Context & { match: RegExpMatchArray }) {
    if (!this.isAdmin(ctx)) {
      await SafeTelegramHelper.safeSend(
        () => ctx.answerCbQuery('У вас нет прав для выполнения этой операции'),
        'Unauthorized moderation ban attempt',
      );
      return;
    }

    try {
      const userId = parseInt(ctx.match[1]);
      const chatId = ctx.match[2] ? parseInt(ctx.match[2]) : undefined;
      const messageId = parseInt(ctx.match[3]);
      const callbackQuery = ctx.update.callback_query;
      const originalMessage =
        'message' in callbackQuery && 'text' in callbackQuery.message ? callbackQuery.message.text : '';
      const usernameMatch = originalMessage.match(/Username: @([^\n]+)/);
      const username = usernameMatch ? usernameMatch[1] : 'Unknown';

      const banned = await this.moderationService.banUser(userId, chatId, messageId);

      if (banned) {
        await SafeTelegramHelper.safeSend(
          () =>
            ctx.editMessageText(
              `🚫 Пользователь ${userId} (@${username}) заблокирован, сообщение удалено.`,
              createUnbanKeyboard(userId, username),
            ),
          `Edit message after moderation ban ${userId}`,
        );

        await SafeTelegramHelper.safeSend(
          () => ctx.answerCbQuery('🚫 Пользователь заблокирован'),
          'Moderation ban callback',
        );

        this.logger.log(`Admin banned user ${userId} (@${username}), message ${messageId} deleted`);
      } else {
        await SafeTelegramHelper.safeSend(
          () =>
            ctx.editMessageText(
              `❌ Не удалось заблокировать пользователя ${userId} (@${username})\n\n` +
                `Проверьте логи приложения для дополнительной информации.`,
              createUnbanKeyboard(userId, username),
            ),
          `Edit message after moderation ban error ${userId}`,
        );

        await SafeTelegramHelper.safeSend(
          () => ctx.answerCbQuery('❌ Ошибка при блокировке'),
          'Moderation ban error callback',
        );
      }
    } catch (error) {
      this.logger.error('Error in onModerationBan:', error);
      await SafeTelegramHelper.safeSend(
        () => ctx.answerCbQuery('❌ Произошла ошибка'),
        'Moderation ban exception callback',
      );
    }
  }

  // Решение владельца «не блокировать»: сообщение остаётся в чате, автор больше не
  // попадает на проверку.
  @Action(MODERATION_KEEP_ACTION)
  async onModerationKeep(@Ctx() ctx: Context & { match: RegExpMatchArray }) {
    if (!this.isAdmin(ctx)) {
      await SafeTelegramHelper.safeSend(
        () => ctx.answerCbQuery('У вас нет прав для выполнения этой операции'),
        'Unauthorized moderation keep attempt',
      );
      return;
    }

    try {
      const userId = parseInt(ctx.match[1]);
      const chatId = ctx.match[2] ? parseInt(ctx.match[2]) : undefined;
      const callbackQuery = ctx.update.callback_query;
      const originalMessage =
        'message' in callbackQuery && 'text' in callbackQuery.message ? callbackQuery.message.text : '';
      const username = originalMessage.match(/Username: @([^\n]+)/)?.[1];
      await this.moderationService.approveUser(userId, username, chatId);

      await SafeTelegramHelper.safeSend(
        () =>
          ctx.editMessageText(
            `✅ Пользователь ${userId} не заблокирован, сообщение оставлено в чате.`,
            createUnbanConfirmationKeyboard(userId),
          ),
        `Edit message after moderation keep ${userId}`,
      );

      await SafeTelegramHelper.safeSend(
        () => ctx.answerCbQuery('✅ Оставлено без блокировки'),
        'Moderation keep callback',
      );

      this.logger.log(`Admin kept message from user ${userId}`);
    } catch (error) {
      this.logger.error('Error in onModerationKeep:', error);
      await SafeTelegramHelper.safeSend(
        () => ctx.answerCbQuery('❌ Произошла ошибка'),
        'Moderation keep exception callback',
      );
    }
  }

  @Action(/^unban_(\d+)$/)
  async onUnbanUser(@Ctx() ctx: Context & { match: RegExpMatchArray }) {
    if (!this.isAdmin(ctx)) {
      await SafeTelegramHelper.safeSend(
        () => ctx.answerCbQuery('У вас нет прав для выполнения этой операции'),
        'Unauthorized unban attempt',
      );
      return;
    }

    try {
      const userId = parseInt(ctx.match[1]);
      const callbackQuery = ctx.update.callback_query;
      const originalMessage =
        'message' in callbackQuery && 'text' in callbackQuery.message ? callbackQuery.message.text : '';

      // Извлекаем username из оригинального сообщения
      const usernameMatch = originalMessage.match(/Username: @([^\n]+)/);
      const username = usernameMatch ? usernameMatch[1] : 'Unknown';

      const user = await this.moderationService.unbanUser(userId, username);

      if (user) {
        await SafeTelegramHelper.safeSend(
          () =>
            ctx.editMessageText(
              `✅ Пользователь ${userId} (@${username}) разбанен и зарегистрирован в account-service\n\n` +
                `🆔 Telegram ID: ${user.telegram_id ?? userId}\n` +
                `🏷 Токен: ${user.api_key}\n` +
                `📅 Создан: ${new Date().toLocaleString('ru-RU')}\n\n` +
                `Пользователь теперь может писать в чате (токен он получит сам по /start).`,
              createUnbanConfirmationKeyboard(userId),
            ),
          `Edit message after unban user ${userId}`,
        );

        await SafeTelegramHelper.safeSend(
          () => ctx.answerCbQuery('✅ Пользователь успешно разбанен!'),
          'Unban success callback',
        );

        this.logger.log(`Admin unbanned user ${userId} (@${username})`);
      } else {
        await SafeTelegramHelper.safeSend(
          () =>
            ctx.editMessageText(
              `❌ Ошибка при разбане пользователя ${userId} (@${username})\n\n` +
                `Проверьте логи приложения для дополнительной информации.`,
            ),
          `Edit message after unban error ${userId}`,
        );

        await SafeTelegramHelper.safeSend(
          () => ctx.answerCbQuery('❌ Ошибка при разбане пользователя'),
          'Unban error callback',
        );
      }
    } catch (error) {
      this.logger.error('Error in onUnbanUser:', error);
      await SafeTelegramHelper.safeSend(() => ctx.answerCbQuery('❌ Произошла ошибка'), 'Unban exception callback');
    }
  }

  @Action(/^ignore_(\d+)$/)
  async onIgnoreUser(@Ctx() ctx: Context & { match: RegExpMatchArray }) {
    if (!this.isAdmin(ctx)) {
      await SafeTelegramHelper.safeSend(
        () => ctx.answerCbQuery('У вас нет прав для выполнения этой операции'),
        'Unauthorized ignore attempt',
      );
      return;
    }

    try {
      const userId = parseInt(ctx.match[1]);

      await SafeTelegramHelper.safeSend(
        () => ctx.editMessageText(`❌ Пользователь ${userId} оставлен в бане\n\n` + `Сообщение обработано админом.`),
        `Edit message after ignore user ${userId}`,
      );

      await SafeTelegramHelper.safeSend(
        () => ctx.answerCbQuery('Пользователь оставлен в бане'),
        'Ignore user callback',
      );

      this.logger.log(`Admin ignored unban request for user ${userId}`);
    } catch (error) {
      this.logger.error('Error in onIgnoreUser:', error);
      await SafeTelegramHelper.safeSend(() => ctx.answerCbQuery('❌ Произошла ошибка'), 'Ignore exception callback');
    }
  }

  @Action(/^clear_cache_(\d+)$/)
  async onClearUserCache(@Ctx() ctx: Context & { match: RegExpMatchArray }) {
    if (!this.isAdmin(ctx)) {
      await SafeTelegramHelper.safeSend(
        () => ctx.answerCbQuery('У вас нет прав для выполнения этой операции'),
        'Unauthorized cache clear attempt',
      );
      return;
    }

    try {
      const userId = parseInt(ctx.match[1]);
      await this.moderationService.clearUserCache(userId);

      await SafeTelegramHelper.safeSend(() => ctx.answerCbQuery('✅ Кэш пользователя очищен'), 'Cache clear callback');

      this.logger.log(`Admin cleared cache for user ${userId}`);
    } catch (error) {
      this.logger.error('Error in onClearUserCache:', error);
      await SafeTelegramHelper.safeSend(
        () => ctx.answerCbQuery('❌ Ошибка при очистке кэша'),
        'Cache clear error callback',
      );
    }
  }

  // A dashboard link runs only on the person's press (владелец 2026-09-27:
  // «подтверждение в боте нужно»); the question names the account that gets this
  // Telegram. A sign-in asks too — решение автора: a sign-in link sent by someone
  // else would otherwise hand them this Telegram's account.
  private async askDashboardAuth(ctx: Context, token: string): Promise<void> {
    let request: AuthTelegramRequestResponse;
    try {
      request = await this.accountClient.getTelegramAuthRequest(token, ctx.from.id);
    } catch (err) {
      await this.replyDashboardAuthFailure(ctx, err);
      return;
    }
    ctx.session.dashboardAuthToken = token;

    const key = token.slice(0, DASHBOARD_AUTH_KEY_LENGTH);
    const account = request.email ?? request.username;
    const named = account ? ` ${account}` : '';
    let question = 'Войти в кабинет ПоискКино через этот Telegram?\n\nПодтверждайте, только если вход начали вы.';
    let confirm = '✅ Войти';
    let answer = 'ok';
    if (request.flow === 'link' && request.merge) {
      // Владелец 2026-09-27: «это единый аккаунт после мерджа а не рахные».
      question =
        `Объединить аккаунт этого Telegram с аккаунтом ПоискКино${named}?\n\n` +
        'Входить можно будет и через Telegram, и по почте. Если токен есть у обоих аккаунтов, ' +
        'останется токен этого Telegram. Если токеном из кабинета пользовались в более поздний день — останется он. ' +
        'Второй токен перестанет работать.';
      confirm = '✅ Объединить';
      answer = 'mg';
    } else if (request.flow === 'link') {
      question = `Привязать этот Telegram к аккаунту ПоискКино${named}?`;
      confirm = '✅ Привязать';
    }
    await SafeTelegramHelper.safeSend(
      () =>
        ctx.reply(
          question,
          Markup.inlineKeyboard([
            [
              Markup.button.callback(confirm, `dashboard_auth:${answer}:${key}`),
              Markup.button.callback('Отмена', `dashboard_auth:no:${key}`),
            ],
          ]),
        ),
      `Dashboard auth question to ${ctx.chat.id}`,
    );
  }

  // The buttons carry the start of the token: an answer to an older question
  // never confirms a newer link. mg: the person agreed to join the two accounts.
  @Action(/^dashboard_auth:(ok|mg|no):([0-9a-f]+)$/)
  async onDashboardAuthAnswer(@Ctx() ctx: Context & { match: RegExpMatchArray }) {
    if (ctx.chat?.type !== 'private') return;
    await ctx.answerCbQuery().catch(() => undefined);
    await SafeTelegramHelper.safeSend(
      () => ctx.editMessageReplyMarkup(undefined),
      `Dashboard auth buttons removed for ${ctx.chat.id}`,
    );

    const [, answer, key] = ctx.match;
    const token = ctx.session.dashboardAuthToken;
    if (!token?.startsWith(key)) {
      await this.replyDashboardAuthFailure(ctx, new TelegramAuthTokenExpiredError(key));
      return;
    }
    delete ctx.session.dashboardAuthToken;

    if (answer !== 'no') {
      await this.confirmDashboardAuth(ctx, token, answer === 'mg');
      return;
    }
    await this.accountClient.declineTelegramAuth(token);
    await SafeTelegramHelper.safeSend(() => ctx.reply('Отменено.'), `Dashboard auth declined by ${ctx.chat.id}`);
  }

  private async replyDashboardAuthFailure(ctx: Context, err: unknown): Promise<void> {
    let text = '⚠️ Не удалось подтвердить. Попробуйте через минуту или начните заново в кабинете.';
    if (err instanceof TelegramAuthTokenExpiredError) {
      text = '⚠️ Ссылка из кабинета истекла или уже использована.\n\nОткройте кабинет в браузере и попробуйте снова.';
    } else if (err instanceof TelegramAlreadyLinkedError) {
      text = '⚠️ Этот Telegram не подходит: он уже привязан к другому аккаунту ПоискКино.';
    } else {
      this.logger.error(`Dashboard auth failed for telegram user ${ctx.from.id}: ${(err as Error).message}`);
    }
    await SafeTelegramHelper.safeSend(() => ctx.reply(text), `Dashboard auth failure to ${ctx.chat.id}`);
  }

  // Confirms a dashboard login or Telegram-link in auth with the Telegram
  // identity the bot just observed. A link that would now join two accounts,
  // while the person agreed to a plain link, is asked again.
  private async confirmDashboardAuth(ctx: Context, token: string, merge: boolean): Promise<void> {
    const telegramUser = ctx.from;
    let result: ConfirmTelegramAuthResponseDto;
    try {
      result = await this.accountClient.confirmTelegramAuth(token, telegramUser.id, telegramUser.username ?? '', merge);
    } catch (err) {
      if (err instanceof TelegramLinkChangedError) {
        await this.askDashboardAuth(ctx, token);
        return;
      }
      await this.replyDashboardAuthFailure(ctx, err);
      return;
    }

    // A link gives this Telegram an account: the next action resolves it by
    // Telegram instead of an account remembered before.
    if (result.flow === 'link') delete ctx.session.accountId;

    let message = '✅ Вход в кабинет подтверждён.\n\nМожете вернуться в браузер.';
    if (result.merged) {
      message = '✅ Аккаунты объединены.\n\nМожете вернуться в браузер.';
    } else if (result.flow === 'link') {
      message = '✅ Telegram успешно привязан к вашему аккаунту!\n\nМожете вернуться в браузер.';
    }

    await SafeTelegramHelper.safeSend(
      () =>
        ctx.reply(message, {
          parse_mode: 'HTML',
          ...Markup.inlineKeyboard([[BUTTONS[CommandEnum.HOME]]]),
        }),
      `Dashboard auth confirmation to ${ctx.chat.id}`,
    );

    this.logger.log(
      `Dashboard auth confirmed for telegram user ${telegramUser.id} (flow: ${result.flow}, merged: ${result.merged})`,
    );
  }

  private isAdmin(ctx: Context): boolean {
    return ctx.chat.id === this.adminChatId;
  }
}
