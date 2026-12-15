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
const MIN_BET = 100;             // 0.1 TON, единица = 0.001 TON
const START_BALANCE = 100000;    // 100 TON для локального теста
const MAX_PLAYERS = 5;
const WAIT_SECOND_MS = 30_000;
const BETTING_MS = 10_000;

// ВАЖНО: память процесса — только для локального прототипа. После перезапуска
// данные исчезнут. Для публикации нужны Telegram initData validation + PostgreSQL.
const balances = new Map();
const socketsByUser = new Map();
const users = new Map();
const referrals = new Map();
const recentWins = []; // { name, photo, pool, at, roundId }
let houseBalance = 0; // накопленная комиссия (mTON), пока в памяти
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
  if (!balances.has(id)) balances.set(id, START_BALANCE);
  return balances.get(id);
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
  for (const id of socketIds) io.to(id).emit('wallet:state', { balance: balanceOf(userId), unit: 'mTON' });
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
  miniAppShortName: String(process.env.MINI_APP_SHORT_NAME || '')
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
