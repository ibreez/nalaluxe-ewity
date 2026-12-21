import { authFetch } from '../utils/apiClient';

export async function verifyReceiptAmount(base64Image: string, expectedAmount: number): Promise<{
  isValid: boolean;
  extractedAmount: number;
  reference?: string;
  date?: string;
  from?: string;
  reason?: string;
  serviceError?: boolean;
}> {
  try {
    const response = await authFetch('/api/verify-receipt', {
      method: 'POST',
      body: JSON.stringify({ base64Image, expectedAmount }),
    });

    if (!response.ok) {
      const errorData = await response.json().catch(() => ({}));
      return {
        isValid: false,
        extractedAmount: 0,
        serviceError: true,
        reason: errorData.reason || errorData.error || 'Verification failed. Please ensure you are signed in and try again.',
      };
    }

    return await response.json();
  } catch (e) {
    console.error('Receipt verification error:', e);
    return {
      isValid: false,
      extractedAmount: 0,
      serviceError: true,
      reason: 'Verification failed. Please ensure the image is clear and shows the total amount.',
    };
  }
}
