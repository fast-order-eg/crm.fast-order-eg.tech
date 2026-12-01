import express from 'express';
import session from 'express-session';
import Redis from 'ioredis';
import { restoreSessions, checkSocketHealth, checkSubscriptionExpiry, checkPauseTimer, checkInactivitySummary, checkNoActionCustomers, generateDailyKPI } from './controllers/botController.js';
import { restoreObserverSessions } from './services/businessObserverService.js';
import { generateDailyEvaluationsForDate } from './services/businessObserverEvaluationService.js';
import { checkScheduledFollowUps, checkPendingFollowUps } from './services/followUpService.js';
import cron from 'node-cron';
import { checkScheduledCampaigns } from './controllers/broadcastController.js';

// ... (code)

// ... (imports continued)

import passport from 'passport';
import flash from 'connect-flash';
import { createServer } from 'http';
import { Server } from 'socket.io';
import bodyParser from 'body-parser';
import path from 'path';
import { fileURLToPath } from 'url';
import dotenv from 'dotenv';
import rateLimit from 'express-rate-limit';


import sequelize from './config/database.js';
import passportConfig from './config/passport.js';
import User from './models/User.js';
import Message from './models/Message.js';
import Customer from './models/Customer.js';
import Conversation from './models/Conversation.js';
import Campaign from './models/Campaign.js';
import Instruction from './models/Instruction.js';
import MessengerPage from './models/MessengerPage.js';
import MessengerConversation from './models/MessengerConversation.js';
import SimulationMessage from './models/SimulationMessage.js';
import TeachMessage from './models/TeachMessage.js';
import Product from './models/Product.js';
import InteractiveButton from './models/InteractiveButton.js';
import ChangeLog from './models/ChangeLog.js';
import Notification from './models/Notification.js';
import SystemSettings from './models/SystemSettings.js';
import KPIRecord from './models/KPIRecord.js';
import FinancialTransaction from './models/FinancialTransaction.js';
import FollowUp from './models/FollowUp.js';
import PushSubscription from './models/PushSubscription.js';
import GroupReminder from './models/GroupReminder.js';
import { checkDueReminders } from './services/reminderService.js';
// Routes
import BusinessObserverMessage from './models/BusinessObserverMessage.js';
import BusinessObserverEmployee from './models/BusinessObserverEmployee.js';
import BusinessObserverGroup from './models/BusinessObserverGroup.js';
import businessObserverRoutes from './routes/businessObserver.js';
import authRoutes from './routes/auth.js';
import adminRoutes from './routes/admin.js';
import apiDashboardRoutes from './routes/api_dashboard.js';
import dashboardRoutes from './routes/dashboard.js';
import messengerRoutes from './routes/messenger.js';
import metaCloudRoutes from './routes/metaCloud.js';

dotenv.config();

// ====== منع وقوع السيرفر من Baileys أو أي unhandled errors ======
process.on('unhandledRejection', (reason, promise) => {
    console.error('⚠️ [Server] Unhandled Rejection (muted to prevent crash):', reason?.message || reason);
});

process.on('uncaughtException', (err) => {
    console.error('⚠️ [Server] Uncaught Exception (muted to prevent crash):', err?.message || err);
});

// ====== Graceful Shutdown (SIGTERM/SIGINT) ======
// PM2 restart/stop sends SIGINT -> close everything cleanly
async function gracefulShutdown(signal) {
    console.log('\n[Graceful Shutdown] Received ' + signal + '. Closing...');
    try {
        httpServer.close(() => console.log('[Graceful Shutdown] HTTP server closed.'));
        try {
            const { sessions } = await import('./controllers/botController.js');
            for (const [uid, sock] of sessions.entries()) {
                try { sock.end(undefined); } catch (_) {}
            }
            console.log('[Graceful Shutdown] Baileys sessions closed.');
        } catch (e) { console.error('[Graceful Shutdown] Baileys error:', e.message); }
        try {
            await sequelize.close();
            console.log('[Graceful Shutdown] DB pool closed.');
        } catch (e) { console.error('[Graceful Shutdown] DB error:', e.message); }
        try {
            if (typeof redisClient !== 'undefined' && redisClient) {
                redisClient.disconnect();
                console.log('[Graceful Shutdown] Redis client disconnected.');
            }
        } catch (_) {}
        setTimeout(() => process.exit(0), 1000);
    } catch (err) {
        console.error('[Graceful Shutdown] Error:', err);
        process.exit(1);
    }
}
process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
process.on('SIGINT',  () => gracefulShutdown('SIGINT'));




// Fix __dirname for ESM
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
app.set('trust proxy', 1);
const httpServer = createServer(app);
const io = new Server(httpServer, {
    cors: {
        origin: ["http://localhost:3000", "http://localhost:3001"], // Allow Next.js
        methods: ["GET", "POST"]
    }
});
app.set('io', io);

// CORS Middleware for Express
app.use((req, res, next) => {
    const origin = req.headers.origin;
    if (origin && (origin === 'http://localhost:3000' || origin === 'http://localhost:3001')) {
        res.header('Access-Control-Allow-Origin', origin);
    }
    res.header('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
    res.header('Access-Control-Allow-Headers', 'Content-Type, Authorization');
    res.header('Access-Control-Allow-Credentials', 'true');
    if (req.method === 'OPTIONS') {
        return res.sendStatus(200);
    }
    next();
});

// Make io accessible in routes
app.set('socketio', io);

// View Engine
app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, 'views'));
app.use(express.static(path.join(__dirname, 'public')));

// Global Rate limiter
const limiter = rateLimit({
    windowMs: 15 * 60 * 1000, // 15 minutes
    max: 200, // limit each IP to 200 requests per windowMs
    message: "Too many requests from this IP, please try again after 15 minutes",
    standardHeaders: true,
    legacyHeaders: false,
});
app.use(limiter);

// Parser
app.use(bodyParser.urlencoded({ extended: false }));
app.use(bodyParser.json());

// ====== Redis RAM Session Store (Persistent across server restarts & 100 Days validity) ======
const redisClient = new Redis({
    host: process.env.REDIS_HOST || '127.0.0.1',
    port: parseInt(process.env.REDIS_PORT || '6379', 10),
    password: process.env.REDIS_PASSWORD || undefined,
    retryStrategy: (times) => Math.min(times * 150, 3000),
    maxRetriesPerRequest: null,
    enableReadyCheck: true,
    lazyConnect: false
});

redisClient.on('connect', () => {
    console.log('⚡ [Redis Session] Connected to Redis RAM Store successfully! Sessions are persistent.');
});

redisClient.on('error', (err) => {
    console.error('⚠️ [Redis Session] Redis connection warning:', err.message);
});

// Custom IORedis Session Store (100% compatible with Redis 6.2+ without syntax errors)
class IORedisSessionStore extends session.Store {
    constructor({ client, prefix = 'crm_sess:', ttl = 8640000 }) {
        super();
        this.client = client;
        this.prefix = prefix;
        this.ttl = ttl;
    }
    async get(sid, fn = () => {}) {
        try {
            const data = await this.client.get(this.prefix + sid);
            if (!data) return fn(null, null);
            let result;
            try {
                result = JSON.parse(data);
            } catch (parseErr) {
                return fn(null, null);
            }
            return fn(null, result);
        } catch (e) {
            return fn(e);
        }
    }
    async set(sid, sess, fn = () => {}) {
        try {
            let ttl = this.ttl;
            if (sess && sess.cookie) {
                if (sess.cookie.originalMaxAge) {
                    ttl = Math.ceil(sess.cookie.originalMaxAge / 1000);
                } else if (sess.cookie.expires) {
                    ttl = Math.ceil((new Date(sess.cookie.expires).getTime() - Date.now()) / 1000);
                }
            }
            if (!ttl || ttl <= 0) ttl = this.ttl;
            await this.client.set(this.prefix + sid, JSON.stringify(sess), 'EX', ttl);
            return fn(null);
        } catch (e) {
            return fn(e);
        }
    }
    async touch(sid, sess, fn = () => {}) {
        try {
            let ttl = this.ttl;
            if (sess && sess.cookie) {
                if (sess.cookie.originalMaxAge) {
                    ttl = Math.ceil(sess.cookie.originalMaxAge / 1000);
                } else if (sess.cookie.expires) {
                    ttl = Math.ceil((new Date(sess.cookie.expires).getTime() - Date.now()) / 1000);
                }
            }
            if (!ttl || ttl <= 0) ttl = this.ttl;
            await this.client.expire(this.prefix + sid, ttl);
            return fn(null);
        } catch (e) {
            return fn(e);
        }
    }
    async destroy(sid, fn = () => {}) {
        try {
            await this.client.del(this.prefix + sid);
            return fn(null);
        } catch (e) {
            return fn(e);
        }
    }
}

const redisStore = new IORedisSessionStore({
    client: redisClient,
    prefix: 'crm_sess:',
    ttl: 100 * 24 * 60 * 60 // 100 Days in seconds
});

// Session (100 Days Persistence in RAM via Redis Store)
const sessionMiddleware = session({
    store: redisStore,
    secret: process.env.SESSION_SECRET || 'secret',
    resave: false,
    saveUninitialized: false,
    rolling: true, // Renews the 100-day countdown on each user interaction
    cookie: {
        maxAge: 100 * 24 * 60 * 60 * 1000, // 100 Days
        httpOnly: true,
        secure: false, // works seamlessly on reverse proxy / https
        sameSite: 'lax'
    }
});

app.use(sessionMiddleware);
io.engine.use(sessionMiddleware);

// Passport
passportConfig(passport);
app.use(passport.initialize());
app.use(passport.session());

// Flash
app.use(flash());

// Global Middleware for Views
app.use((req, res, next) => {
    res.locals.user = req.user || null;
    next();
});

// Routes
app.use('/', authRoutes);
app.use('/admin', adminRoutes);
app.use('/dashboard/business-observer', businessObserverRoutes);
app.use('/dashboard', dashboardRoutes);
app.use('/api/bot', apiDashboardRoutes);
app.use('/', messengerRoutes);
app.use('/', metaCloudRoutes); // Messenger Webhook + Dashboard routes

app.use((err, req, res, next) => {
    console.error('⚠️ [Server Error Handled]', err.stack);
    res.status(500).send('Something broke. System error.');
});


// Socket.io
io.on('connection', (socket) => {
    console.log('New client connected');

    // FIX: Server-side Room Authentication
    socket.on('join_room', (room) => {
        const roomMatch = String(room).match(/^user_(\d+)$/);
        if (!roomMatch) {
            console.warn('[Socket] Rejected invalid room join: ' + room);
            return;
        }
        const requestedUserId = roomMatch[1];
        const sess = socket.request && socket.request.session;
        const sessionUserId = sess && sess.passport && sess.passport.user
            ? String(sess.passport.user)
            : null;
        if (sessionUserId && sessionUserId !== requestedUserId) {
            console.warn('[Socket] Unauthorized room join blocked. Session=' + sessionUserId + ' Room=' + room);
            return;
        }
        socket.join(room);
        console.log('Client joined room: ' + room);
    });

    socket.on('disconnect', () => {
        console.log('Client disconnected');
    });
});

// Database & Start
const PORT = process.env.PORT || 3005;

// --- Scheduled Cron Jobs ---
// تشغيل التذكيرات في مسار مستقل تماماً لضمان عدم تأخرها بسبب أي مهام أخرى
cron.schedule('* * * * *', async () => {
    try {
        await checkDueReminders(io);
    } catch (e) {
        console.error('[Cron Error] checkDueReminders:', e.message);
    }
});

// Run bot cron jobs
let isBotCronRunning = false;
cron.schedule('* * * * *', async () => {
    if (isBotCronRunning) {
        console.log('⏳ [Cron] Previous minute cron is still running. Skipping tick to prevent overlap.');
        return;
    }
    isBotCronRunning = true;
    try {

        try {
            await checkScheduledFollowUps(io);
        } catch (e) {
            console.error('[Cron Error] checkScheduledFollowUps:', e.message);
        }

        try {
            await checkPendingFollowUps(io);
        } catch (e) {
            console.error('[Cron Error] checkPendingFollowUps:', e.message);
        }

        try {
            await checkNoActionCustomers(io);
        } catch (e) {
            console.error('[Cron Error] checkNoActionCustomers:', e.message);
        }

        try {
            await checkScheduledCampaigns(io);
        } catch (e) {
            console.error('[Cron Error] checkScheduledCampaigns:', e.message);
        }
    } finally {
        isBotCronRunning = false;
    }
});

// Run daily KPI report at midnight
cron.schedule('0 0 * * *', async () => {
    try {
        console.log('[Cron] Generating daily KPI report...');
        await generateDailyKPI();
    } catch (e) {
        console.error('[Cron Error] generateDailyKPI:', e.message);
    }
});

// Run daily Business Observer evaluation at 2:00 AM (end of company shift)
cron.schedule('0 2 * * *', async () => {
    try {
        console.log('🕵️‍♂️ [Cron] Generating daily Business Observer evaluation at 2:00 AM (Cairo)...');
        const yesterdayCairo = new Intl.DateTimeFormat('en-CA', {
            timeZone: 'Africa/Cairo',
            year: 'numeric',
            month: '2-digit',
            day: '2-digit'
        }).format(new Date(Date.now() - 24 * 60 * 60 * 1000));

        await generateDailyEvaluationsForDate(yesterdayCairo, 3);
        console.log('✅ [Cron] Daily evaluations generated successfully for date: ' + yesterdayCairo);
    } catch (e) {
        console.error('❌ [Cron Error] generateDailyEvaluationsForDate:', e.message);
    }
}, {
    timezone: 'Africa/Cairo'
});

// Database & Server
sequelize.sync().then(async () => {
    console.log('Database synced');
    try {
        await sequelize.query("ALTER TABLE customers ADD COLUMN IF NOT EXISTS notesUpdatedAt DATETIME NULL;").catch(async () => {
            await sequelize.query("ALTER TABLE customers ADD COLUMN notesUpdatedAt DATETIME NULL;").catch(() => {});
        });

        // Ensure commissionSystem & serviceId columns exist
        await sequelize.query("ALTER TABLE users ADD COLUMN IF NOT EXISTS commissionSystem VARCHAR(20) DEFAULT 'system1';").catch(async () => {
            await sequelize.query("ALTER TABLE users ADD COLUMN commissionSystem VARCHAR(20) DEFAULT 'system1';").catch(() => {});
        });
        await sequelize.query("ALTER TABLE commissions ADD COLUMN IF NOT EXISTS commissionSystem VARCHAR(20) DEFAULT 'system1';").catch(async () => {
            await sequelize.query("ALTER TABLE commissions ADD COLUMN commissionSystem VARCHAR(20) DEFAULT 'system1';").catch(() => {});
        });
        await sequelize.query("ALTER TABLE commissions ADD COLUMN IF NOT EXISTS serviceId INT NULL;").catch(async () => {
            await sequelize.query("ALTER TABLE commissions ADD COLUMN serviceId INT NULL;").catch(() => {});
        });
    } catch (e) {}

    // Create Super Admin if not exists
    const adminExists = await User.findOne({ where: { role: 'super_admin' } });
    if (!adminExists) {
        const adminUser = await User.create({
            username: 'admin',
            password: 'admin123', // Change this!
            role: 'super_admin'
        });
        console.log('Super Admin created: admin / admin123');
        try {
            const { seedDefaults } = await import('./services/settingsService.js');
            await seedDefaults(adminUser.id);
            console.log(`[Settings] Default settings seeded for admin ${adminUser.id}`);
        } catch (seedErr) {
            console.error('Error seeding default settings:', seedErr);
        }
    } else {
        try {
            const { seedDefaults } = await import('./services/settingsService.js');
            await seedDefaults(adminExists.id);
            console.log(`[Settings] Default settings verified for admin ${adminExists.id}`);
        } catch (seedErr) {
            console.error('Error seeding default settings:', seedErr);
        }
    }

    httpServer.listen(PORT, () => {
        console.log(`🚀 [V6_SIGNATURE] Server running on http://localhost:${PORT}`);
        // ⚠️ تم التفعيل بناءً على طلبك لتعمل على السيرفر (ممكن توقفها محلياً لو بتعمل تيست)
        restoreSessions(io);
        restoreObserverSessions(io);

        // Initial Checks
        checkSubscriptionExpiry(io);
        checkPauseTimer(io);

        // Schedule Checks every 1 hour (Subscription)
        setInterval(() => {
            checkSubscriptionExpiry(io);
        }, 60 * 60 * 1000);

        // Schedule Checks every 1 minute (Pause Timer)
        setInterval(() => {
            checkPauseTimer(io);
        }, 60 * 1000);

        // Schedule Inactivity Summary every 1 minute
        setInterval(() => {
            checkInactivitySummary();
        }, 60 * 1000);

        // Auto-Healing Socket Health Check every 2 minutes (24/7 Stability)
        setInterval(() => {
            checkSocketHealth(io);
        }, 2 * 60 * 1000);
    });
}).catch(err => {
    console.error('Database connection failed:', err);
});
