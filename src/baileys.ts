import makeWASocket, { useMultiFileAuthState, DisconnectReason, fetchLatestBaileysVersion, Browsers, isJidGroup, isJidStatusBroadcast, isJidNewsletter } from '@whiskeysockets/baileys';
import { Boom } from '@hapi/boom';
import pino from 'pino';
import { upsertChat, insertMessage } from './db';

const logger = pino({ level: 'silent' });
let sock: ReturnType<typeof makeWASocket> | null = null;
let currentQR: string | null = null;
let connectionStatus: 'connecting' | 'open' | 'close' = 'close';

// Map LID -> real phone number
const lidToPhone: Map<string, string> = new Map();

export async function connectToWhatsApp() {
    const { state, saveCreds } = await useMultiFileAuthState('auth_info_baileys');
    const { version } = await fetchLatestBaileysVersion();

    sock = makeWASocket({
        version,
        logger,
        printQRInTerminal: true,
        auth: state,
        browser: Browsers.macOS('Desktop'),
        syncFullHistory: false,
    });

    sock.ev.on('creds.update', saveCreds);

    sock.ev.on('connection.update', (update) => {
        const { connection, lastDisconnect, qr } = update;

        if (qr) {
            currentQR = qr;
        }

        if (connection === 'close') {
            connectionStatus = 'close';
            const shouldReconnect = (lastDisconnect?.error as Boom)?.output?.statusCode !== DisconnectReason.loggedOut;
            console.log('connection closed due to ', lastDisconnect?.error, ', reconnecting ', shouldReconnect);
            if (shouldReconnect) {
                connectToWhatsApp();
            } else {
                console.log('Logged out. Please delete auth_info_baileys folder and restart.');
                currentQR = null;
            }
        } else if (connection === 'open') {
            console.log('opened connection');
            connectionStatus = 'open';
            currentQR = null;
        } else if (connection === 'connecting') {
            connectionStatus = 'connecting';
        }
    });

    // Build LID -> phone mapping from contacts
    sock.ev.on('contacts.upsert', (contacts) => {
        for (const contact of contacts) {
            if (contact.id && contact.lid) {
                const phone = contact.id.split('@')[0];
                const lid = contact.lid.split('@')[0];
                lidToPhone.set(lid, phone);
                console.log(`[LID-MAP] ${lid} -> ${phone}`);
            }
        }
    });

    sock.ev.on('contacts.update', (contacts) => {
        for (const contact of contacts) {
            if (contact.id && (contact as any).lid) {
                const phone = contact.id.split('@')[0];
                const lid = (contact as any).lid.split('@')[0];
                lidToPhone.set(lid, phone);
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
                // Skip outgoing LID messages (duplicates)
                if (fromMe) continue;
                
                const lidNumber = jid.split('@')[0];
                const resolved = lidToPhone.get(lidNumber);
                const altJid = (msg.key as any).remoteJidAlt;
                
                if (resolved) {
                    phone = resolved;
                } else if (altJid && altJid.includes('@s.whatsapp.net')) {
                    // Use the alternative JID which has the real phone number
                    phone = altJid.split('@')[0];
                    lidToPhone.set(lidNumber, phone);
                } else {
                    // Try participant field
                    const participant = msg.key.participant;
                    if (participant && participant.includes('@s.whatsapp.net')) {
                        phone = participant.split('@')[0];
                        lidToPhone.set(lidNumber, phone);
                    } else {
                        // Use LID number as fallback so messages are not lost
                        phone = lidNumber;
                        console.log(`[LID-UNRESOLVED] Using LID as phone: ${lidNumber}`);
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
                console.log(`[${direction}] ${phone}: ${text}`);

                const chatId = await upsertChat(phone, text, null, contactName);
                if (chatId) {
                    await insertMessage(chatId, phone, direction, text, msgId);
                }
            }
        }
    });
}

export function getSocket() {
    return sock;
}

export function getStatus() {
    return {
        status: connectionStatus,
        qr: currentQR
    };
}

export function registerLidMapping(lid: string, phone: string) {
    lidToPhone.set(lid, phone);
    console.log(`[LID-MANUAL-MAP] ${lid} -> ${phone}`);
}
