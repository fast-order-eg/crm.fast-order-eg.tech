
import express from 'express';
import fs from 'fs';
import path from 'path';
import { startSession, stopSession, logoutSession, getStatus, getGroups, sessions } from '../controllers/botController.js';
import { observerSessions } from '../services/businessObserverService.js';

const router = express.Router();

// Middleware to simulate authentication via userId passed in body/query
// In a real production app, this should be secured with a generated API Key or JWT.
// For this local MVP, we added a robust check.

const requireAuth = (req, res, next) => {
    const apiKey = req.headers['x-api-key'] || req.query.api_key;
    
    // 1. Check API Key
    if (process.env.INTERNAL_API_KEY && apiKey === process.env.INTERNAL_API_KEY) {
        return next();
    }
    
    // 2. Check Session
    if (req.isAuthenticated()) {
        const targetUserId = req.body.userId || req.params.userId;
        if (req.user.id == targetUserId || req.user.role === 'super_admin') {
            return next();
        }
    }
    
    res.status(401).json({ error: 'Unauthorized: Invalid API Key or Session' });
};

router.use(requireAuth);

router.get('/status/:userId', async (req, res) => {
    try {
        const { userId } = req.params;
        const statusResult = await getStatus(userId);
        res.json(statusResult);
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: 'Failed to fetch status' });
    }
});

router.post('/start', async (req, res) => {
    try {
        const { userId } = req.body;
        const io = req.app.get('socketio');
        const result = await startSession(userId, io);
        res.json(result);
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: 'Failed to start bot' });
    }
});

router.post('/pair', async (req, res) => {
    try {
        const { userId, phoneNumber } = req.body;
        const io = req.app.get('socketio');
        const result = await startSession(userId, io, phoneNumber);
        res.json(result);
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: 'Failed to pair bot' });
    }
});

router.post('/stop', async (req, res) => {
    try {
        const { userId } = req.body;
        const io = req.app.get('socketio');
        const result = await stopSession(userId, io);
        res.json(result);
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: 'Failed to stop bot' });
    }
});

router.post('/logout', async (req, res) => {
    try {
        const { userId } = req.body;
        const io = req.app.get('socketio');
        const result = await logoutSession(userId, io);
        res.json(result);
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: 'Failed to logout bot' });
    }
});

router.post('/send-group-message', async (req, res) => {
    try {
        const { userId = 3, groupJid, text } = req.body || {};
        if (!groupJid || !text) {
            return res.status(400).json({ success: false, error: 'groupJid and text are required' });
        }
        let sock = sessions.get(parseInt(userId, 10)) || sessions.get(String(userId)) || sessions.get(3);
        if (!sock || !sock.user) {
            for (const [, sVal] of sessions.entries()) {
                if (sVal && sVal.user) {
                    sock = sVal;
                    break;
                }
            }
        }
        if (!sock || !sock.user) {
            return res.status(503).json({ success: false, error: 'No active WhatsApp session' });
        }
        const sent = await sock.sendMessage(groupJid, { text });
        return res.json({ success: true, messageId: sent?.key?.id || null });
    } catch (err) {
        console.error('Error sending group message via API:', err);
        return res.status(500).json({ success: false, error: err.message });
    }
});

router.post('/send-group-document', async (req, res) => {
    try {
        const {
            userId = 3,
            groupJid = '201113324867-1512905469@g.us', // افتراضياً جروب Wiki
            filePath,
            fileName,
            caption = '',
            mimetype = 'video/mp4',
            fromAccount = 'auto',
            deleteAfterSend = false
        } = req.body || {};

        if (!filePath) {
            return res.status(400).json({ success: false, error: 'filePath is required' });
        }

        const resolvedPath = path.isAbsolute(filePath) ? filePath : path.join(process.cwd(), filePath);
        if (!fs.existsSync(resolvedPath)) {
            return res.status(404).json({ success: false, error: `File not found on server at: ${resolvedPath}` });
        }

        // اختيار جلسة الواتساب المناسبة للإرسال (الأولوية لحساب المراقب راضي ثم البوت)
        let sock = null;
        const obsSession = observerSessions.get(parseInt(userId, 10)) || observerSessions.get(String(userId)) || observerSessions.get(3);
        const botSession = sessions.get(parseInt(userId, 10)) || sessions.get(String(userId)) || sessions.get(3);

        if (fromAccount === 'observer' && obsSession?.sock?.user) {
            sock = obsSession.sock;
        } else if (fromAccount === 'bot' && botSession?.user) {
            sock = botSession;
        } else {
            // auto: نفضل حساب المراقب (المهندس راضي) إن كان متصلاً لأنه موجود في كل الجروبات
            if (obsSession?.sock?.user) {
                sock = obsSession.sock;
            } else if (botSession?.user) {
                sock = botSession;
            } else {
                for (const [, sVal] of sessions.entries()) {
                    if (sVal && sVal.user) {
                        sock = sVal;
                        break;
                    }
                }
            }
        }

        if (!sock || !sock.user) {
            return res.status(503).json({ success: false, error: 'No active WhatsApp session found to send document' });
        }

        console.log(`📤 [API Dashboard] Sending document to ${groupJid} from ${sock.user?.id || 'unknown'}...`);

        const sent = await sock.sendMessage(groupJid, {
            document: fs.readFileSync(resolvedPath),
            mimetype: mimetype || 'video/mp4',
            fileName: fileName || path.basename(resolvedPath),
            caption: caption || ''
        });

        if (deleteAfterSend) {
            try { fs.unlinkSync(resolvedPath); } catch (_) {}
        }

        return res.json({
            success: true,
            messageId: sent?.key?.id || null,
            senderJid: sock.user?.id || null
        });
    } catch (err) {
        console.error('❌ Error sending group document via API:', err);
        return res.status(500).json({ success: false, error: err.message });
    }
});

export default router;
