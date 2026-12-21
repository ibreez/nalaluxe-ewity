import { createSlice, PayloadAction } from '@reduxjs/toolkit';

interface UIState {
  isDirty: boolean;
  isMiniCartOpen: boolean;
}

const initialState: UIState = {
  isDirty: false,
  isMiniCartOpen: false,
};

const uiSlice = createSlice({
  name: 'ui',
  initialState,
  reducers: {
    setIsDirty: (state, action: PayloadAction<boolean>) => {
      state.isDirty = action.payload;
    },
    setMiniCartOpen: (state, action: PayloadAction<boolean>) => {
      state.isMiniCartOpen = action.payload;
    },
  },
});

export const { setIsDirty, setMiniCartOpen } = uiSlice.actions;
export default uiSlice.reducer;
