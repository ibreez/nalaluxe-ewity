import { createSlice, PayloadAction } from '@reduxjs/toolkit';

interface CartItem {
  id: string;
  cartItemId: string; // Unique ID for the item in the cart (id + variant details)
  name: string;
  price: number;
  quantity: number;
  image: string;
  variant?: Record<string, any>;
}

interface CartState {
  items: CartItem[];
  total: number;
}

const CART_STORAGE_KEY = 'nalaluxe_cart_v1';

function calculateTotal(items: CartItem[]): number {
  return Number(items.reduce((acc, item) => acc + item.price * item.quantity, 0).toFixed(2));
}

function loadPersistedCart(): CartState {
  if (typeof window === 'undefined') {
    return { items: [], total: 0 };
  }
  try {
    const raw = window.localStorage.getItem(CART_STORAGE_KEY);
    if (!raw) return { items: [], total: 0 };
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return { items: [], total: 0 };
    const items: CartItem[] = parsed
      .filter(
        (item): item is CartItem =>
          Boolean(item) &&
          typeof item.id === 'string' &&
          typeof item.cartItemId === 'string' &&
          typeof item.name === 'string' &&
          typeof item.price === 'number' &&
          Number.isFinite(item.price) &&
          item.price >= 0 &&
          typeof item.quantity === 'number' &&
          Number.isInteger(item.quantity) &&
          item.quantity > 0 &&
          item.quantity <= 500
      )
      .slice(0, 100);
    return { items, total: calculateTotal(items) };
  } catch {
    return { items: [], total: 0 };
  }
}

function persistCart(items: CartItem[]) {
  if (typeof window === 'undefined') return;
  try {
    if (items.length === 0) {
      window.localStorage.removeItem(CART_STORAGE_KEY);
    } else {
      window.localStorage.setItem(CART_STORAGE_KEY, JSON.stringify(items));
    }
  } catch {
    // Ignore storage quota or private-mode errors
  }
}

const initialState: CartState = loadPersistedCart();

const cartSlice = createSlice({
  name: 'cart',
  initialState,
  reducers: {
    addToCart: (state, action: PayloadAction<Omit<CartItem, 'cartItemId'>>) => {
      const { id, variant } = action.payload;
      const variantKey = variant ? Object.values(variant).join('-') : '';
      const cartItemId = `${id}-${variantKey}`;

      const existingItem = state.items.find(item => item.cartItemId === cartItemId);
      if (existingItem) {
        existingItem.quantity = Math.min(500, existingItem.quantity + action.payload.quantity);
      } else {
        state.items.push({ ...action.payload, cartItemId });
      }
      state.total = calculateTotal(state.items);
      persistCart(state.items);
    },
    removeFromCart: (state, action: PayloadAction<string>) => {
      state.items = state.items.filter(item => item.cartItemId !== action.payload);
      state.total = calculateTotal(state.items);
      persistCart(state.items);
    },
    updateQuantity: (state, action: PayloadAction<{ cartItemId: string; quantity: number }>) => {
      const item = state.items.find(item => item.cartItemId === action.payload.cartItemId);
      if (item) {
        item.quantity = Math.max(1, Math.min(500, Math.floor(action.payload.quantity)));
      }
      state.total = calculateTotal(state.items);
      persistCart(state.items);
    },
    clearCart: (state) => {
      state.items = [];
      state.total = 0;
      persistCart([]);
    },
  },
});

export const { addToCart, removeFromCart, updateQuantity, clearCart } = cartSlice.actions;
export default cartSlice.reducer;
