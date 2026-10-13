import { createClient } from '@supabase/supabase-js';
import dotenv from 'dotenv';
dotenv.config();

const supabaseUrl = process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL || '';
const supabaseKey = process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_KEY || process.env.VITE_SUPABASE_PUBLISHABLE_KEY || '';

export const supabase = createClient(supabaseUrl, supabaseKey);

export async function getDefaultOrgId(): Promise<string | null> {
  try {
    const { data } = await supabase.from('organizations').select('id').limit(1).single();
    return data?.id || null;
  } catch (e) {
    console.error("Error fetching default org ID:", e);
    return null;
  }
}

export async function upsertChat(phone: string, text: string, orgId?: string | null, contactName?: string): Promise<string | null> {
  if (!orgId) {
    // For incoming messages, try to inherit the org_id from an existing chat for this phone number
    try {
      const { data: existingChat } = await supabase
        .from('whatsapp_chats')
        .select('org_id')
        .eq('phone_number', phone)
        .order('created_at', { ascending: false })
        .limit(1)
        .maybeSingle();
        
      if (existingChat?.org_id) {
        orgId = existingChat.org_id;
      }
    } catch (e) {
      console.error("Error finding existing chat org_id:", e);
    }
  }

  if (!orgId) orgId = await getDefaultOrgId();
  if (!orgId) return null;

  try {
    const { data: check } = await supabase
      .from('whatsapp_chats')
      .select('id')
      .eq('phone_number', phone)
      .eq('org_id', orgId)
      .maybeSingle();

    const updateData: any = {
      last_message_text: text,
      last_message_at: new Date().toISOString(),
      updated_at: new Date().toISOString()
    };

    if (contactName) {
      updateData.contact_name = contactName;
      updateData.client_name = contactName;
    }

    if (check?.id) {
      await supabase
        .from('whatsapp_chats')
        .update(updateData)
        .eq('id', check.id);
      return check.id;
    } else {
      const insertData: any = {
        org_id: orgId,
        phone_number: phone, client_phone: phone,
        last_message_text: text,
        last_message_at: new Date().toISOString()
      };
      
      if (contactName) {
        insertData.contact_name = contactName;
        insertData.client_name = contactName;
      }

      const { data: res, error } = await supabase
        .from('whatsapp_chats')
        .insert(insertData)
        .select('id')
        .single();
      
      if (error) {
        console.error("Error inserting chat:", error);
        return null;
      }
      return res?.id || null;
    }
  } catch (e) {
    console.error("Error upserting chat:", e);
    return null;
  }
}

export async function insertMessage(
  chatId: string, 
  phone: string, 
  direction: 'incoming' | 'outgoing', 
  text: string, 
  messageId: string, 
  orgId?: string | null
) {
  if (!orgId) {
    try {
      const { data: chat } = await supabase
        .from('whatsapp_chats')
        .select('org_id')
        .eq('id', chatId)
        .single();
      if (chat?.org_id) {
        orgId = chat.org_id;
      }
    } catch (e) {}
  }
  
  if (!orgId) orgId = await getDefaultOrgId();
  if (!orgId) return;

  try {
    const { error } = await supabase
      .from('whatsapp_messages')
      .insert({
        org_id: orgId,
        chat_id: chatId,
        phone_number: phone, client_phone: phone,
        direction,
        message_text: text,
        message_id: messageId
      });
    if (error) {
      console.error("Error inserting message into Supabase:", error);
    }
  } catch (e) {
    console.error("Error inserting message:", e);
  }
}

export async function saveSessionData(sessionId: string, data: any, orgId?: string | null) {
  if (!orgId) orgId = await getDefaultOrgId();
  if (!orgId) return;
  try {
    const { data: check } = await supabase
      .from('whatsapp_sessions')
      .select('id')
      .eq('session_id', sessionId)
      .eq('org_id', orgId)
      .maybeSingle();

    if (check?.id) {
      await supabase
        .from('whatsapp_sessions')
        .update({ session_data: data, updated_at: new Date().toISOString() })
        .eq('id', check.id);
    } else {
      await supabase
        .from('whatsapp_sessions')
        .insert({ org_id: orgId, session_id: sessionId, session_data: data });
    }
  } catch (e) {
    console.error("Error saving session:", e);
  }
}

export async function getSessionData(sessionId: string, orgId?: string | null): Promise<any | null> {
  if (!orgId) orgId = await getDefaultOrgId();
  if (!orgId) return null;
  try {
    const { data } = await supabase
      .from('whatsapp_sessions')
      .select('session_data')
      .eq('session_id', sessionId)
      .eq('org_id', orgId)
      .maybeSingle();

    return data?.session_data || null;
  } catch (e) {
    console.error("Error getting session:", e);
    return null;
  }
}

export async function removeSessionData(sessionId: string, orgId?: string | null) {
  if (!orgId) orgId = await getDefaultOrgId();
  if (!orgId) return;
  try {
    await supabase
      .from('whatsapp_sessions')
      .delete()
      .eq('session_id', sessionId)
      .eq('org_id', orgId);
  } catch (e) {
    console.error("Error removing session:", e);
  }
}
