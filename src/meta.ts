import { Express, Request, Response } from 'express';
import { Pool } from 'pg';

const META_APP_ID = process.env.META_APP_ID || '1463028615699670';
const META_APP_SECRET = process.env.META_APP_SECRET || '03c3ad36a4ce5c41149af3959f872178';
const META_VERIFY_TOKEN = process.env.META_VERIFY_TOKEN || 'assaybiz_meta_leadgen_2026';

interface MetaFieldData {
    name: string;
    values: string[];
}

interface MetaLeadDetails {
    id: string;
    created_time?: string;
    ad_id?: string;
    form_id?: string;
    field_data?: MetaFieldData[];
}

export function registerMetaRoutes(app: Express, pgPool: Pool) {
    // -------------------------------------------------------------
    // 1. WEBHOOK VERIFICATION (GET)
    // Used by Meta Developer Console during Webhook setup
    // -------------------------------------------------------------
    app.get('/api/webhooks/meta', (req: Request, res: Response) => {
        const mode = req.query['hub.mode'];
        const token = req.query['hub.verify_token'];
        const challenge = req.query['hub.challenge'];

        console.log(`[Meta Webhook GET] Handshake attempt: mode=${mode}, token=${token}`);

        if (mode === 'subscribe' && token === META_VERIFY_TOKEN) {
            console.log('[Meta Webhook GET] Verified successfully! Returning challenge.');
            return res.status(200).send(challenge);
        } else {
            console.warn('[Meta Webhook GET] Verification failed. Token mismatch.');
            return res.status(403).send('Verification token mismatch');
        }
    });

    // -------------------------------------------------------------
    // 2. REAL-TIME EVENT INGESTION (POST)
    // Triggered instantly by Meta when a user submits a Lead Gen Form
    // -------------------------------------------------------------
    app.post('/api/webhooks/meta', async (req: Request, res: Response) => {
        // Meta expects a prompt 200 OK response to prevent webhook retry storms
        res.status(200).send('EVENT_RECEIVED');

        const body = req.body;
        console.log('[Meta Webhook POST] Ingestion payload:', JSON.stringify(body, null, 2));

        if (body.object !== 'page') return;

        for (const entry of (body.entry || [])) {
            const pageId = String(entry.id);
            for (const change of (entry.changes || [])) {
                if (change.field === 'leadgen') {
                    const leadgenVal = change.value;
                    const leadgenId = leadgenVal?.leadgen_id;
                    const formId = leadgenVal?.form_id;
                    const adId = leadgenVal?.ad_id;
                    const createdTime = leadgenVal?.created_time;

                    if (!leadgenId) continue;

                    // Asynchronously handle the lead to not block server
                    handleIncomingMetaLead(pgPool, pageId, leadgenId, formId, adId, createdTime, leadgenVal).catch(err => {
                        console.error('[Meta Webhook Error] Processing lead failed:', err);
                    });
                }
            }
        }
    });

    // -------------------------------------------------------------
    // 3. CONNECT FACEBOOK PAGE (POST)
    // Allows any organization in AssayBiz to connect their Facebook Page
    // -------------------------------------------------------------
    app.post('/api/meta/connect-page', async (req: Request, res: Response) => {
        const { orgId, pageId, pageName, accessToken } = req.body;

        if (!orgId || !pageId || !accessToken) {
            return res.status(400).json({ error: 'orgId, pageId, and accessToken are required' });
        }

        const cleanPageId = String(pageId).trim();
        const cleanToken = String(accessToken).trim();

        try {
            // Verify the Page Token with Meta Graph API
            const testUrl = `https://graph.facebook.com/v21.0/${cleanPageId}?fields=id,name,category&access_token=${cleanToken}`;
            const metaRes = await fetch(testUrl);
            const metaData = await metaRes.json() as any;

            if (metaData.error) {
                console.error('[Meta Connect Error] Graph API check failed:', metaData.error);
                return res.status(400).json({
                    error: `Meta Graph API Error: ${metaData.error.message || 'Invalid Page ID or Access Token'}`
                });
            }

            const verifiedName = metaData.name || pageName || `Page ${cleanPageId}`;

            // Auto-subscribe the AssayBiz App to the page's leadgen events
            try {
                const subUrl = `https://graph.facebook.com/v21.0/${cleanPageId}/subscribed_apps`;
                const subRes = await fetch(subUrl, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        subscribed_fields: ['leadgen'],
                        access_token: cleanToken
                    })
                });
                const subData = await subRes.json() as any;
                console.log('[Meta Connect] Subscribed apps result:', subData);
            } catch (subErr) {
                console.warn('[Meta Connect] Auto-subscription warning (might already be subscribed):', subErr);
            }

            // Save or Update in database for this organization
            const query = `
                INSERT INTO public.crm_meta_integrations (
                    org_id, page_id, page_name, access_token, is_active, updated_at
                ) VALUES ($1, $2, $3, $4, true, NOW())
                ON CONFLICT (org_id, page_id) DO UPDATE SET
                    page_name = EXCLUDED.page_name,
                    access_token = EXCLUDED.access_token,
                    is_active = true,
                    updated_at = NOW()
                RETURNING id, org_id, page_id, page_name, is_active, created_at, updated_at;
            `;

            const dbRes = await pgPool.query(query, [orgId, cleanPageId, verifiedName, cleanToken]);
            const saved = dbRes.rows[0];

            return res.json({
                success: true,
                message: `Facebook Page "${verifiedName}" connected successfully!`,
                integration: {
                    id: saved.id,
                    page_id: saved.page_id,
                    page_name: saved.page_name,
                    is_active: saved.is_active,
                    created_at: saved.created_at
                }
            });
        } catch (e: any) {
            console.error('[Meta Connect Exception]:', e);
            return res.status(500).json({ error: e.message || 'Internal server error connecting page' });
        }
    });

    // -------------------------------------------------------------
    // 4. GET META STATUS FOR AN ORG (GET)
    // -------------------------------------------------------------
    app.get('/api/meta/status', async (req: Request, res: Response) => {
        const orgId = req.query.org_id as string;
        if (!orgId) return res.status(400).json({ error: 'org_id is required' });

        try {
            const query = `
                SELECT id, org_id, page_id, page_name, is_active, created_at, updated_at
                FROM public.crm_meta_integrations
                WHERE org_id = $1 AND is_active = true
                ORDER BY created_at DESC;
            `;
            const result = await pgPool.query(query, [orgId]);
            return res.json({
                success: true,
                connected: result.rows.length > 0,
                pages: result.rows
            });
        } catch (e: any) {
            console.error('[Meta Status Error]:', e);
            return res.status(500).json({ error: e.message });
        }
    });

    // -------------------------------------------------------------
    // 5. DISCONNECT PAGE (POST)
    // -------------------------------------------------------------
    app.post('/api/meta/disconnect-page', async (req: Request, res: Response) => {
        const { orgId, pageId } = req.body;
        if (!orgId || !pageId) return res.status(400).json({ error: 'orgId and pageId are required' });

        try {
            await pgPool.query(
                'UPDATE public.crm_meta_integrations SET is_active = false, updated_at = NOW() WHERE org_id = $1 AND page_id = $2',
                [orgId, pageId]
            );
            return res.json({ success: true, message: 'Page disconnected successfully' });
        } catch (e: any) {
            console.error('[Meta Disconnect Error]:', e);
            return res.status(500).json({ error: e.message });
        }
    });

    // -------------------------------------------------------------
    // 6. TEST LEAD GENERATION (POST)
    // Simulates an instant test lead without having to run paid ads
    // -------------------------------------------------------------
    app.post('/api/meta/test-lead', async (req: Request, res: Response) => {
        const { orgId, pageId } = req.body;
        if (!orgId) return res.status(400).json({ error: 'orgId is required' });

        try {
            // Find active sales rep in this org for auto-assignment
            const teamRes = await pgPool.query(
                'SELECT id, name FROM public.crm_team WHERE org_id = $1 AND is_active = true ORDER BY RANDOM() LIMIT 1',
                [orgId]
            );
            const assignedOwnerId = teamRes.rows[0]?.id || null;
            const assignedOwnerName = teamRes.rows[0]?.name || 'Unassigned';

            const testName = 'Pooja Verma (Test Lead)';
            const testPhone = '+91 98765 43210';
            const testEmail = 'pooja.test@meta-leads.in';
            const testNotes = `[TEST LEAD] Meta Lead Ads Integration Verified!\nSource: Facebook Instant Form\nGenerated at: ${new Date().toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' })}\nPage ID: ${pageId || 'Test Page'}`;

            const insertLead = `
                INSERT INTO public.leads (
                    org_id, name, phone, email, company, source, status, priority, estimated_value, notes, owner_id, tags, created_at, updated_at
                ) VALUES (
                    $1, $2, $3, $4, $5, $6, 'new', 'hot', 25000, $7, $8, ARRAY['Meta', 'Test Lead'], NOW(), NOW()
                )
                RETURNING id, name, phone, email, source, status, created_at;
            `;

            const leadRes = await pgPool.query(insertLead, [
                orgId,
                testName,
                testPhone,
                testEmail,
                'Meta Test Inquiry',
                'Facebook / Instagram Lead Ads',
                testNotes,
                assignedOwnerId
            ]);

            const createdLead = leadRes.rows[0];

            return res.json({
                success: true,
                message: 'Test lead generated and inserted into your CRM pipeline!',
                lead: createdLead,
                assignedTo: assignedOwnerName
            });
        } catch (e: any) {
            console.error('[Meta Test Lead Error]:', e);
            return res.status(500).json({ error: e.message || 'Failed to generate test lead' });
        }
    });
}

// -------------------------------------------------------------
// CORE HANDLER: Fetching actual prospect info from Meta Graph API
// -------------------------------------------------------------
async function handleIncomingMetaLead(
    pgPool: Pool,
    pageId: string,
    leadgenId: string,
    formId?: string,
    adId?: string,
    createdTime?: number,
    rawPayload?: any
) {
    console.log(`[Meta Lead Ingestion] Processing leadgen_id: ${leadgenId} for page_id: ${pageId}`);

    // 1. Look up which organization owns this page
    const query = `
        SELECT id, org_id, page_id, page_name, access_token
        FROM public.crm_meta_integrations
        WHERE page_id = $1 AND is_active = true
        LIMIT 1;
    `;
    const intRes = await pgPool.query(query, [pageId]);

    if (!intRes.rows.length) {
        console.warn(`[Meta Lead Warning] No active integration found for page_id: ${pageId}`);
        await pgPool.query(
            'INSERT INTO public.crm_meta_logs (page_id, leadgen_id, status, payload, error_message) VALUES ($1, $2, $3, $4, $5)',
            [pageId, leadgenId, 'unmatched_page', JSON.stringify(rawPayload), 'Page ID not linked to any active organization']
        );
        return;
    }

    const integration = intRes.rows[0];
    const orgId = integration.org_id;
    const pageAccessToken = integration.access_token;

    try {
        // 2. Fetch Leadgen Details from Meta Graph API
        const graphUrl = `https://graph.facebook.com/v21.0/${leadgenId}?access_token=${pageAccessToken}`;
        const graphRes = await fetch(graphUrl);
        const leadData = (await graphRes.json()) as MetaLeadDetails & { error?: any };

        if (leadData.error) {
            console.error('[Meta Lead Graph API Error]:', leadData.error);
            await pgPool.query(
                'INSERT INTO public.crm_meta_logs (org_id, page_id, leadgen_id, status, payload, error_message) VALUES ($1, $2, $3, $4, $5)',
                [orgId, pageId, leadgenId, 'graph_api_error', JSON.stringify(rawPayload), leadData.error.message]
            );
            return;
        }

        const fieldData = leadData.field_data || [];

        // Helper to extract values by field names
        const getFieldVal = (patterns: string[]): string => {
            for (const p of patterns) {
                const match = fieldData.find(f => f.name.toLowerCase() === p || f.name.toLowerCase().includes(p));
                if (match && match.values && match.values[0]) {
                    return match.values[0].trim();
                }
            }
            return '';
        };

        const fullName = getFieldVal(['full_name', 'name', 'first_name', 'client_name', 'prospect_name']) || 'Meta Lead Prospect';
        const phone = getFieldVal(['phone_number', 'phone', 'mobile_number', 'mobile', 'contact_number']);
        const email = getFieldVal(['email', 'email_address', 'e-mail']);
        const city = getFieldVal(['city', 'location', 'town']);
        const company = getFieldVal(['company_name', 'company', 'business_name', 'organization']) || '';

        // Collect custom form questions
        const customQAs: string[] = [];
        fieldData.forEach(f => {
            const low = f.name.toLowerCase();
            if (!['full_name', 'name', 'phone_number', 'phone', 'email', 'city', 'company_name'].includes(low)) {
                customQAs.push(`${f.name}: ${f.values?.join(', ')}`);
            }
        });

        const leadNotes = [
            `Captured from: Meta (Facebook & Instagram Ads)`,
            `Page: ${integration.page_name || pageId}`,
            formId ? `Form ID: ${formId}` : '',
            adId ? `Ad ID: ${adId}` : '',
            city ? `City: ${city}` : '',
            customQAs.length > 0 ? `\n--- Form Answers ---\n${customQAs.join('\n')}` : ''
        ].filter(Boolean).join('\n');

        // 3. Find active sales executive for auto-assignment (round-robin)
        const teamRes = await pgPool.query(
            'SELECT id FROM public.crm_team WHERE org_id = $1 AND is_active = true ORDER BY RANDOM() LIMIT 1',
            [orgId]
        );
        const assignedOwnerId = teamRes.rows[0]?.id || null;

        // 4. Insert lead into CRM leads table
        const insertQuery = `
            INSERT INTO public.leads (
                org_id, name, phone, email, company, source, status, priority, estimated_value, notes, owner_id, tags, created_at, updated_at
            ) VALUES (
                $1, $2, $3, $4, $5, $6, 'new', 'warm', 0, $7, $8, ARRAY['Meta', 'Lead Ads'], NOW(), NOW()
            )
            RETURNING id;
        `;

        const insertRes = await pgPool.query(insertQuery, [
            orgId,
            fullName,
            phone || null,
            email || null,
            company || null,
            'Meta / Facebook & Instagram Ads',
            leadNotes,
            assignedOwnerId
        ]);

        const newLeadId = insertRes.rows[0]?.id;
        console.log(`[Meta Lead Success] Created Lead ID: ${newLeadId} for Org: ${orgId}`);

        // 5. Audit log
        await pgPool.query(
            'INSERT INTO public.crm_meta_logs (org_id, page_id, leadgen_id, status, payload) VALUES ($1, $2, $3, $4, $5)',
            [orgId, pageId, leadgenId, 'success', JSON.stringify({ leadId: newLeadId, leadData })]
        );
    } catch (err: any) {
        console.error('[Meta Lead Execution Error]:', err);
        await pgPool.query(
            'INSERT INTO public.crm_meta_logs (org_id, page_id, leadgen_id, status, payload, error_message) VALUES ($1, $2, $3, $4, $5)',
            [orgId, pageId, leadgenId, 'error', JSON.stringify(rawPayload), err.message]
        );
    }
}
