import express from 'express';
import cors from 'cors';
import dotenv from 'dotenv';
import qrcode from 'qrcode';
import { connectToWhatsApp, getSession, disconnectWhatsApp } from './baileys';
import { upsertChat, insertMessage } from './db';
import fs from 'fs';
import path from 'path';

dotenv.config();

const app = express();
app.use(cors());
app.use(express.json({ limit: '10mb' }));

// Optionally restore sessions on boot if you scan the directory for auth_info_baileys_*
const rootDir = process.cwd();
const files = fs.readdirSync(rootDir);
files.forEach(file => {
    if (file.startsWith('auth_info_baileys_')) {
        const orgId = file.replace('auth_info_baileys_', '');
        connectToWhatsApp(orgId);
    }
});

app.get('/api/status', (req, res) => {
    const orgId = req.query.org_id as string;
    if (!orgId) return res.status(400).json({ error: 'org_id is required' });
    
    const session = getSession(orgId);
    if (!session) {
        return res.json({ status: 'close', qr: null });
    }
    res.json({ status: session.connectionStatus, qr: session.currentQR });
});

app.get('/api/qr', async (req, res) => {
    const orgId = req.query.org_id as string;
    if (!orgId) return res.status(400).json({ error: 'org_id is required' });

    let session = getSession(orgId);
    if (!session || session.connectionStatus === 'close') {
        session = await connectToWhatsApp(orgId);
    }

    if (session.connectionStatus === 'open') {
        return res.json({ status: 'connected' });
    }
    
    if (session.currentQR) {
        try {
            const dataUrl = await qrcode.toDataURL(session.currentQR);
            return res.json({ status: 'qr', qr: dataUrl, raw: session.currentQR });
        } catch (e) {
            return res.status(500).json({ error: 'Failed to generate QR' });
        }
    }
    res.json({ status: session.connectionStatus });
});

app.post('/api/logout', async (req, res) => {
    const { org_id } = req.body;
    if (!org_id) return res.status(400).json({ error: 'org_id is required' });
    
    await disconnectWhatsApp(org_id);
    return res.json({ success: true, message: 'Logged out successfully' });
});

app.post('/api/message/send', async (req, res) => {
    const { phone, text, org_id } = req.body;
    
    if (!phone || !text || !org_id) {
        return res.status(400).json({ error: 'Phone, text, and org_id are required' });
    }

    const session = getSession(org_id);

    if (!session || !session.sock || session.connectionStatus !== 'open') {
        return res.status(503).json({ error: 'WhatsApp is not connected' });
    }

    const cleanPhone = phone.replace(/\D/g, '');
    const jid = `${cleanPhone}@s.whatsapp.net`;

    try {
        const result = await session.sock.onWhatsApp(jid);
        if (!result || !result[0]?.exists) {
            return res.status(400).json({ error: 'Phone number not registered on WhatsApp' });
        }

        const sentMsg = await session.sock.sendMessage(jid, { text });
        
        // Register LID mapping if available
        const { registerLidMapping } = await import('./baileys');
        if (sentMsg?.key?.remoteJid && sentMsg.key.remoteJid.endsWith('@lid')) {
            const lid = sentMsg.key.remoteJid.split('@')[0];
            registerLidMapping(org_id, lid, cleanPhone);
        }

        // Save to DB
        const msgId = sentMsg?.key.id || '';
        const chatId = await upsertChat(cleanPhone, text, org_id);
        if (chatId) {
            await insertMessage(chatId, cleanPhone, 'outgoing', text, msgId, org_id);
        }

        return res.json({ success: true, messageId: msgId });
    } catch (e: any) {
        console.error("Error sending message:", e);
        return res.status(500).json({ error: e.message || 'Failed to send message' });
    }
});

const PORT = process.env.PORT || 3010;
app.listen(PORT, () => {
    console.log(`WhatsApp Service running on port ${PORT}`);
});
