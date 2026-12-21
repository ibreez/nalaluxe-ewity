import { authFetch } from '../utils/apiClient';

export async function sendOrderConfirmation(order: { id: string }, _userEmail?: string) {
  try {
    const response = await authFetch('/api/send-email', {
      method: 'POST',
      body: JSON.stringify({
        orderId: order.id,
        eventType: 'order_confirmation',
      }),
    });
    if (!response.ok) {
      const err = await response.json().catch(() => ({}));
      console.warn('Order confirmation email skipped/failed:', err.error || response.status);
    }
  } catch (error) {
    console.error('Error triggering order confirmation email:', error);
  }
}

export async function sendShippingUpdate(order: { id: string }, _userEmail?: string) {
  try {
    const response = await authFetch('/api/send-email', {
      method: 'POST',
      body: JSON.stringify({
        orderId: order.id,
        eventType: 'shipping_update',
      }),
    });
    if (!response.ok) {
      const err = await response.json().catch(() => ({}));
      console.warn('Shipping update email skipped/failed:', err.error || response.status);
    }
  } catch (error) {
    console.error('Error triggering shipping update email:', error);
  }
}
