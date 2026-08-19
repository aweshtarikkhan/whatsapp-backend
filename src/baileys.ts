import makeWASocket, { useMultiFileAuthState, DisconnectReason, fetchLatestBaileysVersion, Browsers, isJidGroup, isJidStatusBroadcast, isJidNewsletter } from '@whiskeysockets/baileys';
import { Boom } from '@hapi/boom';
import pino from 'pino';
import { upsertChat, insertMessage } from './db';
import fs from 'fs';
import path from 'path';

const logger = pino({ level: 'silent' });

export interface Session {
    sock: ReturnType<typeof makeWASocket> | null;
    currentQR: string | null;
    connectionStatus: 'connecting' | 'open' | 'close';
    lidToPhone: Map<string, string>;
}

const sessions = new Map<string, Session>();

export function getSession(orgId: string): Session | undefined {
    return sessions.get(orgId);
}

export async function disconnectWhatsApp(orgId: string) {
    const session = sessions.get(orgId);
    if (session?.sock) {
        session.sock.logout();
        session.sock.end(undefined);
    }
    sessions.delete(orgId);
    
    // Clean up folder
    const folder = `auth_info_baileys_${orgId}`;
    try {
        if (fs.existsSync(folder)) {
            fs.rmSync(folder, { recursive: true, force: true });
        }
    } catch (e) {
        console.error(`Failed to delete auth folder for ${orgId}:`, e);
    }
}

export async function connectToWhatsApp(orgId: string) {
    if (sessions.has(orgId)) {
        const existing = sessions.get(orgId)!;
        if (existing.connectionStatus === 'open' || existing.connectionStatus === 'connecting') {
            return existing;
        }
    }

    const session: Session = {
        sock: null,
        currentQR: null,
        connectionStatus: 'connecting',
        lidToPhone: new Map()
    };
    sessions.set(orgId, session);

    const { state, saveCreds } = await useMultiFileAuthState(`auth_info_baileys_${orgId}`);
    const { version } = await fetchLatestBaileysVersion();

    const sock = makeWASocket({
        version,
        logger,
        printQRInTerminal: true,
        auth: state,
        browser: Browsers.macOS('Desktop'),
        syncFullHistory: false,
    });
    session.sock = sock;

    sock.ev.on('creds.update', saveCreds);

    sock.ev.on('connection.update', (update) => {
        const { connection, lastDisconnect, qr } = update;

        if (qr) {
            session.currentQR = qr;
        }

        if (connection === 'close') {
            session.connectionStatus = 'close';
            const shouldReconnect = (lastDisconnect?.error as Boom)?.output?.statusCode !== DisconnectReason.loggedOut;
            console.log(`[${orgId}] connection closed due to `, lastDisconnect?.error, ', reconnecting ', shouldReconnect);
            if (shouldReconnect) {
                connectToWhatsApp(orgId);
            } else {
                console.log(`[${orgId}] Logged out. Automatically cleaning up.`);
                disconnectWhatsApp(orgId);
            }
        } else if (connection === 'open') {
            console.log(`[${orgId}] opened connection`);
            session.connectionStatus = 'open';
            session.currentQR = null;
        } else if (connection === 'connecting') {
            session.connectionStatus = 'connecting';
        }
    });

    sock.ev.on('contacts.upsert', (contacts) => {
        for (const contact of contacts) {
            if (contact.id && contact.lid) {
                const phone = contact.id.split('@')[0];
                const lid = contact.lid.split('@')[0];
                session.lidToPhone.set(lid, phone);
            }
        }
    });

    sock.ev.on('contacts.update', (contacts) => {
        for (const contact of contacts) {
            if (contact.id && (contact as any).lid) {
                const phone = contact.id.split('@')[0];
                const lid = (contact as any).lid.split('@')[0];
                session.lidToPhone.set(lid, phone);
            }
        }
    });

    sock.ev.on('messages.upsert', async (m) => {
        if (m.type !== 'notify') return;

        for (const msg of m.messages) {
            if (!msg.message) continue;
            
            const jid = msg.key.remoteJid;
            if (!jid || isJidGroup(jid) || isJidStatusBroadcast(jid) || isJidNewsletter(jid)) continue;

            const fromMe = msg.key.fromMe;
            let phone: string;

            if (jid.endsWith('@lid')) {
                if (fromMe) continue;
                
                const lidNumber = jid.split('@')[0];
                const resolved = session.lidToPhone.get(lidNumber);
                const altJid = (msg.key as any).remoteJidAlt;
                
                if (resolved) {
                    phone = resolved;
                } else if (altJid && altJid.includes('@s.whatsapp.net')) {
                    phone = altJid.split('@')[0];
                    session.lidToPhone.set(lidNumber, phone);
                } else {
                    const participant = msg.key.participant;
                    if (participant && participant.includes('@s.whatsapp.net')) {
                        phone = participant.split('@')[0];
                        session.lidToPhone.set(lidNumber, phone);
                    } else {
                        phone = lidNumber;
                    }
                }
            } else {
                phone = jid.split('@')[0];
            }

            const text = msg.message?.conversation || msg.message?.extendedTextMessage?.text || '';
            const msgId = msg.key.id || '';
            const contactName = msg.pushName || undefined;

            if (text) {
                const direction = fromMe ? 'outgoing' : 'incoming';
                console.log(`[${orgId}] [${direction}] ${phone}: ${text}`);

                const chatId = await upsertChat(phone, text, orgId, contactName);
                if (chatId) {
                    await insertMessage(chatId, phone, direction, text, msgId, orgId);
                }
            }
        }
    });
    
    return session;
}

export function registerLidMapping(orgId: string, lid: string, phone: string) {
    const session = sessions.get(orgId);
    if (session) {
        session.lidToPhone.set(lid, phone);
    }
}
