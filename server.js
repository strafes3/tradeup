require('dotenv').config();
const express = require('express');
const http = require('http');
const path = require('path');
const crypto = require('crypto');
const { Server } = require('socket.io');

const app = express();
const server = http.createServer(app);
const io = new Server(server);
const PORT = Number(process.env.PORT || 3000);
const MIN_BET = 100;             // 0.1 TU, единица = 0.001 TU (1 TU ≈ 1 Gram/TON по курсу 1:1)
const START_BALANCE = Number(process.env.START_BALANCE_MTU || 100000); // тест: 100 TU
const MAX_PLAYERS = 5;
const WAIT_SECOND_MS = 30_000;
const BETTING_MS = 10_000;
const CURRENCY = String(process.env.CURRENCY_SYMBOL || 'TU'); // внутренняя валюта TradeUp
const HOUSE_WALLET = String(process.env.HOUSE_WALLET || '').trim(); // TON-адрес для депозитов
const MIN_DEPOSIT = 100;  // 0.1 TU
const MIN_WITHDRAW = 500; // 0.5 TU

// ВАЖНО: память процесса — только для локального прототипа. После перезапуска
// данные исчезнут. Для публикации нужны Telegram initData validation + PostgreSQL.
const balances = new Map();
const wallets = new Map();      // userId -> { address, linkedAt }
const deposits = new Map();     // id -> deposit
const withdrawals = new Map();  // id -> withdrawal
const socketsByUser = new Map();
const users = new Map();
const referrals = new Map();
const recentWins = []; // { name, photo, pool, at, roundId }
let houseBalance = 0; // накопленная комиссия (mTU), пока в памяти
const HOUSE_FEE_BPS = 200; // 2% = 200 basis points
let round = freshRound();

function pushRecentWin(entry, { broadcast = true } = {}) {
  if (entry.roundId && recentWins.some(w => w.roundId === entry.roundId)) return;
  recentWins.unshift(entry);
  if (recentWins.length > 20) recentWins.length = 20;
  if (broadcast) io.emit('recent:wins', { items: recentWins });
}
function emitRecentWins(socket) {
  (socket || io).emit('recent:wins', { items: recentWins });
}
function calcHouseFee(pool) {
  // 2% от банка раунда, минимум 0
  return Math.max(0, Math.floor(Number(pool) * HOUSE_FEE_BPS / 10000));
}
// После каждого перезапуска доступ автоматически закрыт для всех, кроме владельца.
let accessMode = 'private';
const adminTelegramId = String(process.env.ADMIN_TELEGRAM_ID || '').trim();
let waitingTimer = null;
let countdownTimer = null;
const clockBroadcastTimer = setInterval(emitClock, 250);

function freshRound() {
  return { id: crypto.randomUUID(), status: 'waiting', players: [], deadline: null, winnerId: null };
}
function balanceOf(id) {
  if (!balances.has(id)) {
    // В dev даём тестовый баланс; в проде старт с 0 — пополнение через кошелёк
    const starter = process.env.DEV_AUTH === 'true' ? START_BALANCE : 0;
    balances.set(id, starter);
  }
  return balances.get(id);
}
function isValidTonAddress(addr) {
  if (typeof addr !== 'string') return false;
  const a = addr.trim();
  // friendly EQ/UQ… или raw 0:hex
  return /^(UQ|EQ)[A-Za-z0-9_-]{46,68}$/.test(a) || /^0:[a-fA-F0-9]{64}$/.test(a);
}
function shortAddr(addr) {
  const a = String(addr || '');
  if (a.length < 12) return a;
  return a.slice(0, 6) + '…' + a.slice(-4);
}
function remainingMs() {
  if (!round.deadline || !['waiting', 'betting'].includes(round.status)) return 0;
  return Math.max(0, round.deadline - Date.now());
}
function publicRound() {
  return {
    id: round.id, status: round.status, deadline: round.deadline,
    remainingMs: remainingMs(),
    maxPlayers: MAX_PLAYERS,
    players: round.players.map(p => ({
      userId: p.userId,
      name: p.name,
      total: p.total,
      photo: p.photo || users.get(p.userId)?.photo || ''
    }))
  };
}
function emitClock() {
  if (!round.deadline || round.players.length === 0 || !['waiting', 'betting'].includes(round.status)) return;
  io.emit('round:clock', {
    roundId: round.id,
    status: round.status,
    remainingMs: remainingMs(),
    remainingSeconds: Math.ceil(remainingMs() / 1000)
  });
}
function emitState() {
  io.emit('round:state', publicRound());
  emitClock();
}
function emitWallet(userId) {
  const socketIds = socketsByUser.get(userId) || new Set();
  const linked = wallets.get(userId) || null;
  const payload = {
    balance: balanceOf(userId),
    unit: 'mTU',
    currency: CURRENCY,
    wallet: linked ? { address: linked.address, short: shortAddr(linked.address), linkedAt: linked.linkedAt } : null,
    houseWallet: HOUSE_WALLET || null,
    minDeposit: MIN_DEPOSIT,
    minWithdraw: MIN_WITHDRAW
  };
  for (const id of socketIds) io.to(id).emit('wallet:state', payload);
}
function onlineCount() {
  // уникальные пользователи с хотя бы одним активным сокетом
  return socketsByUser.size;
}
function emitOnline() {
  io.emit('online:count', { count: onlineCount() });
}
function clearTimers() {
  if (waitingTimer) clearTimeout(waitingTimer);
  if (countdownTimer) clearTimeout(countdownTimer);
  waitingTimer = countdownTimer = null;
}
function startFreshRound() {
  clearTimers();
  round = freshRound();
  emitState();
}
function refundRound(reason) {
  for (const p of round.players) {
    balances.set(p.userId, balanceOf(p.userId) + p.total);
    emitWallet(p.userId);
    for (const sid of (socketsByUser.get(p.userId) || [])) io.to(sid).emit('round:notice', { message: 'Ставка возвращена: второй игрок не присоединился за 30 секунд.' });
  }
  io.emit('round:cancelled', { reason });
  startFreshRound();
}
function startCountdown() {
  if (round.status !== 'waiting' || round.players.length < 2) return;
  if (waitingTimer) clearTimeout(waitingTimer);
  waitingTimer = null;
  round.status = 'betting';
  round.deadline = Date.now() + BETTING_MS;
  emitState();
  io.emit('round:countdown', { roundId: round.id, deadline: round.deadline });
  countdownTimer = setTimeout(finishRound, BETTING_MS);
}
function pickWeightedWinner(players) {
  // Шанс = ставка игрока / общий пул. Криптостойкий выбор.
  const total = players.reduce((s, p) => s + p.total, 0);
  if (total <= 0 || players.length === 0) return players[0] || null;
  // randomInt(0, total) даёт [0 .. total-1]
  let ticket = crypto.randomInt(0, total);
  for (const p of players) {
    ticket -= p.total;
    if (ticket < 0) return p;
  }
  return players[players.length - 1];
}

function finishRound() {
  if (round.status !== 'betting') return;
  round.status = 'finished';
  const totalPool = round.players.reduce((sum, p) => sum + p.total, 0);

  // Победитель выбирается пропорционально ставкам
  const winner = pickWeightedWinner(round.players);
  if (!winner) return startFreshRound();

  // Комиссия 2% с банка → houseBalance; победитель получает 98%
  const fee = calcHouseFee(totalPool);
  const payout = totalPool - fee;
  houseBalance += fee;

  round.winnerId = winner.userId;
  balances.set(winner.userId, balanceOf(winner.userId) + payout);
  round.players.forEach(p => emitWallet(p.userId));

  // seed нужен, чтобы все клиенты рисовали одинаковые свечи
  const seed = crypto.randomInt(1, 2147483647);
  const winEntry = {
    roundId: round.id,
    name: winner.name,
    photo: winner.photo || users.get(winner.userId)?.photo || '',
    pool: payout, // в ленте показываем фактически полученное
    at: Date.now()
  };
  // В ленту НЕ пушим сразу — только после оглашения победителя (~7.2с анимации)
  io.emit('round:finished', {
    roundId: round.id,
    winnerId: winner.userId,
    winnerName: winner.name,
    pool: totalPool,
    payout,
    fee,
    feeBps: HOUSE_FEE_BPS,
    seed,
    state: publicRound()
  });
  setTimeout(() => {
    pushRecentWin(winEntry, { broadcast: true });
  }, 7200);
  // Ждём окончания анимации (~7с) + показ результата (~3.5с)
  setTimeout(startFreshRound, 11000);
}
function parseTelegramUser(initData, botToken) {
  // Проверка подписи Telegram WebApp initData
  if (!initData || !botToken) return null;
  try {
    const params = new URLSearchParams(initData);
    const hash = params.get('hash');
    if (!hash) return null;
    params.delete('hash');
    const dataCheckString = [...params.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, v]) => `${k}=${v}`)
      .join('\n');
    const secret = crypto.createHmac('sha256', 'WebAppData').update(botToken).digest();
    const calculated = crypto.createHmac('sha256', secret).update(dataCheckString).digest('hex');
    if (calculated !== hash) return null;
    // auth_date не старше 24 часов
    const authDate = Number(params.get('auth_date') || 0);
    if (!authDate || Date.now() / 1000 - authDate > 86400) return null;
    const userRaw = params.get('user');
    if (!userRaw) return null;
    const user = JSON.parse(userRaw);
    if (!user.id) return null;
    return {
      id: String(user.id),
      name: user.username ? `@${user.username}` : (user.first_name || `User${user.id}`),
      photo: user.photo_url || '',
      referrerId: String(params.get('start_param') || '').match(/^ref_(\d+)$/)?.[1] || null
    };
  } catch {
    return null;
  }
}

function identify(socket) {
  const auth = socket.handshake.auth || {};

  // 1) Telegram Mini App (основной путь для публикации)
  const botToken = process.env.BOT_TOKEN || '';
  if (auth.initData && botToken) {
    const tgUser = parseTelegramUser(auth.initData, botToken);
    if (tgUser) {
      const isAdmin = !!adminTelegramId && tgUser.id === adminTelegramId;
      if (!isAdmin && accessMode !== 'public') return null;
      socket.data.displayName = tgUser.name;
      socket.data.photo = tgUser.photo || auth.photoUrl || '';
      socket.data.isAdmin = isAdmin;
      socket.data.referrerId = tgUser.referrerId;
      return tgUser.id;
    }
  }

  // 2) Локальный dev-режим
  if (process.env.DEV_AUTH === 'true') {
    const raw = String(auth.devUserId || '').trim();
    if (/^[a-zA-Z0-9_-]{1,40}$/.test(raw)) {
      socket.data.displayName = raw;
      socket.data.photo = auth.photoUrl || '';
      return raw;
    }
  }

  return null;
}
function sendError(socket, message) { socket.emit('app:error', { message }); }

app.use(express.static(path.join(__dirname, 'public')));
app.get('/health', (_req, res) => res.json({ status: 'ok', service: 'tradeup' }));
app.get('/config', (_req, res) => res.json({
  botUsername: String(process.env.BOT_USERNAME || '').replace(/^@/, ''),
  miniAppShortName: String(process.env.MINI_APP_SHORT_NAME || ''),
  currency: CURRENCY,
  houseWallet: HOUSE_WALLET || null,
  minDeposit: MIN_DEPOSIT,
  minWithdraw: MIN_WITHDRAW
}));

io.on('connection', socket => {
  const userId = identify(socket);
  if (!userId) {
    sendError(socket, accessMode === 'private'
      ? 'TradeUp сейчас работает в приватном режиме.'
      : 'Не удалось подтвердить Telegram-аккаунт. Откройте приложение через Telegram.');
    socket.disconnect(true);
    return;
  }
  const name = socket.data.displayName || userId;
  const photo = socket.data.photo || '';
  const isNewUser = !users.has(userId);
  users.set(userId, { name, photo });
  const referrerId = String(socket.data.referrerId || '');
  if (isNewUser && /^\d+$/.test(referrerId) && referrerId !== userId) {
    if (!referrals.has(referrerId)) referrals.set(referrerId, new Map());
    referrals.get(referrerId).set(userId, { userId, name });
    for (const sid of (socketsByUser.get(referrerId) || [])) {
      io.to(sid).emit('referrals:state', { users: [...referrals.get(referrerId).values()] });
    }
  }
  if (!socketsByUser.has(userId)) socketsByUser.set(userId, new Set());
  socketsByUser.get(userId).add(socket.id);
  socket.data.userId = userId;
  socket.emit('server:ready', { message: 'TradeUp server connected', userId, name, isAdmin: !!socket.data.isAdmin });
  if (socket.data.isAdmin) socket.emit('access:state', { mode: accessMode });

  // Менять режим доступа может только владелец с подтверждённым Telegram initData.
  socket.on('access:set', payload => {
    if (!socket.data.isAdmin || userId !== adminTelegramId) return;
    const nextMode = payload?.mode === 'public' ? 'public' : 'private';
    if (nextMode === accessMode) {
      socket.emit('access:state', { mode: accessMode });
      return;
    }
    accessMode = nextMode;
    socket.emit('access:state', { mode: accessMode });
    if (accessMode === 'private') {
      // Немедленно отключаем всех, кроме владельца. Новые подключения тоже будут отклонены.
      for (const [connectedUserId, socketIds] of socketsByUser.entries()) {
        if (connectedUserId === adminTelegramId) continue;
        for (const sid of socketIds) io.to(sid).emit('app:error', { message: 'Владелец закрыл доступ к TradeUp.' });
        for (const sid of socketIds) io.sockets.sockets.get(sid)?.disconnect(true);
      }
    }
  });
  emitWallet(userId);
  socket.emit('round:state', publicRound());
  emitRecentWins(socket);
  socket.emit('referrals:state', { users: [...(referrals.get(userId)?.values() || [])] });
  emitOnline();
  socket.on('referrals:get', () => {
    socket.emit('referrals:state', { users: [...(referrals.get(userId)?.values() || [])] });
  });

  socket.on('round:join', () => {
    if (round.status === 'finished') return sendError(socket, 'Раунд завершается. Подождите следующий.');
    if (round.players.some(p => p.userId === userId)) return socket.emit('round:joined', { roundId: round.id });
    if (round.players.length >= MAX_PLAYERS) return sendError(socket, 'Раунд заполнен. Дождитесь следующего раунда.');
    socket.emit('round:state', publicRound());
  });

  socket.on('bet:add', payload => {
    const amount = Number(payload?.amount);
    if (!Number.isSafeInteger(amount) || amount < MIN_BET) return sendError(socket, 'Минимальная ставка — 0.1 TON.');
    if (!['waiting', 'betting'].includes(round.status)) return sendError(socket, 'Сейчас ставки закрыты.');
    let player = round.players.find(p => p.userId === userId);
    if (!player && round.players.length >= MAX_PLAYERS) return sendError(socket, 'Раунд заполнен. Дождитесь следующего раунда.');
    if (player && round.status === 'waiting') return sendError(socket, 'Дождитесь второго игрока: добавление к ставке откроется после старта 10-секундного отсчёта.');
    const balance = balanceOf(userId);
    if (balance < amount) return sendError(socket, 'Недостаточно средств.');
    balances.set(userId, balance - amount);
    if (!player) {
      player = { userId, name, total: 0, photo: users.get(userId)?.photo || socket.data.photo || '' };
      round.players.push(player);
    }
    player.total += amount;
    emitWallet(userId);
    socket.emit('bet:accepted', { amount, playerTotal: player.total, roundId: round.id });
    if (round.status === 'waiting' && round.players.length === 1) {
      // Срок ожидания хранится в состоянии раунда, чтобы подключившийся позже
      // второй игрок получил тот же самый остаток времени, а не новый отсчёт.
      round.deadline = Date.now() + WAIT_SECOND_MS;
      waitingTimer = setTimeout(() => {
        if (round.status === 'waiting' && round.players.length === 1) refundRound('second_player_timeout');
      }, WAIT_SECOND_MS);
      emitState();
      io.emit('round:waiting_second', { deadline: round.deadline });
    } else if (round.status === 'waiting' && round.players.length >= 2) {
      startCountdown();
    } else {
      emitState();
    }
  });

  // --- Кошелёк: привязка TON-адреса ---
  socket.on('wallet:link', payload => {
    const address = String(payload?.address || '').trim();
    if (!isValidTonAddress(address)) return sendError(socket, 'Некорректный TON-адрес.');
    wallets.set(userId, { address, linkedAt: Date.now() });
    const u = users.get(userId) || { name };
    u.wallet = address;
    users.set(userId, u);
    emitWallet(userId);
    socket.emit('wallet:linked', { address, short: shortAddr(address) });
  });

  socket.on('wallet:unlink', () => {
    wallets.delete(userId);
    const u = users.get(userId);
    if (u) { delete u.wallet; users.set(userId, u); }
    emitWallet(userId);
    socket.emit('wallet:unlinked', {});
  });

  // Депозит: создаём заявку. В DEV можно сразу зачислить (deposit:devCredit).
  // В проде: пользователь шлёт TON на HOUSE_WALLET, админ/watcher подтверждает.
  socket.on('deposit:create', payload => {
    const amount = Number(payload?.amount);
    if (!Number.isSafeInteger(amount) || amount < MIN_DEPOSIT) {
      return sendError(socket, `Минимальный депозит — ${MIN_DEPOSIT / 1000} ${CURRENCY}.`);
    }
    const linked = wallets.get(userId);
    if (!linked) return sendError(socket, 'Сначала привяжите кошелёк.');
    const id = crypto.randomUUID();
    const memo = `TU${userId.slice(-6)}${id.slice(0, 8)}`;
    const dep = {
      id, userId, amount, memo,
      from: linked.address,
      to: HOUSE_WALLET || null,
      status: 'pending',
      createdAt: Date.now()
    };
    deposits.set(id, dep);
    socket.emit('deposit:created', {
      id: dep.id,
      amount: dep.amount,
      memo: dep.memo,
      to: dep.to,
      currency: CURRENCY
    });
  });

  // Только DEV / админ: мгновенное зачисление (симуляция успешного перевода)
  socket.on('deposit:devCredit', payload => {
    const allow = process.env.DEV_AUTH === 'true' || socket.data.isAdmin;
    if (!allow) return sendError(socket, 'Подтверждение депозита доступно только в dev/admin.');
    const id = String(payload?.id || '');
    const dep = deposits.get(id);
    if (!dep || dep.userId !== userId) return sendError(socket, 'Заявка не найдена.');
    if (dep.status !== 'pending') return sendError(socket, 'Заявка уже обработана.');
    dep.status = 'credited';
    dep.creditedAt = Date.now();
    balances.set(userId, balanceOf(userId) + dep.amount);
    emitWallet(userId);
    socket.emit('deposit:credited', { id: dep.id, amount: dep.amount, balance: balanceOf(userId) });
  });

  // Вывод: заявка, средства замораживаются до обработки
  socket.on('withdraw:create', payload => {
    const amount = Number(payload?.amount);
    if (!Number.isSafeInteger(amount) || amount < MIN_WITHDRAW) {
      return sendError(socket, `Минимальный вывод — ${MIN_WITHDRAW / 1000} ${CURRENCY}.`);
    }
    const linked = wallets.get(userId);
    if (!linked) return sendError(socket, 'Сначала привяжите кошелёк.');
    const bal = balanceOf(userId);
    if (bal < amount) return sendError(socket, 'Недостаточно средств.');
    balances.set(userId, bal - amount);
    const id = crypto.randomUUID();
    const w = {
      id, userId, amount,
      to: linked.address,
      status: 'pending',
      createdAt: Date.now()
    };
    withdrawals.set(id, w);
    emitWallet(userId);
    socket.emit('withdraw:created', {
      id: w.id,
      amount: w.amount,
      to: w.to,
      short: shortAddr(w.to),
      status: w.status,
      currency: CURRENCY
    });
  });

  socket.on('disconnect', () => {
    const set = socketsByUser.get(userId);
    if (set) {
      set.delete(socket.id);
      if (!set.size) socketsByUser.delete(userId);
    }
    emitOnline();
  });
});

server.listen(PORT, () => {
  console.log(`TradeUp server started: http://localhost:${PORT}`);
  require('./telegram-bot').startTelegramBot();
});
