import React, { useState, useEffect } from 'react';
import { Save, Mail, Shield, Server, Loader2, Globe, Image as ImageIcon, RotateCcw } from 'lucide-react';
import { motion } from 'motion/react';
import { authFetch } from '../../utils/apiClient';
import {
  FALLBACK_DEFAULT_PRODUCT_IMAGE,
  useStorefrontSettings,
} from '../../context/StorefrontSettingsContext';

interface EmailSettings {
  smtpHost: string;
  smtpPort: string;
  smtpUser: string;
  smtpPass: string;
  hasSmtpPass: boolean;
  fromName: string;
  fromEmail: string;
  orderConfirmationEnabled: boolean;
  shippingUpdateEnabled: boolean;
}

interface TelegramSettings {
  botToken: string;
  hasBotToken: boolean;
  botUsername: string;
  adminChatId: string;
  enabled: boolean;
}

const defaultEmailSettings: EmailSettings = {
  smtpHost: '',
  smtpPort: '587',
  smtpUser: '',
  smtpPass: '',
  hasSmtpPass: false,
  fromName: 'NalaLuxe',
  fromEmail: '',
  orderConfirmationEnabled: true,
  shippingUpdateEnabled: true,
};

const defaultTelegramSettings: TelegramSettings = {
  botToken: '',
  hasBotToken: false,
  botUsername: '',
  adminChatId: '',
  enabled: false,
};

interface StorefrontSettings {
  defaultProductImageUrl: string;
}

const defaultStorefrontSettings: StorefrontSettings = {
  defaultProductImageUrl: '',
};

export default function AdminSettings() {
  const { refreshStorefrontSettings } = useStorefrontSettings();
  const [emailSettings, setEmailSettings] = useState<EmailSettings>(defaultEmailSettings);
  const [telegramSettings, setTelegramSettings] = useState<TelegramSettings>(defaultTelegramSettings);
  const [storefrontSettings, setStorefrontSettings] = useState<StorefrontSettings>(defaultStorefrontSettings);
  const [previewFailed, setPreviewFailed] = useState(false);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState<{ type: 'success' | 'error'; text: string } | null>(null);
  const [settingWebhook, setSettingWebhook] = useState(false);

  useEffect(() => {
    const fetchSettings = async () => {
      try {
        const res = await authFetch('/api/admin/settings/status');
        const data = await res.json();
        if (!res.ok) {
          throw new Error(data.error || 'Failed to load settings');
        }
        if (data.email) {
          setEmailSettings({
            ...defaultEmailSettings,
            ...data.email,
            smtpPass: '',
          });
        }
        if (data.telegram) {
          setTelegramSettings({
            ...defaultTelegramSettings,
            ...data.telegram,
            botToken: '',
          });
        }
        if (data.storefront) {
          setStorefrontSettings({
            defaultProductImageUrl: data.storefront.defaultProductImageUrl || '',
          });
          setPreviewFailed(false);
        }
      } catch (error: any) {
        console.error('Error fetching settings:', error);
        setMessage({
          type: 'error',
          text: error.message || 'Unable to load server settings.',
        });
      } finally {
        setLoading(false);
      }
    };
    fetchSettings();
  }, []);

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    setMessage(null);
    try {
      const [emailRes, telegramRes, storefrontRes] = await Promise.all([
        authFetch('/api/admin/settings/email', {
          method: 'POST',
          body: JSON.stringify(emailSettings),
        }),
        authFetch('/api/admin/settings/telegram', {
          method: 'POST',
          body: JSON.stringify(telegramSettings),
        }),
        authFetch('/api/admin/settings/storefront', {
          method: 'POST',
          body: JSON.stringify(storefrontSettings),
        }),
      ]);

      const emailData = await emailRes.json().catch(() => ({}));
      const telegramData = await telegramRes.json().catch(() => ({}));
      const storefrontData = await storefrontRes.json().catch(() => ({}));

      if (!emailRes.ok) throw new Error(emailData.error || 'Failed to save email settings');
      if (!telegramRes.ok) throw new Error(telegramData.error || 'Failed to save Telegram settings');
      if (!storefrontRes.ok) throw new Error(storefrontData.error || 'Failed to save storefront settings');

      setEmailSettings((prev) => ({
        ...prev,
        hasSmtpPass: prev.hasSmtpPass || prev.smtpPass.trim().length > 0,
        smtpPass: '',
      }));
      setTelegramSettings((prev) => ({
        ...prev,
        hasBotToken: prev.hasBotToken || prev.botToken.trim().length > 0,
        botToken: '',
      }));
      await refreshStorefrontSettings();
      setMessage({ type: 'success', text: 'Settings saved securely on server.' });
    } catch (error: any) {
      console.error('Error saving settings:', error);
      setMessage({ type: 'error', text: error.message || 'Failed to save settings' });
    } finally {
      setSaving(false);
    }
  };

  const handleSetWebhook = async () => {
    if (!telegramSettings.hasBotToken && !telegramSettings.botToken) {
      setMessage({ type: 'error', text: 'Save a bot token first before setting the webhook.' });
      return;
    }

    setSettingWebhook(true);
    setMessage(null);
    try {
      const res = await authFetch('/api/telegram/set-webhook', { method: 'POST' });
      const data = await res.json();
      if (res.ok && data.success) {
        setMessage({
          type: 'success',
          text: `Telegram webhook configured server-side (${data.webhookUrl}).`,
        });
      } else {
        setMessage({ type: 'error', text: data.error || 'Failed to set webhook.' });
      }
    } catch (error: any) {
      console.error('Error setting webhook:', error);
      setMessage({ type: 'error', text: 'Failed to set webhook. Check server status.' });
    } finally {
      setSettingWebhook(false);
    }
  };

  if (loading) {
    return (
      <div className="flex items-center justify-center h-64">
        <Loader2 className="animate-spin text-gray-400" size={32} />
      </div>
    );
  }

  return (
    <div className="max-w-4xl mx-auto">
      <div className="flex justify-between items-center mb-8">
        <div>
          <h1 className="text-3xl font-bold tracking-tight">Settings</h1>
          <p className="text-gray-500 mt-1">
            Manage store notifications securely. Saved credentials are never sent back to the browser.
          </p>
        </div>
      </div>

      <form onSubmit={handleSave} className="space-y-8">
        {/* Default Product Image */}
        <section className="bg-white rounded-3xl border border-gray-100 p-8 shadow-sm">
          <div className="flex items-center space-x-3 mb-6">
            <div className="p-2 bg-amber-50 text-amber-700 rounded-xl">
              <ImageIcon size={20} />
            </div>
            <div>
              <h2 className="text-xl font-bold">Default Product Image</h2>
              <p className="text-xs text-gray-500 mt-0.5">
                Shown whenever a product has no photo or its image URL fails to load.
              </p>
            </div>
          </div>

          <div className="flex flex-col sm:flex-row gap-6 items-start">
            <div className="w-28 aspect-[3/4] rounded-2xl overflow-hidden bg-gray-50 border border-gray-200 shrink-0">
              <img
                src={
                  previewFailed
                    ? FALLBACK_DEFAULT_PRODUCT_IMAGE
                    : storefrontSettings.defaultProductImageUrl.trim() ||
                      FALLBACK_DEFAULT_PRODUCT_IMAGE
                }
                alt="Default product preview"
                className="w-full h-full object-cover"
                referrerPolicy="no-referrer"
                onError={() => {
                  if (storefrontSettings.defaultProductImageUrl.trim()) {
                    setPreviewFailed(true);
                  }
                }}
              />
            </div>

            <div className="flex-1 w-full space-y-3">
              <label className="text-sm font-bold text-gray-700 block">
                Default Image URL
              </label>
              <input
                type="text"
                value={storefrontSettings.defaultProductImageUrl}
                onChange={(e) => {
                  setPreviewFailed(false);
                  setStorefrontSettings({ defaultProductImageUrl: e.target.value });
                }}
                placeholder="https://example.com/default-product.jpg (leave blank for built-in)"
                className="w-full px-4 py-3 rounded-xl border border-gray-200 focus:outline-none focus:ring-1 focus:ring-black"
              />
              {previewFailed && (
                <p className="text-xs text-red-600">
                  Could not load preview from this URL. Showing built-in default instead.
                </p>
              )}
              <div className="flex flex-wrap items-center gap-3">
                <button
                  type="button"
                  onClick={() => {
                    setPreviewFailed(false);
                    setStorefrontSettings({ defaultProductImageUrl: '' });
                  }}
                  disabled={!storefrontSettings.defaultProductImageUrl}
                  className="inline-flex items-center gap-1.5 text-xs font-medium text-gray-600 hover:text-black disabled:opacity-40 disabled:cursor-not-allowed transition-colors"
                >
                  <RotateCcw size={13} />
                  Reset to built-in default
                </button>
                <span className="text-[11px] text-gray-400">
                  Accepts https://, http://, or relative / paths. Recommended aspect ratio 3:4.
                </span>
              </div>
            </div>
          </div>
        </section>

        {/* SMTP Configuration */}
        <section className="bg-white rounded-3xl border border-gray-100 p-8 shadow-sm">
          <div className="flex items-center space-x-3 mb-6">
            <div className="p-2 bg-blue-50 text-blue-600 rounded-xl">
              <Server size={20} />
            </div>
            <h2 className="text-xl font-bold">SMTP Configuration</h2>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
            <div className="space-y-2">
              <label className="text-sm font-bold text-gray-700">SMTP Host</label>
              <input
                type="text"
                value={emailSettings.smtpHost}
                onChange={(e) => setEmailSettings({ ...emailSettings, smtpHost: e.target.value })}
                placeholder="smtp.example.com"
                className="w-full px-4 py-3 rounded-xl border border-gray-200 focus:outline-none focus:ring-1 focus:ring-black"
              />
            </div>
            <div className="space-y-2">
              <label className="text-sm font-bold text-gray-700">SMTP Port</label>
              <input
                type="text"
                value={emailSettings.smtpPort}
                onChange={(e) => setEmailSettings({ ...emailSettings, smtpPort: e.target.value })}
                placeholder="587"
                className="w-full px-4 py-3 rounded-xl border border-gray-200 focus:outline-none focus:ring-1 focus:ring-black"
              />
            </div>
            <div className="space-y-2">
              <label className="text-sm font-bold text-gray-700">SMTP User</label>
              <input
                type="text"
                value={emailSettings.smtpUser}
                onChange={(e) => setEmailSettings({ ...emailSettings, smtpUser: e.target.value })}
                placeholder="user@example.com"
                className="w-full px-4 py-3 rounded-xl border border-gray-200 focus:outline-none focus:ring-1 focus:ring-black"
              />
            </div>
            <div className="space-y-2">
              <label className="text-sm font-bold text-gray-700">
                SMTP Password {emailSettings.hasSmtpPass ? '(Saved — leave blank to keep)' : ''}
              </label>
              <input
                type="password"
                value={emailSettings.smtpPass}
                onChange={(e) => setEmailSettings({ ...emailSettings, smtpPass: e.target.value })}
                placeholder={emailSettings.hasSmtpPass ? '•••••••• (unchanged)' : 'Enter SMTP password'}
                className="w-full px-4 py-3 rounded-xl border border-gray-200 focus:outline-none focus:ring-1 focus:ring-black"
              />
            </div>
          </div>
        </section>

        {/* Sender Information */}
        <section className="bg-white rounded-3xl border border-gray-100 p-8 shadow-sm">
          <div className="flex items-center space-x-3 mb-6">
            <div className="p-2 bg-purple-50 text-purple-600 rounded-xl">
              <Mail size={20} />
            </div>
            <h2 className="text-xl font-bold">Sender Information</h2>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
            <div className="space-y-2">
              <label className="text-sm font-bold text-gray-700">From Name</label>
              <input
                type="text"
                value={emailSettings.fromName}
                onChange={(e) => setEmailSettings({ ...emailSettings, fromName: e.target.value })}
                placeholder="NalaLuxe"
                className="w-full px-4 py-3 rounded-xl border border-gray-200 focus:outline-none focus:ring-1 focus:ring-black"
              />
            </div>
            <div className="space-y-2">
              <label className="text-sm font-bold text-gray-700">From Email</label>
              <input
                type="email"
                value={emailSettings.fromEmail}
                onChange={(e) => setEmailSettings({ ...emailSettings, fromEmail: e.target.value })}
                placeholder="noreply@example.com"
                className="w-full px-4 py-3 rounded-xl border border-gray-200 focus:outline-none focus:ring-1 focus:ring-black"
              />
            </div>
          </div>
        </section>

        {/* Notification Settings */}
        <section className="bg-white rounded-3xl border border-gray-100 p-8 shadow-sm">
          <div className="flex items-center space-x-3 mb-6">
            <div className="p-2 bg-emerald-50 text-emerald-600 rounded-xl">
              <Shield size={20} />
            </div>
            <h2 className="text-xl font-bold">Notification Preferences</h2>
          </div>

          <div className="space-y-4">
            <label className="flex items-center space-x-3 cursor-pointer group">
              <div className="relative flex items-center">
                <input
                  type="checkbox"
                  checked={emailSettings.orderConfirmationEnabled}
                  onChange={(e) => setEmailSettings({ ...emailSettings, orderConfirmationEnabled: e.target.checked })}
                  className="sr-only peer"
                />
                <div className="w-11 h-6 bg-gray-200 peer-focus:outline-none rounded-full peer peer-checked:after:translate-x-full peer-checked:after:border-white after:content-[''] after:absolute after:top-[2px] after:left-[2px] after:bg-white after:border-gray-300 after:border after:rounded-full after:h-5 after:w-5 after:transition-all peer-checked:bg-black"></div>
              </div>
              <span className="text-sm font-medium text-gray-700 group-hover:text-black transition-colors">
                Send order confirmation emails to customers
              </span>
            </label>

            <label className="flex items-center space-x-3 cursor-pointer group">
              <div className="relative flex items-center">
                <input
                  type="checkbox"
                  checked={emailSettings.shippingUpdateEnabled}
                  onChange={(e) => setEmailSettings({ ...emailSettings, shippingUpdateEnabled: e.target.checked })}
                  className="sr-only peer"
                />
                <div className="w-11 h-6 bg-gray-200 peer-focus:outline-none rounded-full peer peer-checked:after:translate-x-full peer-checked:after:border-white after:content-[''] after:absolute after:top-[2px] after:left-[2px] after:bg-white after:border-gray-300 after:border after:rounded-full after:h-5 after:w-5 after:transition-all peer-checked:bg-black"></div>
              </div>
              <span className="text-sm font-medium text-gray-700 group-hover:text-black transition-colors">
                Send shipping update emails to customers
              </span>
            </label>
          </div>
        </section>

        {/* Telegram Notifications */}
        <section className="bg-white rounded-3xl border border-gray-100 p-8 shadow-sm">
          <div className="flex items-center space-x-3 mb-6">
            <div className="p-2 bg-sky-50 text-sky-600 rounded-xl">
              <Mail size={20} />
            </div>
            <h2 className="text-xl font-bold">Telegram Notifications (Server-Side)</h2>
          </div>

          <div className="space-y-6">
            <label className="flex items-center space-x-3 cursor-pointer group">
              <div className="relative flex items-center">
                <input
                  type="checkbox"
                  checked={telegramSettings.enabled}
                  onChange={(e) => setTelegramSettings({ ...telegramSettings, enabled: e.target.checked })}
                  className="sr-only peer"
                />
                <div className="w-11 h-6 bg-gray-200 peer-focus:outline-none rounded-full peer peer-checked:after:translate-x-full peer-checked:after:border-white after:content-[''] after:absolute after:top-[2px] after:left-[2px] after:bg-white after:border-gray-300 after:border after:rounded-full after:h-5 after:w-5 after:transition-all peer-checked:bg-black"></div>
              </div>
              <span className="text-sm font-medium text-gray-700 group-hover:text-black transition-colors">
                Enable Telegram Bot Notifications
              </span>
            </label>

            <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
              <div className="space-y-2">
                <label className="text-sm font-bold text-gray-700">
                  Bot Token {telegramSettings.hasBotToken ? '(Saved — leave blank to keep)' : ''}
                </label>
                <input
                  type="password"
                  value={telegramSettings.botToken}
                  onChange={(e) => setTelegramSettings({ ...telegramSettings, botToken: e.target.value })}
                  placeholder={telegramSettings.hasBotToken ? '•••••••• (unchanged)' : '123456:ABC-DEF...'}
                  className="w-full px-4 py-3 rounded-xl border border-gray-200 focus:outline-none focus:ring-1 focus:ring-black"
                />
              </div>
              <div className="space-y-2">
                <label className="text-sm font-bold text-gray-700">Bot Username (without @)</label>
                <input
                  type="text"
                  value={telegramSettings.botUsername}
                  onChange={(e) => setTelegramSettings({ ...telegramSettings, botUsername: e.target.value })}
                  placeholder="NalaLuxeBot"
                  className="w-full px-4 py-3 rounded-xl border border-gray-200 focus:outline-none focus:ring-1 focus:ring-black"
                />
              </div>
              <div className="space-y-2">
                <label className="text-sm font-bold text-gray-700">Admin Chat ID</label>
                <input
                  type="text"
                  value={telegramSettings.adminChatId}
                  onChange={(e) => setTelegramSettings({ ...telegramSettings, adminChatId: e.target.value })}
                  placeholder="-100123456789"
                  className="w-full px-4 py-3 rounded-xl border border-gray-200 focus:outline-none focus:ring-1 focus:ring-black"
                />
              </div>
            </div>

            <div className="pt-4 border-t border-gray-100 flex flex-col sm:flex-row gap-4">
              <button
                type="button"
                onClick={handleSetWebhook}
                disabled={settingWebhook || (!telegramSettings.hasBotToken && !telegramSettings.botToken)}
                className="flex items-center justify-center space-x-2 px-6 py-3 bg-sky-500 text-white rounded-xl font-bold text-sm hover:bg-sky-600 transition-all disabled:opacity-50 disabled:cursor-not-allowed"
              >
                {settingWebhook ? <Loader2 size={18} className="animate-spin" /> : <Globe size={18} />}
                <span>Set Webhook URL</span>
              </button>
              <p className="text-[11px] text-gray-400 italic flex-1 self-center">
                Saves and registers the webhook through the server API so your bot token is never exposed to the browser.
              </p>
            </div>
          </div>
        </section>

        {message && (
          <motion.div
            initial={{ opacity: 0, y: 10 }}
            animate={{ opacity: 1, y: 0 }}
            className={`p-4 rounded-2xl text-sm font-medium ${
              message.type === 'success' ? 'bg-emerald-50 text-emerald-600' : 'bg-red-50 text-red-600'
            }`}
          >
            {message.text}
          </motion.div>
        )}

        <div className="flex justify-end">
          <button
            type="submit"
            disabled={saving}
            className="flex items-center space-x-2 bg-black text-white px-8 py-4 rounded-full font-bold hover:bg-gray-800 transition-all disabled:opacity-50"
          >
            {saving ? <Loader2 className="animate-spin" size={20} /> : <Save size={20} />}
            <span>{saving ? 'Saving...' : 'Save Settings'}</span>
          </button>
        </div>
      </form>
    </div>
  );
}
