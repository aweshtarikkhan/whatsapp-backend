import express from 'express';
import cors from 'cors';
import dotenv from 'dotenv';
import qrcode from 'qrcode';
import { connectToWhatsApp, getSession, disconnectWhatsApp } from './baileys';
import { upsertChat, insertMessage, supabase } from './db';
import fs from 'fs';
import path from 'path';
import { Pool } from 'pg';
import { S3Client, PutObjectCommand } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';

dotenv.config();

const rawDbUrl = process.env.DATABASE_URL || 'postgresql://postgres:24d99adf7403abceaa90552612fb5abeb60198eb7e52385d@localhost:5432/postgres';
const dbUrl = rawDbUrl.replace(/\?sslmode=[^&]+/, '').replace(/&sslmode=[^&]+/, '');

const pgPool = new Pool({
  connectionString: dbUrl,
  ssl: false
});

async function getOrgEmailSettings(orgId?: string | null) {
  if (!orgId) return null;
  try {
    const res = await pgPool.query('SELECT * FROM organization_email_settings WHERE org_id = $1 LIMIT 1', [orgId]);
    return res.rows[0] || null;
  } catch (e) {
    console.error('Error fetching org email settings from PG:', e);
    return null;
  }
}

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

// Email Dispatcher (AWS SES / Custom SMTP)
app.post('/api/email/send', async (req, res) => {
    const { orgId, to, subject, html, text, attachments, fromEmail: reqFromEmail, fromName: reqFromName } = req.body || {};
    if (!to || !subject || !html) {
        return res.status(400).json({ error: 'Missing required parameters (to, subject, html)' });
    }

    try {
        const nodemailer = (await import('nodemailer')).default;
        
        // Fetch org settings directly from PostgreSQL
        const settings = await getOrgEmailSettings(orgId);

        let fromName = reqFromName || settings?.from_name || 'Assay Biz';
        let fromEmail = reqFromEmail || settings?.from_email;

        // Ensure we never send from old satahinvoice.com domain
        if (!fromEmail || fromEmail.includes('satahinvoice.com') || fromEmail.startsWith('AKIA')) {
            fromEmail = 'no-reply@aassaybiz.com';
        }

        if (settings?.provider_type === 'resend_domain' && settings?.domain_name && settings?.domain_status === 'verified') {
            fromEmail = `no-reply@${settings.domain_name.toLowerCase().trim()}`;
        }

        let smtpHost = process.env.SES_SMTP_HOST || 'email-smtp.ap-south-1.amazonaws.com';
        let smtpPort = parseInt(process.env.SES_SMTP_PORT || '587');
        let smtpUser = process.env.SES_SMTP_USER || '';
        let smtpPass = process.env.SES_SMTP_PASS || '';
        let smtpSecure = false;

        if (settings?.provider_type === 'smtp' || settings?.provider_type === 'gmail') {
            if (settings.smtp_host && settings.smtp_user && settings.smtp_pass) {
                smtpHost = settings.smtp_host;
                smtpPort = settings.smtp_port || 587;
                smtpUser = settings.smtp_user;
                smtpPass = settings.smtp_pass;
                smtpSecure = settings.smtp_secure || false;
            }
        }

        const transporter = nodemailer.createTransport({
            host: smtpHost,
            port: smtpPort,
            secure: smtpSecure,
            auth: {
                user: smtpUser,
                pass: smtpPass,
            },
        });

        const toArray = Array.isArray(to) ? to : [to];
        const mailOptions: any = {
            from: `"${fromName}" <${fromEmail}>`,
            to: toArray.join(', '),
            subject,
            html,
            text: text || 'Please view HTML version',
        };

        if (attachments && attachments.length > 0) {
            mailOptions.attachments = attachments.map((a: any) => {
                try {
                    return {
                        filename: a.filename,
                        content: Buffer.from(a.content, 'base64'),
                        contentType: a.content_type || 'application/pdf',
                    };
                } catch {
                    return {
                        filename: a.filename,
                        content: a.content,
                        encoding: 'base64',
                        contentType: a.content_type || 'application/pdf',
                    };
                }
            });
        }

        const info = await transporter.sendMail(mailOptions);
        console.log(`Email sent successfully from <${fromEmail}>:`, info.messageId);
        return res.json({ success: true, messageId: info.messageId, fromEmail, fromName });
    } catch (e: any) {
        console.error('Error dispatching email:', e);
        return res.status(500).json({ error: e.message || 'Failed to dispatch email' });
    }
});

// AWS SES Domain Verification & DKIM Management
const AWS_SES_REGION = process.env.AWS_REGION || "ap-south-1";
const AWS_ACCESS_KEY_ID = process.env.AWS_ACCESS_KEY_ID || "";
const AWS_SECRET_ACCESS_KEY = process.env.AWS_SECRET_ACCESS_KEY || "";

app.post('/api/domain/register', async (req, res) => {
    const { domainName, orgId } = req.body;
    if (!domainName || !orgId) {
        return res.status(400).json({ error: 'domainName and orgId are required' });
    }

    try {
        const { SESClient, VerifyDomainIdentityCommand, VerifyDomainDkimCommand } = await import('@aws-sdk/client-ses');
        const ses = new SESClient({
            region: AWS_SES_REGION,
            credentials: {
                accessKeyId: AWS_ACCESS_KEY_ID,
                secretAccessKey: AWS_SECRET_ACCESS_KEY,
            }
        });

        const cleanDomain = domainName.trim().toLowerCase();

        // 1. Verify Domain Identity (Generates TXT verification token)
        const idRes = await ses.send(new VerifyDomainIdentityCommand({ Domain: cleanDomain }));
        const verificationToken = idRes.VerificationToken;

        // 2. Generate DKIM Tokens (Generates 3 CNAME records)
        const dkimRes = await ses.send(new VerifyDomainDkimCommand({ Domain: cleanDomain }));
        const dkimTokens = dkimRes.DkimTokens || [];

        // Build DNS records table formatted for user UI
        const dnsRecords = [
            {
                type: "TXT",
                record: "Verification Token",
                name: `_amazonses.${cleanDomain}`,
                value: verificationToken,
                ttl: "Auto",
                status: "pending"
            },
            ...dkimTokens.map((token, i) => ({
                type: "CNAME",
                record: `DKIM ${i + 1}`,
                name: `${token}._domainkey.${cleanDomain}`,
                value: `${token}.dkim.amazonses.com`,
                ttl: "Auto",
                status: "pending"
            }))
        ];

        // Save into DB for this organization directly using pgPool
        await pgPool.query(`
            INSERT INTO organization_email_settings (
                org_id, provider_type, domain_name, resend_domain_id, dns_records, domain_status, from_email, updated_at
            ) VALUES (
                $1, 'resend_domain', $2, $2, $3::jsonb, 'pending', $4, NOW()
            )
            ON CONFLICT (org_id) DO UPDATE SET
                provider_type = 'resend_domain',
                domain_name = $2,
                resend_domain_id = $2,
                dns_records = $3::jsonb,
                domain_status = 'pending',
                from_email = $4,
                updated_at = NOW()
        `, [orgId, cleanDomain, JSON.stringify(dnsRecords), `no-reply@${cleanDomain}`]);

        return res.json({
            success: true,
            status: 'pending',
            data: {
                id: cleanDomain,
                name: cleanDomain,
                status: 'pending',
                records: dnsRecords
            }
        });
    } catch (e: any) {
        console.error('Error registering domain in SES:', e);
        return res.status(500).json({ error: e.message || 'Failed to register domain in AWS SES' });
    }
});

app.post('/api/domain/verify', async (req, res) => {
    const { domainName, orgId } = req.body;
    if (!domainName || !orgId) {
        return res.status(400).json({ error: 'domainName and orgId are required' });
    }

    try {
        const { SESClient, GetIdentityVerificationAttributesCommand, GetIdentityDkimAttributesCommand } = await import('@aws-sdk/client-ses');
        const ses = new SESClient({
            region: AWS_SES_REGION,
            credentials: {
                accessKeyId: AWS_ACCESS_KEY_ID,
                secretAccessKey: AWS_SECRET_ACCESS_KEY,
            }
        });

        const cleanDomain = domainName.trim().toLowerCase();

        // Check Verification Status
        const verAttrs = await ses.send(new GetIdentityVerificationAttributesCommand({
            Identities: [cleanDomain]
        }));
        const dkimAttrs = await ses.send(new GetIdentityDkimAttributesCommand({
            Identities: [cleanDomain]
        }));

        const idStatus = verAttrs.VerificationAttributes?.[cleanDomain]?.VerificationStatus || 'Pending';
        const dkimStatus = dkimAttrs.DkimAttributes?.[cleanDomain]?.DkimVerificationStatus || 'Pending';

        const isVerified = (idStatus === 'Success' && dkimStatus === 'Success');
        const status = isVerified ? 'verified' : (idStatus === 'Failed' || dkimStatus === 'Failed' ? 'failed' : 'pending');

        // Fetch existing records from PostgreSQL directly
        const currentRes = await pgPool.query('SELECT dns_records FROM organization_email_settings WHERE org_id = $1', [orgId]);
        const updatedRecords = (currentRes.rows[0]?.dns_records || []).map((r: any) => ({
            ...r,
            status: isVerified ? 'verified' : 'pending'
        }));

        await pgPool.query(`
            UPDATE organization_email_settings SET
                domain_status = $1,
                dns_records = $2::jsonb,
                provider_type = 'resend_domain',
                from_email = $3,
                domain_name = $4,
                updated_at = NOW()
            WHERE org_id = $5
        `, [status, JSON.stringify(updatedRecords), `no-reply@${cleanDomain}`, cleanDomain, orgId]);

        return res.json({
            success: true,
            status,
            idStatus,
            dkimStatus,
            data: {
                id: cleanDomain,
                status,
                records: updatedRecords
            }
        });
    } catch (e: any) {
        console.error('Error verifying domain in SES:', e);
        return res.status(500).json({ error: e.message || 'Failed to check verification status' });
    }
});

// Direct settings save endpoint for full reliability
app.post('/api/domain/save-settings', async (req, res) => {
    const { orgId, providerType, fromName, domainName, smtpHost, smtpPort, smtpUser, smtpPass, smtpSecure } = req.body;
    if (!orgId) return res.status(400).json({ error: 'orgId is required' });

    try {
        const cleanDomain = (domainName || '').trim().toLowerCase();
        const effectiveFromEmail = providerType === 'resend_domain' && cleanDomain
            ? `no-reply@${cleanDomain}`
            : (providerType === 'smtp' || providerType === 'gmail') && smtpUser
            ? smtpUser
            : 'no-reply@aassaybiz.com';

        await pgPool.query(`
            INSERT INTO organization_email_settings (
                org_id, provider_type, from_name, from_email, domain_name, smtp_host, smtp_port, smtp_user, smtp_pass, smtp_secure, updated_at
            ) VALUES (
                $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, NOW()
            )
            ON CONFLICT (org_id) DO UPDATE SET
                provider_type = EXCLUDED.provider_type,
                from_name = EXCLUDED.from_name,
                from_email = EXCLUDED.from_email,
                domain_name = EXCLUDED.domain_name,
                smtp_host = EXCLUDED.smtp_host,
                smtp_port = EXCLUDED.smtp_port,
                smtp_user = EXCLUDED.smtp_user,
                smtp_pass = EXCLUDED.smtp_pass,
                smtp_secure = EXCLUDED.smtp_secure,
                updated_at = NOW()
        `, [
            orgId,
            providerType || 'resend_domain',
            fromName || 'Assay Biz',
            effectiveFromEmail,
            cleanDomain || null,
            smtpHost || null,
            smtpPort ? Number(smtpPort) : 587,
            smtpUser || null,
            smtpPass || null,
            smtpSecure || false
        ]);

        return res.json({ success: true, fromEmail: effectiveFromEmail });
    } catch (e: any) {
        console.error('Error saving email settings in PG:', e);
        return res.status(500).json({ error: e.message || 'Failed to save email settings' });
    }
});

const s3Client = new S3Client({
    region: process.env.AWS_REGION || 'ap-south-1',
    credentials: {
        accessKeyId: process.env.AWS_ACCESS_KEY_ID || '',
        secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY || '',
    }
});
const S3_BUCKET = process.env.AWS_S3_BUCKET || 'aassaybiz-assets';

app.post('/api/storage/presigned-url', async (req, res) => {
    try {
        const { filename, contentType, folder = 'uploads' } = req.body;
        if (!filename) {
            return res.status(400).json({ error: 'filename is required' });
        }
        const cleanFileName = filename.replace(/[^a-zA-Z0-9._-]/g, '_');
        const key = `${folder}/${Date.now()}_${cleanFileName}`;

        const command = new PutObjectCommand({
            Bucket: S3_BUCKET,
            Key: key,
            ContentType: contentType || 'application/octet-stream',
        });

        const uploadUrl = await getSignedUrl(s3Client, command, { expiresIn: 3600 });
        const publicUrl = `https://${S3_BUCKET}.s3.ap-south-1.amazonaws.com/${key}`;

        res.json({ uploadUrl, publicUrl, key });
    } catch (error: any) {
        console.error('Error generating S3 presigned URL:', error);
        res.status(500).json({ error: error.message });
    }
});

const PORT = process.env.PORT || 3010;
app.listen(PORT, () => {
    console.log(`WhatsApp & Email Service running on port ${PORT}`);
});

