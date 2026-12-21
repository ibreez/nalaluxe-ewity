import { createSlice, PayloadAction, createAsyncThunk } from '@reduxjs/toolkit';
import { doc, updateDoc, arrayUnion, arrayRemove, getDoc } from 'firebase/firestore';
import { db } from '../../firebase';

interface WishlistItem {
  id: string;
  name: string;
  price: number;
  image: string;
}

interface WishlistState {
  items: WishlistItem[];
  loading: boolean;
  error: string | null;
}

const initialState: WishlistState = {
  items: [],
  loading: false,
  error: null,
};

// Async thunk to sync wishlist with Firestore
export const syncWishlist = createAsyncThunk(
  'wishlist/sync',
  async (userId: string) => {
    const userDoc = await getDoc(doc(db, 'users', userId));
    if (userDoc.exists()) {
      return userDoc.data().wishlist || [];
    }
    return [];
  }
);

// Async thunk to add item to wishlist in Firestore
export const addToWishlistAsync = createAsyncThunk(
  'wishlist/add',
  async ({ userId, item }: { userId: string; item: WishlistItem }) => {
    const userRef = doc(db, 'users', userId);
    await updateDoc(userRef, {
      wishlist: arrayUnion(item)
    });
    return item;
  }
);

// Async thunk to remove item from wishlist in Firestore
export const removeFromWishlistAsync = createAsyncThunk(
  'wishlist/remove',
  async ({ userId, item }: { userId: string; item: WishlistItem }) => {
    const userRef = doc(db, 'users', userId);
    await updateDoc(userRef, {
      wishlist: arrayRemove(item)
    });
    return item.id;
  }
);

const wishlistSlice = createSlice({
  name: 'wishlist',
  initialState,
  reducers: {
    setWishlist: (state, action: PayloadAction<WishlistItem[]>) => {
      state.items = action.payload;
    },
    clearWishlist: (state) => {
      state.items = [];
    }
  },
  extraReducers: (builder) => {
    builder
      .addCase(syncWishlist.pending, (state) => {
        state.loading = true;
      })
      .addCase(syncWishlist.fulfilled, (state, action) => {
        state.loading = false;
        state.items = action.payload;
      })
      .addCase(syncWishlist.rejected, (state, action) => {
        state.loading = false;
        state.error = action.error.message || 'Failed to sync wishlist';
      })
      .addCase(addToWishlistAsync.fulfilled, (state, action) => {
        if (!state.items.find(i => i.id === action.payload.id)) {
          state.items.push(action.payload);
        }
      })
      .addCase(removeFromWishlistAsync.fulfilled, (state, action) => {
        state.items = state.items.filter(i => i.id !== action.payload);
      });
  },
});

export const { setWishlist, clearWishlist } = wishlistSlice.actions;
export default wishlistSlice.reducer;
