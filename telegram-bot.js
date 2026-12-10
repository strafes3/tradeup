const APP_URL = String(process.env.MINI_APP_URL || process.env.APP_URL || 'https://tradeup-production-c10ae3f5.up.railway.app').replace(/\/$/, '');
const BOT_TOKEN = String(process.env.BOT_TOKEN || '').trim();
const BOT_USERNAME = String(process.env.BOT_USERNAME || '').replace(/^@/, '').trim();
const MINI_APP_SHORT_NAME = String(process.env.MINI_APP_SHORT_NAME || '').trim();
const API = BOT_TOKEN ? `https://api.telegram.org/bot${BOT_TOKEN}` : '';

const BOT_DESCRIPTION = 'Добро пожаловать в TradeUp! Открывай мини-приложение, присоединяйся к игровым раундам, выбирай размер ставки и следи за результатом. Перед игрой ознакомься с правилами. Никому не передавай коды входа и данные кошелька.';
const BOT_SHORT_DESCRIPTION = 'TradeUp — игровые раунды, стратегия и азарт соревнования.';
const START_CAPTION = [
  '🚀 *Добро пожаловать в TradeUp!*',
  '',
  'Здесь начинаются игровые раунды, где участники собираются в одном раунде, выбирают размер ставки и следят за ходом игры.',
  '',
  '🎮 *Как начать:*',
  '1. Нажми кнопку «Открыть TradeUp».',
  '2. Войди в игровой раунд.',
  '3. Выбери ставку и следи за результатом.',
  '',
  '🧪 Сейчас TradeUp работает в тестовом режиме: реальные TON-платежи не подключены.',
  '🔐 Никогда не сообщай никому seed-фразу, приватный ключ или коды подтверждения.',
  '',
  'Готов? Открывай приложение и присоединяйся! 👇'
].join('\n');

async function telegram(method, body = {}) {
  const response = await fetch(`${API}/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body)
  });
  const result = await response.json();
  if (!result.ok) throw new Error(`Telegram ${method}: ${result.description || 'unknown error'}`);
  return result.result;
}

function appButton() {
  const url = APP_URL;
  return { text: '🎮 Открыть TradeUp', web_app: { url } };
}

async function sendWelcome(chatId) {
  const keyboard = { inline_keyboard: [[appButton()]] };
  const photoUrl = `${APP_URL}/tradeup-welcome.webp`;
  await telegram('sendPhoto', {
    chat_id: chatId,
    photo: photoUrl,
    caption: START_CAPTION,
    parse_mode: 'Markdown',
    reply_markup: keyboard
  });
}

async function configureBot() {
  // Описание показывается пользователю до нажатия Start в профиле/чате бота.
  await telegram('setMyDescription', { description: BOT_DESCRIPTION });
  await telegram('setMyShortDescription', { short_description: BOT_SHORT_DESCRIPTION });
  // Постоянная кнопка запуска приложения внизу чата.
  await telegram('setChatMenuButton', {
    menu_button: { type: 'web_app', text: 'Открыть TradeUp', web_app: { url: APP_URL } }
  });
  // Если ранее был установлен webhook, переводим бота на polling.
  await telegram('deleteWebhook', { drop_pending_updates: false });
}

async function handleUpdate(update) {
  const message = update.message;
  if (!message?.chat?.id || typeof message.text !== 'string') return;
  const command = message.text.trim().split(/\s+/, 1)[0].split('@')[0].toLowerCase();
  if (command === '/start') {
    await sendWelcome(message.chat.id);
  } else if (command === '/help') {
    await telegram('sendMessage', {
      chat_id: message.chat.id,
      text: 'Нажми «Открыть TradeUp», чтобы перейти в мини-приложение. Если приложение не открывается, попробуй обновить Telegram и открыть бота снова.',
      reply_markup: { inline_keyboard: [[appButton()]] }
    });
  }
}

async function poll() {
  let offset = 0;
  while (true) {
    try {
      const updates = await telegram('getUpdates', { offset, timeout: 25, allowed_updates: ['message'] });
      for (const update of updates) {
        offset = update.update_id + 1;
        try {
          await handleUpdate(update);
        } catch (error) {
          console.error('[telegram-bot] update failed:', error.message);
        }
      }
    } catch (error) {
      console.error('[telegram-bot] polling failed:', error.message);
      await new Promise(resolve => setTimeout(resolve, 3000));
    }
  }
}

function startTelegramBot() {
  if (!BOT_TOKEN) {
    console.log('[telegram-bot] BOT_TOKEN is empty; bot polling is disabled.');
    return;
  }
  configureBot()
    .then(() => {
      console.log(`[telegram-bot] started${BOT_USERNAME ? ` as @${BOT_USERNAME}` : ''}; Mini App: ${APP_URL}${MINI_APP_SHORT_NAME ? `/${MINI_APP_SHORT_NAME}` : ''}`);
      poll();
    })
    .catch(error => console.error('[telegram-bot] startup failed:', error.message));
}

module.exports = { startTelegramBot };
