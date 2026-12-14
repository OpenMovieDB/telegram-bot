import { Test, TestingModule } from '@nestjs/testing';
import { PaymentScene } from './payment.scene';
import { PaymentService } from '../payment/payment.service';
import { TariffService } from '../tariff/tariff.service';
import { SessionStateService } from '../session/session-state.service';
import { BUTTONS } from '../constants/buttons.const';
import { CommandEnum } from '../enum/command.enum';
import { PaymentSystemEnum } from '../payment/enum/payment-system.enum';

function makeCtx(text: string, overrides: Record<string, any> = {}) {
  return {
    from: { id: 42, username: 'tguser' },
    chat: { id: 42, type: 'private' },
    message: { text },
    session: {} as Record<string, any>,
    scene: {
      leave: jest.fn().mockResolvedValue(undefined),
      enter: jest.fn().mockResolvedValue(undefined),
    },
    reply: jest.fn().mockResolvedValue(undefined),
    ...overrides,
  };
}

describe('PaymentScene.onText', () => {
  let scene: PaymentScene;
  let sessionState: jest.Mocked<SessionStateService>;
  let payments: { getUserPendingPayment: jest.Mock; createPayment: jest.Mock; canPayWithCrypto: jest.Mock };

  beforeEach(async () => {
    payments = {
      getUserPendingPayment: jest.fn().mockResolvedValue(null),
      createPayment: jest.fn().mockResolvedValue({ payment_id: 'p', payment_url: '' }),
      canPayWithCrypto: jest.fn().mockResolvedValue(false),
    };
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        PaymentScene,
        { provide: PaymentService, useValue: payments },
        { provide: TariffService, useValue: {} },
        {
          provide: SessionStateService,
          useValue: {
            getPaymentFlags: jest.fn().mockResolvedValue(null),
            removePaymentFlags: jest.fn().mockResolvedValue(undefined),
            clearAllPaymentFlags: jest.fn().mockResolvedValue(undefined),
            setPaymentInProgress: jest.fn().mockResolvedValue(undefined),
            setWaitingForEmail: jest.fn().mockResolvedValue(undefined),
            setMessageId: jest.fn().mockResolvedValue(undefined),
          },
        },
      ],
    }).compile();

    scene = module.get(PaymentScene);
    sessionState = module.get(SessionStateService);
  });

  // A press swallowed inside the scene strands the user until a pod restart —
  // commands and every real keyboard button must fall through to the global
  // handlers via next().
  it.each(['/start', BUTTONS[CommandEnum.HOME].text, BUTTONS[CommandEnum.GET_REQUEST_STATS].text])(
    'leaves the scene and falls through for %s',
    async (text) => {
      const ctx = makeCtx(text);
      const next = jest.fn().mockResolvedValue(undefined);

      await scene.onText(ctx as any, next);

      expect(ctx.scene.leave).toHaveBeenCalled();
      expect(next).toHaveBeenCalled();
    },
  );

  it('nags for a valid email while waiting for one, without leaving the scene', async () => {
    sessionState.getPaymentFlags.mockResolvedValue({ waitingForEmail: true } as any);
    const ctx = makeCtx('не буду вводить почту');
    const next = jest.fn();

    await scene.onText(ctx as any, next);

    expect(ctx.reply).toHaveBeenCalledWith('Пожалуйста, введите корректный email адрес для получения чека.');
    expect(ctx.scene.leave).not.toHaveBeenCalled();
    expect(next).not.toHaveBeenCalled();
  });

  it('stays silent on free text when not waiting for email', async () => {
    const ctx = makeCtx('просто текст');
    const next = jest.fn();

    await scene.onText(ctx as any, next);

    expect(ctx.reply).not.toHaveBeenCalled();
    expect(ctx.scene.leave).not.toHaveBeenCalled();
    expect(next).not.toHaveBeenCalled();
  });

  it('redirects home after a successful payment', async () => {
    sessionState.getPaymentFlags.mockResolvedValue({ shouldExitPaymentScene: true } as any);
    const ctx = makeCtx('любой текст');
    const next = jest.fn();

    await scene.onText(ctx as any, next);

    expect(sessionState.removePaymentFlags).toHaveBeenCalledWith(42);
    expect(ctx.scene.enter).toHaveBeenCalledWith(CommandEnum.HOME);
    expect(next).not.toHaveBeenCalled();
  });

  it('offers «назад» to the tariffs the user picked from', async () => {
    const replyWithHTML = jest.fn().mockResolvedValue({ message_id: 1 });
    const ctx = makeCtx('', { scene: { state: { tariffsScene: 'START' }, session: {} }, replyWithHTML });

    await scene.onSceneEnter(ctx as any);

    const [, extra] = replyWithHTML.mock.calls[0];
    const buttons = extra.reply_markup.inline_keyboard.flat().map((button: any) => [button.text, button.callback_data]);
    expect(buttons).toContainEqual(['⬅ назад', 'START']);
  });

  it('hides crypto payment button and blocks handler for new users', async () => {
    payments.canPayWithCrypto.mockResolvedValue(false);
    const replyWithHTML = jest.fn().mockResolvedValue({ message_id: 1 });
    const ctx = makeCtx('', {
      scene: { state: { tariffsScene: 'START' }, session: {} },
      replyWithHTML,
      answerCbQuery: jest.fn().mockResolvedValue(undefined),
    });

    await scene.onSceneEnter(ctx as any);

    const [, extra] = replyWithHTML.mock.calls[0];
    const callbacks = extra.reply_markup.inline_keyboard.flat().map((button: any) => button.callback_data);
    expect(callbacks).toContain(CommandEnum.PAY_WITH_TBANK);
    expect(callbacks).not.toContain(CommandEnum.PAY_WITH_CRYPTOMUS);

    await (scene as any).payWithCriptomus(ctx as any);
    expect(payments.createPayment).not.toHaveBeenCalled();
  });

  it('shows crypto payment button alongside T-Bank and allows paying for existing users', async () => {
    payments.canPayWithCrypto.mockResolvedValue(true);
    sessionState.getPaymentFlags.mockResolvedValue({ tariffId: 'B', paymentMonths: 1, attemptId: 'a1' } as any);
    const replyWithHTML = jest.fn().mockResolvedValue({ message_id: 1 });
    const ctx = makeCtx('', { scene: { state: { tariffsScene: 'START' }, session: {} }, replyWithHTML });

    await scene.onSceneEnter(ctx as any);

    const [, extra] = replyWithHTML.mock.calls[0];
    const callbacks = extra.reply_markup.inline_keyboard.flat().map((button: any) => button.callback_data);
    expect(callbacks).toContain(CommandEnum.PAY_WITH_TBANK);
    expect(callbacks).toContain(CommandEnum.PAY_WITH_CRYPTOMUS);

    await (scene as any).payWithCriptomus(ctx as any);
    expect(payments.createPayment).toHaveBeenCalledWith(
      42,
      'tguser',
      'B',
      PaymentSystemEnum.CYPTOMUS,
      1,
      undefined,
      'a1',
    );
  });

  it('includes public oferta acceptance link in the payment checkout message', async () => {
    const timeoutSpy = jest.spyOn(global, 'setTimeout').mockImplementation(() => 0 as any);
    try {
      sessionState.getPaymentFlags.mockResolvedValue({ tariffId: 'B', paymentMonths: 1, attemptId: 'a1' } as any);
      payments.createPayment.mockResolvedValue({
        payment_id: 'pay-1',
        payment_url: 'https://securepay.tinkoff.ru/test',
        amount: 2500,
      });
      const sendMessage = jest.fn().mockResolvedValue({ message_id: 77 });
      const ctx = makeCtx('', { sendMessage });
      (scene as any).tariffService = { getOneById: jest.fn().mockResolvedValue({ display_name: 'Базовый' }) };

      await (scene as any).createPaymentAndReply(ctx, PaymentSystemEnum.TBANK, 'user@example.com');

      expect(sendMessage).toHaveBeenCalledTimes(1);
      expect(sendMessage.mock.calls[0][0]).toContain('https://poiskkino.dev/legal/oferta');
    } finally {
      timeoutSpy.mockRestore();
    }
  });

  it('pays for the tariff picked after «назад», not the one of the open payment', async () => {
    sessionState.getPaymentFlags.mockResolvedValue({ tariffId: 'B', paymentMonths: 3, attemptId: 'a2' } as any);
    payments.getUserPendingPayment.mockResolvedValue({ tariff_id: 'A', payment_months: 1 });
    const ctx = makeCtx('');

    await (scene as any).createPaymentAndReply(ctx, PaymentSystemEnum.TBANK);

    expect(payments.createPayment).toHaveBeenCalledWith(42, 'tguser', 'B', PaymentSystemEnum.TBANK, 3, undefined, 'a2');
  });

  it('takes a lost choice from the open payment', async () => {
    payments.getUserPendingPayment.mockResolvedValue({ tariff_id: 'A', payment_months: 1 });
    const ctx = makeCtx('');

    await (scene as any).createPaymentAndReply(ctx, PaymentSystemEnum.TBANK);

    expect(payments.createPayment).toHaveBeenCalledWith(
      42,
      'tguser',
      'A',
      PaymentSystemEnum.TBANK,
      1,
      undefined,
      undefined,
    );
  });
});
