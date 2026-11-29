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
app.use(express.json({ limit: '10mb' }));
app.use('/uploads', express.static(UPLOADS_DIR));

// Also serve the web client if present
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
    } catch (e) {
      console.error('Failed to read DB, creating fresh store:', e);
    }
  }
  return {
    users: [],
    sessions: {},
    chats: [
      {
        id: 'c_main',
        type: 'group',
        title: 'Наш главный круг',
        description: 'Закрытый чат нашей компании друзей: переписки, кружки, звёзды и редкие подарки.',
        color: 'from-sky-500 to-indigo-600',
        pinned: 'Добро пожаловать в «Миньончики»! Максимум 30 друзей.',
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
  if (!userId) return res.status(401).json({ error: 'Требуется авторизация' });
  const user = db.users.find(u => u.id === userId);
  if (!user) return res.status(401).json({ error: 'Пользователь не найден' });
  req.user = user;
  next();
}

function publicUser(u) {
  const { passwordHash, ...rest } = u;
  return rest;
}

function broadcastState() {
  io.emit('state_sync', {
    users: db.users.map(publicUser),
    chats: db.chats,
    giftStock: db.giftStock
  });
}

// Health check
app.get('/api/health', (_, res) => {
  res.json({ ok: true, users: db.users.length, maxUsers: MAX_USERS });
});

// Register (invite-only, max 30 users, equal rights, 0 stars start)
app.post('/api/auth/register', (req, res) => {
  const { name, handle, password, inviteCode } = req.body || {};
  if (String(inviteCode || '').trim() !== INVITE_CODE) {
    return res.status(403).json({ error: 'Неверный инвайт-код' });
  }
  if (db.users.length >= MAX_USERS) {
    return res.status(403).json({ error: `Лимит ${MAX_USERS} участников уже достигнут` });
  }
  const cleanHandle = '@' + String(handle || name || '').toLowerCase().replace(/[^a-zа-яё0-9_]/gi, '');
  if (!name || cleanHandle.length < 2 || !password) {
    return res.status(400).json({ error: 'Заполните имя, ник и пароль' });
  }
  if (db.users.some(u => u.handle === cleanHandle)) {
    return res.status(409).json({ error: 'Такой ник уже занят' });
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
    handle: cleanHandle,
    passwordHash: hashPass(password),
    bio: 'Участник круга «Миньончики»',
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

// Login
app.post('/api/auth/login', (req, res) => {
  const { handle, password } = req.body || {};
  const cleanHandle = handle.startsWith('@') ? handle.toLowerCase() : '@' + String(handle || '').toLowerCase();
  const user = db.users.find(u => u.handle === cleanHandle && u.passwordHash === hashPass(password));
  if (!user) return res.status(401).json({ error: 'Неверный ник или пароль' });

  user.online = true;
  const token = crypto.randomBytes(24).toString('hex');
  db.sessions[token] = user.id;
  saveDB();
  broadcastState();

  res.json({ token, user: publicUser(user) });
});

// Get full state
app.get('/api/state', authMiddleware, (req, res) => {
  res.json({
    me: publicUser(req.user),
    users: db.users.map(publicUser),
    chats: db.chats,
    giftStock: db.giftStock,
    starHistory: db.starHistory.slice(0, 30)
  });
});

// Send text message (and secret command "иди на хуй" -> +15,000,000 stars)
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
    chat.yolkaStreak = Math.min(5000, (chat.yolkaStreak || 0) + 1);
  }

  const msg = {
    id: 'm_' + Date.now(),
    senderId: req.user.id,
    type: 'text',
    text: clean,
    replyTo: replyTo || null,
    time: new Date().toTimeString().slice(0, 5),
    reactions: {}
  };
  chat.messages.push(msg);
  saveDB();
  broadcastState();
  res.json({ message: msg });
});

// Upload Video Circle
app.post('/api/upload-circle', authMiddleware, upload.single('video'), (req, res) => {
  const { chatId, duration } = req.body || {};
  const chat = db.chats.find(c => c.id === chatId);
  if (!chat) return res.status(404).json({ error: 'Чат не найден' });

  const videoUrl = req.file ? `/uploads/${req.file.filename}` : null;
  if (chat.type === 'dm') {
    chat.yolkaStreak = Math.min(5000, (chat.yolkaStreak || 0) + 1);
  }

  const msg = {
    id: 'm_' + Date.now(),
    senderId: req.user.id,
    type: 'circle',
    duration: duration || '0:05',
    videoUrl,
    time: new Date().toTimeString().slice(0, 5),
    reactions: {}
  };
  chat.messages.push(msg);
  saveDB();
  broadcastState();
  res.json({ message: msg });
});

// Start or open DM with a friend
app.post('/api/chats/dm', authMiddleware, (req, res) => {
  const { peerId } = req.body || {};
  const peer = db.users.find(u => u.id === peerId);
  if (!peer) return res.status(404).json({ error: 'Пользователь не найден' });

  let dm = db.chats.find(c =>
    c.type === 'dm' &&
    Array.isArray(c.participants) &&
    c.participants.includes(req.user.id) &&
    c.participants.includes(peerId)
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

// Update Yolka decorations
app.post('/api/yolka/decor', authMiddleware, (req, res) => {
  const { chatId, yolkaDecor } = req.body || {};
  const chat = db.chats.find(c => c.id === chatId && c.type === 'dm');
  if (!chat) return res.status(404).json({ error: 'Личный чат не найден' });
  chat.yolkaDecor = yolkaDecor;
  saveDB();
  broadcastState();
  res.json({ ok: true });
});

// Update profile & appearance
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

io.on('connection', socket => {
  socket.emit('connected', { ok: true });
});

server.listen(PORT, () => {
  console.log(`Миньончики server running on port ${PORT} (invite: ${INVITE_CODE})`);
});
