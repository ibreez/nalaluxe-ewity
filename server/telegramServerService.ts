import { adminDb } from './firebaseAdmin.js';

interface TelegramSettings {
  botToken?: string;
  botUsername?: string;
  adminChatId?: string;
  enabled?: boolean;
}

export function escapeMarkdownV2(text: string): string {
  return String(text).replace(/[_*[\]()~`>#+\-=|{}.!]/g, '\\$&');
}

async function getTelegramSettings(): Promise<TelegramSettings | null> {
  const snap = await adminDb.collection('settings').doc('telegram').get();
  if (!snap.exists) return null;
  return (snap.data() || {}) as TelegramSettings;
}

export async function getPublicTelegramInfo(): Promise<{
  enabled: boolean;
  botUsername: string | null;
}> {
  try {
    const settings = await getTelegramSettings();
    if (!settings?.enabled || !settings.botUsername) {
      return { enabled: false, botUsername: null };
    }
    return { enabled: true, botUsername: String(settings.botUsername) };
  } catch {
    return { enabled: false, botUsername: null };
  }
}

export async function sendServerTelegramMessage(
  message: string,
  targetChatId?: string
): Promise<{ sent: boolean; reason?: string }> {
  const settings = await getTelegramSettings();
  if (!settings || !settings.enabled || !settings.botToken) {
    return { sent: false, reason: 'Telegram notifications disabled or not configured.' };
  }

  const chatId = targetChatId || settings.adminChatId;
  if (!chatId) {
    return { sent: false, reason: 'No target chat ID configured.' };
  }

  const url = `https://api.telegram.org/bot${settings.botToken}/sendMessage`;
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      chat_id: chatId,
      text: message,
      parse_mode: 'MarkdownV2',
    }),
  });

  if (!response.ok) {
    const errText = await response.text().catch(() => '');
    console.error('[TelegramServer] sendMessage failed:', response.status, errText);
    return { sent: false, reason: `Telegram API HTTP ${response.status}` };
  }

  return { sent: true };
}

export async function setServerTelegramWebhook(webhookUrl: string): Promise<{
  ok: boolean;
  description?: string;
}> {
  const settings = await getTelegramSettings();
  if (!settings?.botToken) {
    return { ok: false, description: 'Telegram bot token is not saved yet.' };
  }

  const secretToken = (process.env.TELEGRAM_WEBHOOK_SECRET || '').trim();
  if (!secretToken) {
    return {
      ok: false,
      description: 'TELEGRAM_WEBHOOK_SECRET must be configured on the server before setting the webhook.',
    };
  }
  const body: Record<string, string> = {
    url: webhookUrl,
    secret_token: secretToken,
  };

  const response = await fetch(
    `https://api.telegram.org/bot${settings.botToken}/setWebhook`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }
  );
  const data = (await response.json()) as { ok?: boolean; description?: string };
  return { ok: Boolean(data.ok), description: data.description };
}
