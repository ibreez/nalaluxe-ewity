import React from 'react';
import { useSelector, useDispatch } from 'react-redux';
import { RootState } from '../redux/store';
import { setMiniCartOpen } from '../redux/slices/uiSlice';
import { removeFromCart, updateQuantity } from '../redux/slices/cartSlice';
import { motion, AnimatePresence } from 'motion/react';
import { X, ShoppingBag, Trash2, Plus, Minus, ArrowRight } from 'lucide-react';
import { Link, useNavigate } from 'react-router-dom';

export default function MiniCart() {
  const { isMiniCartOpen } = useSelector((state: RootState) => state.ui);
  const { items } = useSelector((state: RootState) => state.cart);
  const dispatch = useDispatch();
  const navigate = useNavigate();

  const total = items.reduce((sum, item) => sum + (item.price * item.quantity), 0);

  return (
    <AnimatePresence>
      {isMiniCartOpen && (
        <>
          {/* Backdrop */}
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            onClick={() => dispatch(setMiniCartOpen(false))}
            className="fixed inset-0 bg-black/40 backdrop-blur-sm z-[200]"
          />

          {/* Drawer */}
          <motion.div
            initial={{ x: '100%' }}
            animate={{ x: 0 }}
            exit={{ x: '100%' }}
            transition={{ type: 'spring', damping: 25, stiffness: 200 }}
            className="fixed top-0 right-0 bottom-0 w-full max-w-md bg-[#F8F7F5] z-[210] shadow-2xl flex flex-col"
          >
            <div className="p-6 flex justify-between items-center border-b border-black/5">
              <div className="flex items-center gap-3">
                <ShoppingBag size={20} className="text-[#1A1A1A]" />
                <h2 className="text-sm font-bold uppercase tracking-[0.2em] text-[#1A1A1A]">Your Bag ({items.length})</h2>
              </div>
              <button 
                onClick={() => dispatch(setMiniCartOpen(false))}
                className="p-2 hover:bg-black/5 rounded-full transition-colors"
              >
                <X size={20} className="text-[#1A1A1A]" />
              </button>
            </div>

            <div className="flex-1 overflow-y-auto p-6 space-y-8 no-scrollbar">
              {items.length === 0 ? (
                <div className="h-full flex flex-col items-center justify-center text-center space-y-4">
                  <div className="w-16 h-16 bg-black/5 rounded-full flex items-center justify-center">
                    <ShoppingBag size={24} className="text-[#7A7A7A]" strokeWidth={1} />
                  </div>
                  <p className="text-[#7A7A7A] font-serif italic">Your bag is currently empty.</p>
                  <button 
                    onClick={() => dispatch(setMiniCartOpen(false))}
                    className="text-xs font-bold uppercase tracking-widest border-b border-black pb-1 hover:text-[#7A7A7A] hover:border-[#7A7A7A] transition-all"
                  >
                    Start Shopping
                  </button>
                </div>
              ) : (
                <div className="space-y-6">
                  {items.map((item) => (
                    <div key={item.cartItemId} className="flex gap-4 group">
                      <div className="w-24 aspect-[3/4] bg-white rounded-lg overflow-hidden shrink-0">
                        {item.image ? (
                          <img 
                            src={item.image} 
                            alt={item.name} 
                            className="w-full h-full object-cover"
                            referrerPolicy="no-referrer"
                          />
                        ) : null}
                      </div>
                      <div className="flex-1 flex flex-col justify-between py-1">
                        <div>
                          <div className="flex justify-between items-start">
                            <h3 className="text-sm font-bold text-[#1A1A1A] leading-tight">{item.name}</h3>
                            <button 
                              onClick={() => dispatch(removeFromCart(item.cartItemId))}
                              className="text-[#7A7A7A] hover:text-red-600 transition-colors"
                            >
                              <Trash2 size={14} />
                            </button>
                          </div>
                          {item.variant && (
                            <p className="text-[10px] text-[#7A7A7A] uppercase tracking-widest mt-1">
                              {item.variant.size} / {item.variant.color}
                            </p>
                          )}
                        </div>
                        
                        <div className="flex justify-between items-end">
                          <div className="flex items-center border border-black/10 rounded-full px-2 py-1">
                            <button 
                              onClick={() => dispatch(updateQuantity({ cartItemId: item.cartItemId, quantity: Math.max(1, item.quantity - 1) }))}
                              className="p-1 hover:text-[#7A7A7A] transition-colors"
                            >
                              <Minus size={12} />
                            </button>
                            <span className="text-xs font-bold w-8 text-center">{item.quantity}</span>
                            <button 
                              onClick={() => dispatch(updateQuantity({ cartItemId: item.cartItemId, quantity: item.quantity + 1 }))}
                              className="p-1 hover:text-[#7A7A7A] transition-colors"
                            >
                              <Plus size={12} />
                            </button>
                          </div>
                          <p className="text-sm font-bold text-[#1A1A1A]">
                            <span className="text-[10px] font-normal text-[#7A7A7A] mr-1">MVR</span>
                            {item.price * item.quantity}
                          </p>
                        </div>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>

            {items.length > 0 && (
              <div className="p-6 bg-white border-t border-black/5 space-y-4">
                <div className="flex justify-between items-center">
                  <span className="text-xs font-bold uppercase tracking-widest text-[#7A7A7A]">Subtotal</span>
                  <span className="text-lg font-bold text-[#1A1A1A]">
                    <span className="text-xs font-normal text-[#7A7A7A] mr-1">MVR</span>
                    {total}
                  </span>
                </div>
                <p className="text-[10px] text-[#7A7A7A] text-center italic">Shipping and taxes calculated at checkout.</p>
                <div className="grid grid-cols-2 gap-3">
                  <Link 
                    to="/cart"
                    onClick={() => dispatch(setMiniCartOpen(false))}
                    className="flex items-center justify-center py-4 border border-black rounded-full text-[10px] font-bold uppercase tracking-widest hover:bg-black hover:text-white transition-all"
                  >
                    View Bag
                  </Link>
                  <button 
                    onClick={() => {
                      dispatch(setMiniCartOpen(false));
                      navigate('/cart');
                    }}
                    className="flex items-center justify-center py-4 bg-[#1A1A1A] text-white rounded-full text-[10px] font-bold uppercase tracking-widest hover:bg-black transition-all group"
                  >
                    <span>Checkout</span>
                    <ArrowRight size={14} className="ml-2 group-hover:translate-x-1 transition-transform" />
                  </button>
                </div>
              </div>
            )}
          </motion.div>
        </>
      )}
    </AnimatePresence>
  );
}
