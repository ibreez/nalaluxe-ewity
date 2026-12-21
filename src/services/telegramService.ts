import { authFetch } from '../utils/apiClient';

export const notifyNewOrder = async (order: { id: string; total?: number; customerName?: string }) => {
  try {
    const response = await authFetch('/api/telegram/notify', {
      method: 'POST',
      body: JSON.stringify({
        orderId: order.id,
        eventType: 'new_order',
      }),
    });
    if (!response.ok) {
      const err = await response.json().catch(() => ({}));
      console.warn('Telegram new order notification skipped/failed:', err.error || response.status);
    }
  } catch (error) {
    console.error('Failed to trigger Telegram new order notification:', error);
  }
};

export const notifyPaymentVerified = async (orderId: string, _customerChatId?: string) => {
  try {
    const response = await authFetch('/api/telegram/notify', {
      method: 'POST',
      body: JSON.stringify({
        orderId,
        eventType: 'payment_verified',
      }),
    });
    if (!response.ok) {
      const err = await response.json().catch(() => ({}));
      console.warn('Telegram payment verified notification skipped/failed:', err.error || response.status);
    }
  } catch (error) {
    console.error('Failed to trigger Telegram payment notification:', error);
  }
};

export const notifyOrderShipped = async (orderId: string, _customerChatId?: string) => {
  try {
    const response = await authFetch('/api/telegram/notify', {
      method: 'POST',
      body: JSON.stringify({
        orderId,
        eventType: 'order_shipped',
      }),
    });
    if (!response.ok) {
      const err = await response.json().catch(() => ({}));
      console.warn('Telegram shipped notification skipped/failed:', err.error || response.status);
    }
  } catch (error) {
    console.error('Failed to trigger Telegram shipped notification:', error);
  }
};
