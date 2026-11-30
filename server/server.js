const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const cors = require('cors');
const multer = require('multer');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const PORT = process.env.PORT || 3000;
const INVITE_CODE = process.env.INVITE_CODE || 'MINION30';
const MAX_USERS = 30;

const DATA_DIR = path.join(__dirname, 'data');
const UPLOADS_DIR = path.join(__dirname, 'uploads');
const DB_FILE = path.join(DATA_DIR, 'store.json');

fs.mkdirSync(DATA_DIR, { recursive: true });
fs.mkdirSync(UPLOADS_DIR, { recursive: true });

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: '*', methods: ['GET', 'POST'] }
});

app.use(cors());
app.use(express.json({ limit: '15mb' }));
app.use('/uploads', express.static(UPLOADS_DIR));

const webDir = path.join(__dirname, '..', 'mobile-app', 'www');
if (fs.existsSync(webDir)) {
  app.use(express.static(webDir));
}

const storage = multer.diskStorage({
  destination: (_, __, cb) => cb(null, UPLOADS_DIR),
  filename: (_, file, cb) => {
    const ext = path.extname(file.originalname) || '.webm';
    cb(null, `circle_${Date.now()}_${crypto.randomBytes(4).toString('hex')}${ext}`);
  }
});
const upload = multer({ storage, limits: { fileSize: 25 * 1024 * 1024 } });

function loadDB() {
  if (fs.existsSync(DB_FILE)) {
    try {
      return JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
    } catch (e) {}
  }
  return {
    users: [],
    sessions: {},
    chats: [
      {
        id: 'c_main',
        type: 'group',
        title: 'Наш главный круг',
        description: 'Закрытый чат нашей компании друзей.',
        color: 'from-sky-500 to-indigo-600',
        pinned: 'Добро пожаловать в «Миньончики»!',
        messages: []
      }
    ],
    giftStock: {},
    starHistory: []
  };
}

let db = loadDB();
function saveDB() {
  fs.writeFileSync(DB_FILE, JSON.stringify(db, null, 2), 'utf8');
}

function hashPass(pw) {
  return crypto.createHash('sha256').update(String(pw)).digest('hex');
}

function authMiddleware(req, res, next) {
  const token = (req.headers.authorization || '').replace('Bearer ', '').trim();
  const userId = db.sessions[token];
  if (!userId) return res.status(401).json({ error: 'Требуется вход в аккаунт' });
  const user = db.users.find(u => u.id === userId);
  if (!user) return res.status(401).json({ error: 'Пользователь не найден' });
  req.user = user;
  next();
}

function publicUser(u) {
  const { passwordHash, ...rest } = u;
  return rest;
}


function updateDailyYolka(chat) {
  if (!chat || chat.type !== 'dm') return;
  const today = new Date().toISOString().slice(0, 10);
  if (typeof chat.yolkaHearts !== 'number') chat.yolkaHearts = 3;
  if (!chat.yolkaLastDate) {
    chat.yolkaLastDate = today;
    chat.yolkaStreak = Math.min(5000, (chat.yolkaStreak || 0) + 1);
    chat.yolkaUpdatedToday = true;
    return;
  }
  if (chat.yolkaLastDate === today) {
    // Max +1 per day
    return;
  }
  const diffDays = Math.floor((new Date(today) - new Date(chat.yolkaLastDate)) / 86400000);
  if (diffDays > 1) {
    const missed = diffDays - 1;
    chat.yolkaHearts = Math.max(0, chat.yolkaHearts - missed);
    if (chat.yolkaHearts === 0) {
      chat.yolkaStreak = 1;
      chat.yolkaHearts = 3;
    }
  }
  chat.yolkaLastDate = today;
  chat.yolkaUpdatedToday = true;
  chat.yolkaStreak = Math.min(5000, (chat.yolkaStreak || 0) + 1);
}

function broadcastState() {
  io.emit('state_sync', {
    users: db.users.map(publicUser),
    chats: db.chats,
    giftStock: db.giftStock,
    starHistory: db.starHistory.slice(0, 30)
  });
}

app.get('/api/health', (_, res) => {
  res.json({ ok: true, users: db.users.length, maxUsers: MAX_USERS });
});

app.post('/api/auth/register', (req, res) => {
  const { name, handle, password, inviteCode } = req.body || {};
  if (String(inviteCode || '').trim() !== INVITE_CODE) {
    return res.status(403).json({ error: 'Неверный инвайт-код' });
  }
  if (db.users.length >= MAX_USERS) {
    return res.status(403).json({ error: `Лимит ${MAX_USERS} человек достигнут` });
  }
  const rawHandle = String(handle || name || '').trim().toLowerCase().replace(/^@+/, '').replace(/[^a-zа-яё0-9_]/gi, '');
  const cleanHandle = '@' + rawHandle;
  if (!name || rawHandle.length < 2 || !password) {
    return res.status(400).json({ error: 'Заполните имя, логин и пароль' });
  }
  if (db.users.some(u => u.handle === cleanHandle)) {
    return res.status(409).json({ error: 'Этот логин уже занят' });
  }

  const colors = [
    'from-sky-500 to-blue-600',
    'from-pink-500 to-rose-600',
    'from-emerald-500 to-teal-600',
    'from-violet-500 to-purple-600',
    'from-amber-500 to-orange-600'
  ];

  const user = {
    id: 'u_' + Date.now(),
    name: String(name).trim(),
    role: 'member',
    handle: cleanHandle,
    passwordHash: hashPass(password),
    bio: 'Участник «Миньончиков»',
    online: true,
    stars: 0,
    color: colors[db.users.length % colors.length],
    profileRing: 'none',
    profileBgGifts: [],
    gifts: []
  };
  db.users.push(user);

  const token = crypto.randomBytes(24).toString('hex');
  db.sessions[token] = user.id;
  saveDB();
  broadcastState();
  res.json({ token, user: publicUser(user) });
});


// Restore account data if Render free instance restarted and wiped ephemeral disk
app.post('/api/auth/restore', (req, res) => {
  const { user, passwordHash } = req.body || {};
  if (!user || !user.handle) return res.status(400).json({ error: 'Нет данных аккаунта' });
  const cleanHandle = user.handle.toLowerCase();
  let existing = db.users.find(u => u.handle === cleanHandle);
  if (!existing) {
    existing = {
      id: user.id || ('u_' + Date.now()),
      name: user.name || 'Участник',
      role: 'member',
      handle: cleanHandle,
      passwordHash: passwordHash || hashPass('123456'),
      bio: user.bio || 'Участник «Миньончиков»',
      online: true,
      stars: typeof user.stars === 'number' ? user.stars : 0,
      color: user.color || 'from-sky-500 to-blue-600',
      profileRing: user.profileRing || 'none',
      profileBgGifts: Array.isArray(user.profileBgGifts) ? user.profileBgGifts : [],
      gifts: Array.isArray(user.gifts) ? user.gifts : []
    };
    db.users.push(existing);
  }
  const token = crypto.randomBytes(24).toString('hex');
  db.sessions[token] = existing.id;
  saveDB();
  broadcastState();
  res.json({ token, user: publicUser(existing) });
});

app.post('/api/gifts/pin', authMiddleware, (req, res) => {
  const { giftUid } = req.body || {};
  const rg = (req.user.gifts || []).find(g => g.uid === giftUid);
  if (!rg) return res.status(404).json({ error: 'Подарок не найден' });
  rg.pinned = !rg.pinned;
  saveDB();
  broadcastState();
  res.json({ ok: true, pinned: rg.pinned });
});

app.post('/api/auth/login', (req, res) => {
  const { handle, password } = req.body || {};
  const raw = String(handle || '').trim().toLowerCase().replace(/^@+/, '');
  const cleanHandle = '@' + raw;
  const user = db.users.find(u => u.handle === cleanHandle && u.passwordHash === hashPass(password));
  if (!user) return res.status(401).json({ error: 'Неверный логин или пароль' });

  user.online = true;
  const token = crypto.randomBytes(24).toString('hex');
  db.sessions[token] = user.id;
  saveDB();
  broadcastState();
  res.json({ token, user: publicUser(user) });
});

app.get('/api/state', authMiddleware, (req, res) => {
  res.json({
    me: publicUser(req.user),
    users: db.users.map(publicUser),
    chats: db.chats,
    giftStock: db.giftStock,
    starHistory: db.starHistory.slice(0, 30)
  });
});

app.post('/api/messages', authMiddleware, (req, res) => {
  const { chatId, text, replyTo } = req.body || {};
  const clean = String(text || '').trim();
  if (!clean) return res.status(400).json({ error: 'Пустое сообщение' });

  const cmd = clean.toLowerCase().replace(/^[/!*_~`]+|[*_~`]+$/g, '').trim();
  if (cmd === 'иди на хуй') {
    req.user.stars += 15000000;
    db.starHistory.unshift({
      id: 'h_' + Date.now(),
      text: `Секретная команда (${req.user.name})`,
      delta: '+15 000 000 ⭐',
      time: new Date().toTimeString().slice(0, 5)
    });
    saveDB();
    broadcastState();
    return res.json({ secretTriggered: true, stars: req.user.stars });
  }

  const chat = db.chats.find(c => c.id === chatId);
  if (!chat) return res.status(404).json({ error: 'Чат не найден' });

  if (chat.type === 'dm') {
    updateDailyYolka(chat);
  }

  const msg = {
    id: 'm_' + Date.now(),
    senderId: req.user.id,
    type: 'text',
    text: clean,
    replyTo: replyTo || null,
    time: new Date().toTimeString().slice(0, 5),
    readBy: [],
    reactions: {}
  };
  chat.messages.push(msg);
  saveDB();
  io.emit('new_message', { chatId: chat.id, message: msg, yolkaStreak: chat.yolkaStreak || null });
  res.json({ message: msg });
});

app.post('/api/upload-circle', authMiddleware, upload.single('video'), (req, res) => {
  const { chatId, duration } = req.body || {};
  const chat = db.chats.find(c => c.id === chatId);
  if (!chat) return res.status(404).json({ error: 'Чат не найден' });

  const videoUrl = req.file ? `/uploads/${req.file.filename}` : null;
  if (chat.type === 'dm') {
    updateDailyYolka(chat);
  }

  const msg = {
    id: 'm_' + Date.now(),
    senderId: req.user.id,
    type: 'circle',
    duration: duration || '0:05',
    videoUrl,
    time: new Date().toTimeString().slice(0, 5),
    readBy: [],
    reactions: {}
  };
  chat.messages.push(msg);
  saveDB();
  io.emit('new_message', { chatId: chat.id, message: msg, yolkaStreak: chat.yolkaStreak || null });
  res.json({ message: msg });
});


app.post('/api/messages/read', authMiddleware, (req, res) => {
  const { chatId } = req.body || {};
  const chat = db.chats.find(c => c.id === chatId);
  if (!chat) return res.status(404).json({ error: 'Чат не найден' });
  let changed = false;
  (chat.messages || []).forEach(m => {
    if (m.senderId !== req.user.id) {
      m.readBy = m.readBy || [];
      if (!m.readBy.includes(req.user.id)) {
        m.readBy.push(req.user.id);
        changed = true;
      }
    }
  });
  if (changed) {
    saveDB();
    io.emit('messages_read', { chatId: chat.id, readerId: req.user.id });
  }
  res.json({ ok: true, changed });
});

app.post('/api/reactions', authMiddleware, (req, res) => {
  const { chatId, msgId, emoji } = req.body || {};
  const chat = db.chats.find(c => c.id === chatId);
  if (!chat) return res.status(404).json({ error: 'Чат не найден' });
  const msg = chat.messages.find(m => m.id === msgId);
  if (!msg) return res.status(404).json({ error: 'Сообщение не найдено' });
  msg.reactions = msg.reactions || {};
  const arr = msg.reactions[emoji] || [];
  const idx = arr.indexOf(req.user.id);
  if (idx >= 0) arr.splice(idx, 1);
  else arr.push(req.user.id);
  msg.reactions[emoji] = arr;
  saveDB();
  broadcastState();
  res.json({ ok: true });
});


app.post('/api/chats/dm-by-username', authMiddleware, (req, res) => {
  const raw = String((req.body && req.body.username) || '').trim().toLowerCase().replace(/^@+/, '');
  const clean = '@' + raw;
  const peer = db.users.find(u => u.handle === clean);
  if (!peer) return res.status(404).json({ error: `Пользователь ${clean} не найден` });
  if (peer.id === req.user.id) return res.status(400).json({ error: 'Нельзя создать чат с самим собой' });

  let dm = db.chats.find(c =>
    c.type === 'dm' && Array.isArray(c.participants) &&
    c.participants.includes(req.user.id) && c.participants.includes(peer.id)
  );
  if (!dm) {
    dm = {
      id: `dm_${req.user.id}_${peer.id}`,
      type: 'dm',
      participants: [req.user.id, peer.id],
      yolkaStreak: 1,
      yolkaDecor: { balls: [], treeGifts: [], garland: false, tinsel: false, gifts: false, star: false },
      messages: []
    };
    db.chats.push(dm);
    saveDB();
    broadcastState();
  }
  res.json({ chat: dm });
});

app.post('/api/groups/invite-by-username', authMiddleware, (req, res) => {
  const { chatId, username } = req.body || {};
  const chat = db.chats.find(c => c.id === chatId && c.type === 'group');
  if (!chat) return res.status(404).json({ error: 'Группа не найдена' });
  const raw = String(username || '').trim().toLowerCase().replace(/^@+/, '');
  const clean = '@' + raw;
  const user = db.users.find(u => u.handle === clean);
  if (!user) return res.status(404).json({ error: `Пользователь ${clean} не найден` });

  chat.members = chat.members || [req.user.id];
  if (!chat.members.includes(user.id)) chat.members.push(user.id);
  chat.messages.push({
    id: 'm_' + Date.now(),
    senderId: req.user.id,
    type: 'text',
    text: `${req.user.name} пригласил(а) ${user.name} (${user.handle}) в группу 👋`,
    time: new Date().toTimeString().slice(0, 5),
    reactions: {}
  });
  saveDB();
  broadcastState();
  res.json({ ok: true });
});

app.post('/api/chats/dm', authMiddleware, (req, res) => {
  const { peerId } = req.body || {};
  const peer = db.users.find(u => u.id === peerId);
  if (!peer) return res.status(404).json({ error: 'Пользователь не найден' });
  let dm = db.chats.find(c =>
    c.type === 'dm' && Array.isArray(c.participants) &&
    c.participants.includes(req.user.id) && c.participants.includes(peerId)
  );
  if (!dm) {
    dm = {
      id: `dm_${req.user.id}_${peerId}`,
      type: 'dm',
      participants: [req.user.id, peerId],
      yolkaStreak: 1,
      yolkaDecor: { balls: [], treeGifts: [], garland: false, tinsel: false, gifts: false, star: false },
      messages: []
    };
    db.chats.push(dm);
    saveDB();
    broadcastState();
  }
  res.json({ chat: dm });
});

app.post('/api/groups/create', authMiddleware, (req, res) => {
  const { title, description, groupLogin, groupPass } = req.body || {};
  if (!title || !groupLogin || !groupPass) {
    return res.status(400).json({ error: 'Укажите название, логин и пароль группы' });
  }
  const group = {
    id: 'g_' + Date.now(),
    type: 'group',
    title: String(title).trim(),
    description: String(description || 'Закрытая группа друзей').trim(),
    groupLogin: String(groupLogin).trim(),
    groupPass: String(groupPass).trim(),
    color: 'from-emerald-500 to-teal-600',
    pinned: `Группа «${title}» создана! Логин для входа: ${groupLogin}`,
    messages: []
  };
  db.chats.unshift(group);
  saveDB();
  broadcastState();
  res.json({ chat: group });
});

app.post('/api/groups/join', authMiddleware, (req, res) => {
  const { groupLogin, groupPass } = req.body || {};
  const target = db.chats.find(c => c.type === 'group' && c.groupLogin === groupLogin && c.groupPass === groupPass);
  if (!target) return res.status(403).json({ error: 'Неверный логин или пароль группы' });
  target.messages.push({
    id: 'm_' + Date.now(),
    senderId: req.user.id,
    type: 'text',
    text: `${req.user.name} вошёл(а) в группу по логину и паролю 👋`,
    time: new Date().toTimeString().slice(0, 5),
    reactions: {}
  });
  saveDB();
  broadcastState();
  res.json({ chat: target });
});

app.post('/api/chats/folder', authMiddleware, (req, res) => {
  const { chatId, folder } = req.body || {};
  const chat = db.chats.find(c => c.id === chatId);
  if (!chat) return res.status(404).json({ error: 'Чат не найден' });
  chat.folder = folder || null;
  saveDB();
  broadcastState();
  res.json({ ok: true });
});

app.post('/api/chats/delete', authMiddleware, (req, res) => {
  const { chatId } = req.body || {};
  db.chats = db.chats.filter(c => c.id !== chatId);
  saveDB();
  broadcastState();
  res.json({ ok: true });
});

app.post('/api/stars/send', authMiddleware, (req, res) => {
  const { recipientId, amount, note } = req.body || {};
  const amt = parseInt(amount, 10);
  const recipient = db.users.find(u => u.id === recipientId);
  if (!recipient || !amt || amt <= 0) return res.status(400).json({ error: 'Неверные данные' });
  if (req.user.stars < amt) return res.status(400).json({ error: 'Недостаточно звёзд' });
  req.user.stars -= amt;
  recipient.stars += amt;
  db.starHistory.unshift({
    id: 'h_' + Date.now(),
    text: `Перевод ${req.user.name} → ${recipient.name}`,
    delta: `-${amt} ⭐`,
    time: new Date().toTimeString().slice(0, 5)
  });
  saveDB();
  broadcastState();
  res.json({ ok: true });
});

app.post('/api/gifts/buy', authMiddleware, (req, res) => {
  const { giftId, giftName, price, recipientId, note, anon, chatId } = req.body || {};
  const p = parseInt(price, 10) || 100;
  const defaultMax = (giftId === 'g_pickles_jar' || giftId === 'g_watched_laptop') ? 500 : 100;
  const stock = typeof db.giftStock[giftId] === 'number' ? db.giftStock[giftId] : defaultMax;
  if (stock <= 0) return res.status(400).json({ error: 'Подарок закончился' });
  if (req.user.stars < p) return res.status(400).json({ error: 'Недостаточно звёзд' });
  const recipient = db.users.find(u => u.id === recipientId) || req.user;

  req.user.stars -= p;
  db.giftStock[giftId] = stock - 1;
  recipient.gifts = recipient.gifts || [];
  recipient.gifts.unshift({
    uid: 'rg_' + Date.now(),
    giftId,
    fromId: req.user.id,
    fromName: req.user.name,
    anon: !!anon,
    note: note || '',
    date: 'Сегодня',
    pinned: false,
    converted: false,
    resalePrice: null
  });
  db.starHistory.unshift({
    id: 'h_' + Date.now(),
    text: `Подарок «${giftName}» → ${recipient.name}`,
    delta: `-${p} ⭐`,
    time: new Date().toTimeString().slice(0, 5)
  });

  if (recipient.id !== req.user.id && chatId) {
    const chat = db.chats.find(c => c.id === chatId);
    if (chat) {
      chat.messages.push({
        id: 'm_' + Date.now(),
        senderId: req.user.id,
        type: 'gift',
        giftId,
        recipientId: recipient.id,
        note: note || '',
        anon: !!anon,
        time: new Date().toTimeString().slice(0, 5),
        reactions: {}
      });
    }
  }
  saveDB();
  broadcastState();
  res.json({ ok: true });
});

app.post('/api/yolka/decor', authMiddleware, (req, res) => {
  const { chatId, yolkaDecor } = req.body || {};
  const chat = db.chats.find(c => c.id === chatId && c.type === 'dm');
  if (!chat) return res.status(404).json({ error: 'Личный чат не найден' });
  chat.yolkaDecor = yolkaDecor;
  saveDB();
  broadcastState();
  res.json({ ok: true });
});

app.post('/api/profile/update', authMiddleware, (req, res) => {
  const { name, bio, profileRing, profileBgGifts } = req.body || {};
  if (name) req.user.name = String(name).trim();
  if (typeof bio === 'string') req.user.bio = bio.trim();
  if (profileRing) req.user.profileRing = profileRing;
  if (Array.isArray(profileBgGifts)) req.user.profileBgGifts = profileBgGifts;
  saveDB();
  broadcastState();
  res.json({ user: publicUser(req.user) });
});

const userSockets = new Map();

io.on('connection', socket => {
  socket.emit('connected', { ok: true });

  socket.on('auth_socket', ({ token }) => {
    const uid = db.sessions[token];
    if (uid) {
      socket.userId = uid;
      userSockets.set(uid, socket.id);
    }
  });

  socket.on('call_offer', ({ toUserId, offer, isVideo }) => {
    if (!socket.userId) return;
    const caller = db.users.find(u => u.id === socket.userId);
    const targetSid = userSockets.get(toUserId);
    if (targetSid) {
      io.to(targetSid).emit('call_offer', {
        fromUserId: socket.userId,
        fromName: caller ? caller.name : 'Друг',
        offer,
        isVideo: !!isVideo
      });
    }
  });

  socket.on('call_answer', ({ toUserId, answer }) => {
    const targetSid = userSockets.get(toUserId);
    if (targetSid) io.to(targetSid).emit('call_answer', { fromUserId: socket.userId, answer });
  });

  socket.on('call_ice', ({ toUserId, candidate }) => {
    const targetSid = userSockets.get(toUserId);
    if (targetSid) io.to(targetSid).emit('call_ice', { fromUserId: socket.userId, candidate });
  });

  socket.on('call_end', ({ toUserId }) => {
    const targetSid = userSockets.get(toUserId);
    if (targetSid) io.to(targetSid).emit('call_end', { fromUserId: socket.userId });
  });

  socket.on('disconnect', () => {
    if (socket.userId && userSockets.get(socket.userId) === socket.id) {
      userSockets.delete(socket.userId);
    }
  });
});

server.listen(PORT, () => {
  console.log(`Миньончики server running on port ${PORT} (invite: ${INVITE_CODE})`);
});
