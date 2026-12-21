import { useSelector, useDispatch } from 'react-redux';
import { RootState } from '../redux/store';
import { removeFromCart, updateQuantity, clearCart } from '../redux/slices/cartSlice';
import { Link, useNavigate } from 'react-router-dom';
import { Trash2, Plus, Minus, ArrowRight, ShoppingBag, Loader2, CreditCard, Banknote, Upload, CheckCircle2, AlertCircle, MapPin } from 'lucide-react';
import { motion, AnimatePresence } from 'motion/react';
import { doc, collection, getDoc, query, where, getDocs, Timestamp } from 'firebase/firestore';
import { db } from '../firebase';
import { useState, useRef, ChangeEvent, useEffect, useCallback } from 'react';
import { sendOrderConfirmation } from '../services/emailService';
import { verifyReceiptAmount } from '../services/paymentService';
import { notifyNewOrder } from '../services/telegramService';
import AddressForm, { AddressData } from '../components/AddressForm';
import BannerDisplay from '../components/BannerDisplay';
import Breadcrumbs from '../components/Breadcrumbs';
import { Tag, X as CloseIcon, Percent } from 'lucide-react';
import { PaymentMethodOption, PaymentProviderId } from '../types';

export default function CartPage() {
  const { items, total } = useSelector((state: RootState) => state.cart);
  const { user } = useSelector((state: RootState) => state.auth);
  const dispatch = useDispatch();
  const navigate = useNavigate();
  const [checkingOut, setCheckingOut] = useState(false);
  const [fulfilmentType, setFulfilmentType] = useState<'delivery' | 'pickup'>('delivery');
  const [paymentMethod, setPaymentMethod] = useState<PaymentProviderId>('cod');
  const [paymentMethods, setPaymentMethods] = useState<PaymentMethodOption[]>([]);
  const [receiptPreview, setReceiptPreview] = useState<string | null>(null);
  const [isVerifying, setIsVerifying] = useState(false);
  const [receiptDetails, setReceiptDetails] = useState<{ reference?: string; date?: string; from?: string } | null>(null);
  const [verificationError, setVerificationError] = useState<string | null>(null);
  const [agreedToTerms, setAgreedToTerms] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [selectedCartItemIds, setSelectedCartItemIds] = useState<string[]>(items.map(i => i.cartItemId));
  const [shippingAddress, setShippingAddress] = useState<AddressData | null>(null);
  const [saveAddressToProfile, setSaveAddressToProfile] = useState(false);
  const [isLoadingAddress, setIsLoadingAddress] = useState(false);
  const [isUsingSavedAddress, setIsUsingSavedAddress] = useState(false);
  const [discountCode, setDiscountCode] = useState('');
  const [appliedDiscount, setAppliedDiscount] = useState<any | null>(null);
  const [isValidatingDiscount, setIsValidatingDiscount] = useState(false);
  const [discountError, setDiscountError] = useState<string | null>(null);
  const [allDiscounts, setAllDiscounts] = useState<any[]>([]);
  const fileInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const fetchDiscounts = async () => {
      try {
        const q = query(collection(db, 'discountCodes'), where('isActive', '==', true));
        const querySnapshot = await getDocs(q);
        const discounts = querySnapshot.docs.map(doc => ({ id: doc.id, ...doc.data() }));
        setAllDiscounts(discounts);
      } catch (error) {
        console.error("Error fetching discounts:", error);
      }
    };
    fetchDiscounts();

    const fetchPaymentMethods = async () => {
      try {
        const res = await fetch('/api/payments/methods');
        if (!res.ok) return;
        const data = await res.json();
        if (Array.isArray(data.methods)) {
          setPaymentMethods(data.methods);
          const available = (data.methods as PaymentMethodOption[]).filter((m) => m.available);
          if (available.length > 0 && !available.some((m) => m.id === 'cod')) {
            setPaymentMethod(available[0].id);
          }
        }
      } catch (err) {
        console.error('Error fetching payment methods:', err);
      }
    };
    fetchPaymentMethods();
  }, []);

  useEffect(() => {
    if (user) {
      const fetchSavedAddress = async () => {
        setIsLoadingAddress(true);
        try {
          const userRef = doc(db, 'users', user.uid);
          const userSnap = await getDoc(userRef);
          if (userSnap.exists() && userSnap.data().address) {
            setShippingAddress(userSnap.data().address);
            setIsUsingSavedAddress(true);
          }
        } catch (error) {
          console.error("Error fetching saved address:", error);
        } finally {
          setIsLoadingAddress(false);
        }
      };
      fetchSavedAddress();
    }
  }, [user]);

  const pendingAutoApplyRef = useRef<string | null>(null);

  useEffect(() => {
    const pendingCode = sessionStorage.getItem('pendingDiscountCode');
    if (pendingCode) {
      pendingAutoApplyRef.current = pendingCode;
      setDiscountCode(pendingCode);
      sessionStorage.removeItem('pendingDiscountCode');
    }

    const handleApplyDiscountEvent = (e: Event) => {
      const code = (e as CustomEvent<string>).detail;
      if (typeof code === 'string' && code.trim()) {
        pendingAutoApplyRef.current = code;
        setDiscountCode(code);
      }
    };

    window.addEventListener('applyDiscount', handleApplyDiscountEvent);
    return () => window.removeEventListener('applyDiscount', handleApplyDiscountEvent);
  }, []);

  // Auto-apply discount only when explicitly queued via banner event or sessionStorage
  useEffect(() => {
    const queued = pendingAutoApplyRef.current;
    if (queued && discountCode === queued && !appliedDiscount && !isValidatingDiscount) {
      pendingAutoApplyRef.current = null;
      handleApplyDiscount(queued);
    }
  }, [discountCode, appliedDiscount, isValidatingDiscount]);

  const selectedItems = items.filter(item => selectedCartItemIds.includes(item.cartItemId));
  const selectedTotal = selectedItems.reduce((sum, item) => sum + (item.price * item.quantity), 0);

  // Smart Discount Recommender Logic
  const getBestDiscount = useCallback(() => {
    const now = Timestamp.now();
    const eligibleDiscounts = allDiscounts.filter(d => {
      const isWithinDate = now >= d.startDate && now <= d.endDate;
      const isWithinUsage = !d.usageLimit || d.usageCount < d.usageLimit;
      const isWithinMinAmount = !d.minOrderAmount || selectedTotal >= d.minOrderAmount;
      return isWithinDate && isWithinUsage && isWithinMinAmount;
    });

    if (eligibleDiscounts.length === 0) return null;

    // Sort by value (descending) to find the best one
    return eligibleDiscounts.sort((a, b) => {
      const valA = a.type === 'percentage' ? (selectedTotal * (a.value / 100)) : a.value;
      const valB = b.type === 'percentage' ? (selectedTotal * (b.value / 100)) : b.value;
      return valB - valA;
    })[0];
  }, [allDiscounts, selectedTotal]);

  const bestDiscount = getBestDiscount();

  // Find the next threshold for progress message
  const nextDiscount = allDiscounts
    .filter(d => {
      const now = Timestamp.now();
      const isWithinDate = now >= d.startDate && now <= d.endDate;
      const isWithinUsage = !d.usageLimit || d.usageCount < d.usageLimit;
      return isWithinDate && isWithinUsage && d.minOrderAmount > selectedTotal;
    })
    .sort((a, b) => a.minOrderAmount - b.minOrderAmount)[0];

  // Automatic Validation (Edge Case): Remove discount if subtotal drops below threshold
  useEffect(() => {
    if (appliedDiscount && appliedDiscount.minOrderAmount && selectedTotal < appliedDiscount.minOrderAmount) {
      setAppliedDiscount(null);
      setError(`The discount code ${appliedDiscount.code} has been removed as your subtotal is now below the minimum required amount.`);
      // Clear error after 5 seconds
      setTimeout(() => setError(null), 5000);
    }
  }, [selectedTotal, appliedDiscount]);

  const discountAmount = appliedDiscount 
    ? (appliedDiscount.type === 'percentage' 
        ? (selectedTotal * (appliedDiscount.value / 100)) 
        : appliedDiscount.value)
    : 0;
  const finalTotal = Math.max(0, selectedTotal - discountAmount);

  const handleApplyDiscount = async (codeToApply?: string | React.MouseEvent) => {
    const code = typeof codeToApply === 'string' ? codeToApply : discountCode;
    if (!code.trim()) return;
    
    setIsValidatingDiscount(true);
    setDiscountError(null);
    
    try {
      const q = query(collection(db, 'discountCodes'), where('code', '==', code.toUpperCase().trim()));
      const querySnapshot = await getDocs(q);
      
      if (querySnapshot.empty) {
        setDiscountError("Invalid discount code.");
        setAppliedDiscount(null);
        return;
      }

      const discountData = { id: querySnapshot.docs[0].id, ...querySnapshot.docs[0].data() } as any;
      const now = Timestamp.now();

      if (!discountData.isActive) {
        setDiscountError("This discount code is no longer active.");
        setAppliedDiscount(null);
        return;
      }

      if (now < discountData.startDate || now > discountData.endDate) {
        setDiscountError("This discount code has expired or is not yet valid.");
        setAppliedDiscount(null);
        return;
      }

      if (discountData.usageLimit && discountData.usageCount >= discountData.usageLimit) {
        setDiscountError("This discount code has reached its usage limit.");
        setAppliedDiscount(null);
        return;
      }

      if (discountData.minOrderAmount && selectedTotal < discountData.minOrderAmount) {
        setDiscountError(`Minimum order amount of MVR ${discountData.minOrderAmount} required for this code.`);
        setAppliedDiscount(null);
        return;
      }

      setAppliedDiscount(discountData);
      setDiscountCode('');
    } catch (error) {
      console.error("Error validating discount:", error);
      setDiscountError("Failed to validate discount code.");
    } finally {
      setIsValidatingDiscount(false);
    }
  };

  const handleRemoveDiscount = () => {
    setAppliedDiscount(null);
    setDiscountError(null);
  };

  const toggleItemSelection = (cartItemId: string) => {
    setSelectedCartItemIds(prev => 
      prev.includes(cartItemId) 
        ? prev.filter(id => id !== cartItemId) 
        : [...prev, cartItemId]
    );
  };

  const toggleAllSelection = () => {
    if (selectedCartItemIds.length === items.length) {
      setSelectedCartItemIds([]);
    } else {
      setSelectedCartItemIds(items.map(i => i.cartItemId));
    }
  };

  const handleFileChange = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (file) {
      if (file.size > 10 * 1024 * 1024) {
        setError("The image is too large. Please select a file under 10MB.");
        return;
      }

      const reader = new FileReader();
      reader.onloadend = async () => {
        const img = new Image();
        img.onload = async () => {
          const canvas = document.createElement('canvas');
          let width = img.width;
          let height = img.height;
          const MAX_WIDTH = 1200;
          const MAX_HEIGHT = 1200;

          if (width > height) {
            if (width > MAX_WIDTH) {
              height *= MAX_WIDTH / width;
              width = MAX_WIDTH;
            }
          } else {
            if (height > MAX_HEIGHT) {
              width *= MAX_HEIGHT / height;
              height = MAX_HEIGHT;
            }
          }

          canvas.width = width;
          canvas.height = height;
          const ctx = canvas.getContext('2d');
          ctx?.drawImage(img, 0, 0, width, height);
          const compressedDataUrl = canvas.toDataURL('image/jpeg', 0.7);
          setReceiptPreview(compressedDataUrl);
          setReceiptDetails(null);
          setVerificationError(null);
          setError(null);

          // Start AI Verification immediately after upload
          setIsVerifying(true);
          try {
            const verification = await verifyReceiptAmount(compressedDataUrl, selectedTotal);
            if (verification.isValid) {
              setReceiptDetails({
                reference: verification.reference,
                date: verification.date,
                from: verification.from
              });
              setVerificationError(null);
            } else if (verification.serviceError) {
              setVerificationError(
                verification.reason || 'Receipt verification is temporarily unavailable. Please try again.'
              );
            } else {
              const extracted = verification.extractedAmount || 0;
              const msg = `Amount Mismatch: AI found MVR ${extracted.toFixed(2)} on receipt, but your order total is MVR ${selectedTotal.toFixed(2)}. Please upload a correct receipt.`;
              setVerificationError(msg);
            }
          } catch (err) {
            console.error("Verification error:", err);
            setVerificationError("AI could not read this receipt clearly. Please try a clearer photo.");
          } finally {
            setIsVerifying(false);
          }
        };
        img.src = reader.result as string;
      };
      reader.readAsDataURL(file);
    }
  };

  const handleCheckout = async () => {
    if (!user) {
      navigate('/login');
      return;
    }

    if (selectedItems.length === 0) {
      setError("Please select at least one item to checkout.");
      return;
    }

    if (paymentMethod === 'bank_transfer' && !receiptPreview) {
      setError("Please upload your payment receipt for bank transfer.");
      return;
    }

    if (
      !shippingAddress ||
      !shippingAddress.fullName ||
      !shippingAddress.phoneNumber ||
      (fulfilmentType === 'delivery' && (!shippingAddress.streetAddress || !shippingAddress.island))
    ) {
      setError(
        fulfilmentType === 'pickup'
          ? 'Please enter your full name and 7-digit mobile number for store pickup.'
          : 'Please complete your shipping information.'
      );
      return;
    }

    if (!/^\d{7}$/.test(shippingAddress.phoneNumber)) {
      setError("Please enter a valid 7-digit Maldives phone number.");
      return;
    }

    setCheckingOut(true);
    setError(null);
    try {
      let receiptUrl = '';

      if (paymentMethod === 'bank_transfer' && receiptPreview) {
        if (!receiptDetails) {
          setError("Please wait for receipt verification to complete.");
          setCheckingOut(false);
          return;
        }
        receiptUrl = receiptPreview;
      }

      const idempotencyKey =
        typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
          ? crypto.randomUUID().replace(/[^a-zA-Z0-9_-]/g, '')
          : `${Date.now()}_${Math.random().toString(36).slice(2, 12)}`;

      const { authFetch } = await import('../utils/apiClient');

      // Pre-checkout authoritative validation (Ewity POST /validate when configured, else Firestore)
      const validateRes = await authFetch('/api/orders/validate', {
        method: 'POST',
        body: JSON.stringify({
          fulfilmentType,
          items: selectedItems.map(item => ({
            productId: item.id,
            quantity: item.quantity,
            expectedPrice: item.price,
            variant: item.variant || null,
          })),
        }),
      });
      const validationData = await validateRes.json().catch(() => ({}));
      if (!validateRes.ok) {
        throw new Error(validationData.error || 'Unable to validate your bag right now.');
      }
      if (validationData.blocking) {
        const message =
          Array.isArray(validationData.errors) && validationData.errors.length > 0
            ? validationData.errors.join(' ')
            : 'Some items in your bag changed price or are unavailable. Please review your selection before ordering.';
        throw new Error(message);
      }

      const response = await authFetch('/api/orders/create', {
        method: 'POST',
        body: JSON.stringify({
          items: selectedItems.map(item => ({
            productId: item.id,
            quantity: item.quantity,
            variant: item.variant || null,
          })),
          paymentMethod,
          fulfilmentType,
          discountCode: appliedDiscount?.code || null,
          receiptUrl: receiptUrl || null,
          shippingAddress: {
            fullName: shippingAddress.fullName || '',
            phoneNumber: shippingAddress.phoneNumber || '',
            streetAddress:
              fulfilmentType === 'pickup'
                ? shippingAddress.streetAddress || 'Store Pickup'
                : shippingAddress.streetAddress || '',
            island:
              fulfilmentType === 'pickup'
                ? shippingAddress.island || 'Male'
                : shippingAddress.island || '',
            boatName: shippingAddress.boatName || null,
            message: shippingAddress.message || null,
          },
          idempotencyKey,
          saveAddressToProfile:
            fulfilmentType === 'delivery' && (saveAddressToProfile || !isUsingSavedAddress),
        }),
      });

      const result = await response.json().catch(() => ({}));
      if (!response.ok) {
        throw new Error(result.error || "Checkout failed. Please try again.");
      }

      const orderId = result.orderId;
      const serverTotal = Number(result.total ?? finalTotal);
      const serverItems = Array.isArray(result.items) ? result.items : selectedItems;

      if (orderId) {
        sendOrderConfirmation({ id: orderId });
        notifyNewOrder({ id: orderId });
      }

      selectedCartItemIds.forEach(id => dispatch(removeFromCart(id)));

      navigate('/order-success', {
        state: {
          orderId,
          orderNumber: result.orderNumber || null,
          total: serverTotal,
          paymentMethod: result.paymentMethod || paymentMethod,
          paymentStatus: result.paymentStatus || 'pending',
          paymentReference: result.paymentReference || null,
          ewitySettlementStatus: result.ewitySettlementStatus || null,
          fulfilmentType: result.fulfilmentType || fulfilmentType,
          ewityOrderNumber: result.ewityOrderNumber || null,
          ewitySyncStatus: result.ewitySyncStatus || 'not_configured',
          items: serverItems.map((i: any) => ({
            name: i.name,
            quantity: i.quantity,
            price: i.price,
          })),
        },
      });
    } catch (error: any) {
      console.error("Checkout error details:", error);
      setError(error.message || "Checkout failed. Please try again.");
    } finally {
      setCheckingOut(false);
      setIsVerifying(false);
    }
  };

  if (items.length === 0) {
    return (
      <div className="min-h-screen bg-luxury-bg flex flex-col items-center justify-center px-6 text-center">
        <motion.div
          initial={{ opacity: 0, y: 20 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.8, ease: [0.21, 0.45, 0.32, 0.9] }}
          className="space-y-10 max-w-md"
        >
          <div className="inline-flex items-center justify-center w-28 h-28 bg-luxury-sand/10 rounded-full">
            <ShoppingBag size={36} className="text-luxury-ink/20" strokeWidth={1.2} />
          </div>
          <div className="space-y-4">
            <h1 className="text-4xl font-serif italic text-luxury-ink">Your bag is empty</h1>
            <p className="text-luxury-ink/60 font-light leading-relaxed tracking-wide">Discover our latest collections and find your next signature piece.</p>
          </div>
          <Link to="/products" className="inline-flex items-center space-x-4 bg-luxury-ink text-luxury-bg px-12 py-6 rounded-full font-bold uppercase tracking-[0.3em] text-[11px] hover:bg-luxury-ink/90 transition-all shadow-2xl shadow-luxury-ink/20">
            <span>Explore Collection</span>
            <ArrowRight size={16} />
          </Link>
        </motion.div>
      </div>
    );
  }

  return (
    <div className="bg-luxury-bg min-h-screen selection:bg-luxury-ink selection:text-luxury-bg">
      {/* High-Visibility Red Alert Banner */}
      <AnimatePresence>
        {paymentMethod === 'bank_transfer' && verificationError && (
          <motion.div
            initial={{ y: -100, opacity: 0 }}
            animate={{ 
              y: 0, 
              opacity: 1,
              x: [0, -10, 10, -10, 10, 0] 
            }}
            exit={{ y: -100, opacity: 0 }}
            transition={{ 
              y: { type: "spring", stiffness: 300, damping: 30 },
              x: { duration: 0.5, delay: 0.2 }
            }}
            className="fixed top-0 left-0 right-0 z-[100] bg-red-600 text-white py-4 px-6 shadow-2xl flex items-center justify-center space-x-4"
          >
            <AlertCircle size={24} className="flex-shrink-0" />
            <p className="font-bold text-sm sm:text-base tracking-wide text-center">
              {verificationError}
            </p>
            <button 
              onClick={() => setVerificationError(null)}
              className="p-1 hover:bg-white/20 rounded-full transition-colors"
            >
              <CloseIcon size={20} />
            </button>
          </motion.div>
        )}
      </AnimatePresence>

      <div className="max-w-7xl mx-auto px-6 sm:px-8 lg:px-12 py-16 lg:py-24">
        <div className="mb-12">
          <Breadcrumbs />
        </div>
        <BannerDisplay placement="cart_page" />
        <div className="flex flex-col lg:flex-row justify-between items-start lg:items-end mb-20 space-y-8 lg:space-y-0">
          <div className="space-y-4">
            <h1 className="text-4xl sm:text-6xl font-serif italic text-luxury-ink">Shopping Bag</h1>
            <p className="text-luxury-ink/40 font-semibold text-[11px] uppercase tracking-[0.4em]">{items.length} {items.length === 1 ? 'Item' : 'Items'} in your selection</p>
          </div>
          <button 
            onClick={toggleAllSelection}
            className="group flex items-center space-x-4 text-[11px] font-bold uppercase tracking-[0.3em] text-luxury-ink/40 hover:text-luxury-ink transition-colors"
          >
            <div className={`w-6 h-6 rounded-full border flex items-center justify-center transition-all duration-500 ${selectedCartItemIds.length === items.length ? 'bg-luxury-ink border-luxury-ink text-luxury-bg' : 'border-luxury-ink/10 group-hover:border-luxury-ink/30'}`}>
              {selectedCartItemIds.length === items.length && <CheckCircle2 size={12} />}
            </div>
            <span>{selectedCartItemIds.length === items.length ? 'Deselect All' : 'Select All'}</span>
          </button>
        </div>

        <div className="grid grid-cols-1 lg:grid-cols-12 gap-16 lg:gap-24">
          {/* Left Column: Cart Items & Shipping */}
          <div className="lg:col-span-7 space-y-24">
            <div className="space-y-16">
              <AnimatePresence mode="popLayout">
                {items.map((item) => (
                  <motion.div 
                    key={item.cartItemId}
                    layout
                    initial={{ opacity: 0, y: 20 }}
                    animate={{ opacity: 1, y: 0 }}
                    exit={{ opacity: 0, scale: 0.98 }}
                    transition={{ duration: 0.6, ease: [0.21, 0.45, 0.32, 0.9] }}
                    className="flex items-start space-x-10 group"
                  >
                    {/* Selection Checkbox */}
                    <button 
                      onClick={() => toggleItemSelection(item.cartItemId)}
                      className={`mt-20 w-6 h-6 rounded-full border flex items-center justify-center transition-all duration-500 flex-shrink-0 ${selectedCartItemIds.includes(item.cartItemId) ? 'bg-luxury-ink border-luxury-ink text-luxury-bg' : 'border-luxury-ink/10 hover:border-luxury-ink/30'}`}
                    >
                      {selectedCartItemIds.includes(item.cartItemId) && <CheckCircle2 size={12} />}
                    </button>

                    <div className="w-36 h-48 sm:w-48 sm:h-64 bg-luxury-sand/10 rounded-2xl overflow-hidden flex-shrink-0 shadow-sm">
                      {item.image ? (
                        <img src={item.image} alt={item.name} className="w-full h-full object-cover transition-transform duration-[1500ms] group-hover:scale-105" referrerPolicy="no-referrer" />
                      ) : null}
                    </div>
                    
                    <div className="flex-1 space-y-8">
                      <div className="flex justify-between items-start">
                        <div className="space-y-3">
                          <h3 className="font-serif italic text-2xl text-luxury-ink tracking-tight leading-tight">{item.name}</h3>
                          
                          {/* Variant Details */}
                          {item.variant && typeof item.variant === 'object' && Object.keys(item.variant).length > 0 && (
                            <div className="flex flex-wrap gap-4">
                              {Object.entries(item.variant).map(([key, val]) => {
                                if (key === 'sku' || typeof val !== 'string') return null;
                                return (
                                  <span key={key} className="text-[11px] font-semibold uppercase tracking-[0.2em] text-luxury-ink/40">
                                    {key}: <span className="text-luxury-ink">{val}</span>
                                  </span>
                                );
                              })}
                              {item.variant.sku && (
                                <span className="text-[11px] font-semibold uppercase tracking-[0.2em] text-luxury-ink/40">
                                  SKU: <span className="text-luxury-ink">{item.variant.sku}</span>
                                </span>
                              )}
                            </div>
                          )}
                        </div>
                        <p className="font-semibold text-xl text-luxury-ink">MVR {(item.price * item.quantity).toFixed(2)}</p>
                      </div>

                      <div className="flex justify-between items-center">
                        <div className="flex items-center bg-luxury-sand/10 rounded-full px-5 py-2.5 border border-luxury-ink/5">
                          <button 
                            onClick={() => dispatch(updateQuantity({ cartItemId: item.cartItemId, quantity: Math.max(1, item.quantity - 1) }))}
                            className="p-1.5 hover:text-luxury-ink text-luxury-ink/20 transition-colors duration-300"
                          >
                            <Minus size={16} strokeWidth={1.2} />
                          </button>
                          <span className="w-12 text-center text-xs font-bold text-luxury-ink">{item.quantity}</span>
                          <button 
                            onClick={() => dispatch(updateQuantity({ cartItemId: item.cartItemId, quantity: item.quantity + 1 }))}
                            className="p-1.5 hover:text-luxury-ink text-luxury-ink/20 transition-colors duration-300"
                          >
                            <Plus size={16} strokeWidth={1.2} />
                          </button>
                        </div>
                        
                        <button 
                          onClick={() => dispatch(removeFromCart(item.cartItemId))}
                          className="text-luxury-ink/20 hover:text-luxury-gold transition-colors duration-300 p-3"
                        >
                          <Trash2 size={20} strokeWidth={1.2} />
                        </button>
                      </div>
                    </div>
                  </motion.div>
                ))}
              </AnimatePresence>
            </div>

            {/* Shipping Section */}
            <div className="pt-20 border-t border-luxury-ink/5">
              <div className="flex items-center justify-between mb-12">
                <div className="flex items-center space-x-4">
                  <div className="p-3 bg-luxury-sand/10 rounded-xl">
                    <MapPin size={22} className="text-luxury-ink" strokeWidth={1.2} />
                  </div>
                  <h2 className="text-3xl font-serif italic tracking-tight text-luxury-ink">Shipping Details</h2>
                </div>
                {isUsingSavedAddress && (
                  <span className="px-4 py-1.5 bg-luxury-gold/10 text-luxury-gold text-[11px] font-bold uppercase tracking-[0.2em] rounded-full border border-luxury-gold/20 flex items-center space-x-2">
                    <CheckCircle2 size={12} />
                    <span>Using saved address</span>
                  </span>
                )}
              </div>

              <AddressForm 
                isLoading={isLoadingAddress}
                initialData={shippingAddress || undefined}
                onChange={(data) => {
                  setShippingAddress(data);
                  if (isUsingSavedAddress) setIsUsingSavedAddress(false);
                }}
              />

              {!isUsingSavedAddress && (
                <div className="mt-10 p-8 bg-luxury-sand/10 rounded-3xl border border-luxury-ink/5">
                  <label className="flex items-center space-x-5 cursor-pointer group">
                    <div className="relative flex items-center">
                      <input 
                        type="checkbox" 
                        checked={saveAddressToProfile}
                        onChange={(e) => setSaveAddressToProfile(e.target.checked)}
                        className="peer h-7 w-7 cursor-pointer appearance-none rounded-xl border-2 border-luxury-ink/10 transition-all checked:border-luxury-ink checked:bg-luxury-ink"
                      />
                      <CheckCircle2 className="absolute h-5 w-5 text-luxury-bg opacity-0 peer-checked:opacity-100 left-1 pointer-events-none" />
                    </div>
                    <div className="space-y-1">
                      <span className="text-[13px] text-luxury-ink font-bold group-hover:text-luxury-ink transition-colors tracking-wide">
                        Save to profile
                      </span>
                      <p className="text-[10px] text-luxury-ink/40 font-medium uppercase tracking-[0.3em]">
                        Use this address for future orders
                      </p>
                    </div>
                  </label>
                </div>
              )}
            </div>
          </div>

          {/* Right Column: Order Summary */}
          <div className="lg:col-span-5">
            <div className="bg-white rounded-[2.5rem] p-10 lg:p-14 sticky top-32 space-y-14 shadow-2xl shadow-luxury-ink/5">
              <div className="space-y-3">
                <h2 className="text-3xl font-serif italic tracking-tight text-luxury-ink">Order Summary</h2>
                <p className="text-luxury-ink/30 text-[11px] font-semibold uppercase tracking-[0.4em]">Review your selection</p>
              </div>
              
              {/* Fulfilment Method Selection */}
              <div className="space-y-4">
                <p className="text-[11px] font-bold text-luxury-ink/30 uppercase tracking-[0.3em]">Fulfilment</p>
                <div className="grid grid-cols-2 gap-4">
                  <button
                    type="button"
                    onClick={() => setFulfilmentType('delivery')}
                    className={`py-4 px-5 rounded-3xl border text-[12px] font-bold uppercase tracking-[0.2em] transition-all duration-300 ${
                      fulfilmentType === 'delivery'
                        ? 'border-luxury-ink bg-luxury-ink text-luxury-bg shadow-lg shadow-luxury-ink/10'
                        : 'border-luxury-ink/10 bg-luxury-sand/5 text-luxury-ink/50 hover:text-luxury-ink'
                    }`}
                  >
                    Delivery
                  </button>
                  <button
                    type="button"
                    onClick={() => setFulfilmentType('pickup')}
                    className={`py-4 px-5 rounded-3xl border text-[12px] font-bold uppercase tracking-[0.2em] transition-all duration-300 ${
                      fulfilmentType === 'pickup'
                        ? 'border-luxury-ink bg-luxury-ink text-luxury-bg shadow-lg shadow-luxury-ink/10'
                        : 'border-luxury-ink/10 bg-luxury-sand/5 text-luxury-ink/50 hover:text-luxury-ink'
                    }`}
                  >
                    Store Pickup
                  </button>
                </div>
              </div>

              {/* Payment Method Selection */}
              <div className="space-y-6">
                <p className="text-[11px] font-bold text-luxury-ink/30 uppercase tracking-[0.3em]">Payment Method</p>
                <div className="grid grid-cols-1 gap-4">
                  {(paymentMethods.length > 0
                    ? paymentMethods.filter((m) => m.available)
                    : [
                        {
                          id: 'cod' as PaymentProviderId,
                          label: 'Cash on Delivery',
                          description: 'Pay in cash when your order is delivered or picked up.',
                          available: true,
                          enabled: true,
                          configured: true,
                        },
                        {
                          id: 'bank_transfer' as PaymentProviderId,
                          label: 'Bank Transfer',
                          description: 'Transfer funds and upload your receipt slip.',
                          available: true,
                          enabled: true,
                          configured: true,
                        },
                      ]
                  ).map((method) => {
                    const isSelected = paymentMethod === method.id;
                    const Icon = method.id === 'cod' ? Banknote : CreditCard;
                    return (
                      <button
                        key={method.id}
                        type="button"
                        onClick={() => setPaymentMethod(method.id)}
                        className={`flex items-center justify-between p-7 rounded-3xl border transition-all duration-500 text-left ${
                          isSelected
                            ? 'border-luxury-ink bg-luxury-bg shadow-2xl shadow-luxury-ink/10'
                            : 'border-luxury-ink/5 bg-luxury-sand/5 hover:bg-luxury-sand/10'
                        }`}
                      >
                        <div className="flex items-center space-x-5">
                          <Icon
                            size={24}
                            strokeWidth={1.2}
                            className={isSelected ? 'text-luxury-ink flex-shrink-0' : 'text-luxury-ink/30 flex-shrink-0'}
                          />
                          <div>
                            <span className={`block text-[15px] font-semibold tracking-tight ${isSelected ? 'text-luxury-ink' : 'text-luxury-ink/50'}`}>
                              {method.label}
                            </span>
                            <span className="block text-[11px] text-luxury-ink/40 mt-0.5 leading-snug">
                              {method.description}
                            </span>
                          </div>
                        </div>
                        {isSelected && <CheckCircle2 size={20} className="text-luxury-ink flex-shrink-0 ml-3" />}
                      </button>
                    );
                  })}
                </div>

                {paymentMethod === 'cod' && (
                  <div className="p-5 rounded-2xl bg-luxury-sand/10 border border-luxury-ink/5 flex items-start space-x-3 text-[11px] text-luxury-ink/60 leading-relaxed">
                    <Banknote size={16} className="mt-0.5 flex-shrink-0 text-luxury-ink/40" />
                    <p>
                      Pay <span className="font-bold text-luxury-ink">MVR {finalTotal.toFixed(2)}</span> in cash upon{' '}
                      {fulfilmentType === 'pickup' ? 'store pickup' : 'delivery'}. Your order status remains{' '}
                      <span className="font-bold text-luxury-ink">unpaid</span> until payment is collected and confirmed.
                    </p>
                  </div>
                )}
              </div>

              {/* Receipt Upload for Bank Transfer */}
              <AnimatePresence>
                {paymentMethod === 'bank_transfer' && (
                  <motion.div
                    initial={{ opacity: 0, height: 0 }}
                    animate={{ opacity: 1, height: 'auto' }}
                    exit={{ opacity: 0, height: 0 }}
                    className="overflow-hidden"
                  >
                    <div className="p-10 bg-luxury-bg rounded-[2rem] border border-luxury-ink/5 space-y-8 shadow-2xl shadow-luxury-ink/5">
                      <div className="flex items-center justify-between">
                        <p className="text-[11px] font-bold uppercase tracking-[0.3em] text-luxury-ink">AI Receipt Uploader</p>
                        <button 
                          onClick={() => fileInputRef.current?.click()}
                          className="text-[11px] font-bold text-luxury-ink/40 hover:text-luxury-ink transition-colors uppercase tracking-[0.3em] underline underline-offset-8"
                        >
                          {receiptPreview ? 'Change' : 'Upload'}
                        </button>
                      </div>
                      
                      <input 
                        type="file" 
                        ref={fileInputRef}
                        onChange={handleFileChange}
                        accept="image/*"
                        className="hidden"
                      />

                      {receiptPreview ? (
                        <div className="space-y-6">
                          <div className="relative aspect-video rounded-[1.5rem] overflow-hidden bg-luxury-sand/10 border border-luxury-ink/5">
                            <img src={receiptPreview} alt="Receipt Preview" className="w-full h-full object-cover" />
                            <div className="absolute inset-0 bg-luxury-ink/20 flex items-center justify-center opacity-0 hover:opacity-100 transition-opacity duration-500">
                              <button 
                                onClick={() => fileInputRef.current?.click()} 
                                disabled={isVerifying}
                                className="bg-luxury-bg text-luxury-ink px-6 py-3 rounded-full text-[11px] font-bold uppercase tracking-[0.3em] disabled:opacity-50"
                              >
                                Replace
                              </button>
                            </div>
                          </div>

                          {/* Receipt Card */}
                          <AnimatePresence>
                            {(isVerifying || receiptDetails) && (
                              <motion.div
                                initial={{ opacity: 0, y: 10 }}
                                animate={{ opacity: 1, y: 0 }}
                                className="p-8 bg-white rounded-[1.5rem] border border-luxury-ink/5 space-y-6 relative overflow-hidden shadow-xl shadow-luxury-ink/5"
                              >
                                {isVerifying && (
                                  <div className="absolute inset-0 bg-luxury-bg/60 backdrop-blur-[2px] flex items-center justify-center z-10">
                                    <div className="flex items-center space-x-4 px-6 py-3 bg-luxury-bg rounded-full shadow-2xl border border-luxury-ink/5">
                                      <Loader2 size={16} className="animate-spin text-luxury-ink" />
                                      <span className="text-[11px] font-bold uppercase tracking-[0.3em] text-luxury-ink">AI Verifying...</span>
                                    </div>
                                  </div>
                                )}
                                
                                <div className="flex justify-between items-start">
                                  <div className="space-y-2">
                                    <p className="text-[11px] font-bold text-luxury-ink/30 uppercase tracking-[0.3em]">Transaction Details</p>
                                    <div className="flex items-center space-x-3">
                                      <CheckCircle2 size={16} className="text-luxury-gold" />
                                      <span className="text-[13px] font-bold text-luxury-ink">AI Verified</span>
                                    </div>
                                  </div>
                                  <div className="text-right">
                                    <p className="text-[11px] font-bold text-luxury-ink/30 uppercase tracking-[0.3em]">Amount</p>
                                    <p className="text-lg font-bold text-luxury-ink">MVR {finalTotal.toFixed(2)}</p>
                                  </div>
                                </div>

                                <div className="grid grid-cols-1 gap-5 pt-6 border-t border-luxury-ink/5">
                                  <div className="flex justify-between text-[11px]">
                                    <span className="text-luxury-ink/30 font-bold uppercase tracking-[0.3em]">Reference</span>
                                    <span className="text-luxury-ink font-medium font-mono tracking-wider">{receiptDetails?.reference || 'Extracting...'}</span>
                                  </div>
                                  <div className="flex justify-between text-[11px]">
                                    <span className="text-luxury-ink/30 font-bold uppercase tracking-[0.3em]">Date</span>
                                    <span className="text-luxury-ink font-medium tracking-wide">{receiptDetails?.date || 'Extracting...'}</span>
                                  </div>
                                  <div className="flex justify-between text-[11px]">
                                    <span className="text-luxury-ink/30 font-bold uppercase tracking-[0.3em]">From</span>
                                    <span className="text-luxury-ink font-medium truncate max-w-[180px] tracking-wide">{receiptDetails?.from || 'Extracting...'}</span>
                                  </div>
                                </div>
                              </motion.div>
                            )}
                          </AnimatePresence>
                        </div>
                      ) : (
                        <button 
                          onClick={() => fileInputRef.current?.click()}
                          className="w-full aspect-video rounded-[1.5rem] border-2 border-dashed border-luxury-ink/10 flex flex-col items-center justify-center space-y-4 text-luxury-ink/20 hover:border-luxury-ink/30 hover:text-luxury-ink/40 transition-all duration-700 group"
                        >
                          <div className="w-14 h-14 rounded-full bg-luxury-sand/5 flex items-center justify-center group-hover:scale-110 transition-transform duration-500">
                            <Upload size={24} strokeWidth={1.2} />
                          </div>
                          <span className="text-[11px] font-bold uppercase tracking-[0.4em]">Upload Receipt</span>
                        </button>
                      )}

                      <div className="flex items-start space-x-4 text-[11px] text-luxury-ink/40 leading-relaxed font-medium tracking-wide">
                        <AlertCircle size={16} className="mt-0.5 flex-shrink-0 text-luxury-ink/20" />
                        <p>Our premium AI verification system will validate your transfer of <span className="text-luxury-ink font-bold">MVR {finalTotal.toFixed(2)}</span> instantly upon submission.</p>
                      </div>
                    </div>
                  </motion.div>
                )}
              </AnimatePresence>

              {/* Discount Code Section */}
              <div className="space-y-8 pt-10 border-t border-luxury-ink/5">
                <AnimatePresence mode="wait">
                  {appliedDiscount ? (
                    <motion.div 
                      key="applied"
                      initial={{ opacity: 0, y: 10 }}
                      animate={{ opacity: 1, y: 0 }}
                      exit={{ opacity: 0, y: -10 }}
                      className="p-8 bg-emerald-50 border border-emerald-100 rounded-[1.5rem] flex items-center justify-between shadow-sm"
                    >
                      <div className="flex items-center space-x-5">
                        <div className="w-12 h-12 bg-emerald-500 rounded-full flex items-center justify-center text-white shadow-lg shadow-emerald-500/20">
                          <CheckCircle2 size={22} />
                        </div>
                        <div>
                          <p className="text-[11px] font-bold uppercase tracking-[0.3em] text-emerald-900/40">Discount Applied</p>
                          <p className="text-[15px] font-serif italic text-emerald-900">{appliedDiscount.code} — {appliedDiscount.type === 'percentage' ? `${appliedDiscount.value}%` : `MVR ${appliedDiscount.value}`} OFF</p>
                        </div>
                      </div>
                      <button 
                        onClick={handleRemoveDiscount}
                        className="p-3 hover:bg-emerald-100 rounded-full transition-all duration-500 text-emerald-900 group"
                      >
                        <CloseIcon size={20} className="group-hover:rotate-90 transition-transform duration-500" />
                      </button>
                    </motion.div>
                  ) : bestDiscount ? (
                    <motion.div 
                      key="recommendation"
                      initial={{ opacity: 0, scale: 0.95 }}
                      animate={{ opacity: 1, scale: 1 }}
                      className="p-8 bg-luxury-gold/5 border border-luxury-gold/20 rounded-[1.5rem] space-y-6 shadow-xl shadow-luxury-gold/5"
                    >
                      <div className="flex items-center space-x-5 text-luxury-gold">
                        <div className="w-12 h-12 rounded-full bg-luxury-gold/10 flex items-center justify-center">
                          <Percent size={22} strokeWidth={1.2} />
                        </div>
                        <div className="flex-1">
                          <p className="text-[14px] font-medium leading-relaxed text-luxury-ink">
                            🎉 You've unlocked <span className="font-bold text-luxury-gold">{bestDiscount.type === 'percentage' ? `${bestDiscount.value}%` : `MVR ${bestDiscount.value}`} OFF</span>! 
                          </p>
                          <p className="text-[11px] uppercase tracking-[0.2em] text-luxury-ink/40 mt-1 font-bold">Code: {bestDiscount.code}</p>
                        </div>
                      </div>
                      <motion.button 
                        whileHover={{ scale: 1.02, y: -2 }}
                        whileTap={{ scale: 0.98 }}
                        onClick={() => handleApplyDiscount(bestDiscount.code)}
                        className="w-full py-6 bg-luxury-gold text-white rounded-full text-[11px] font-bold uppercase tracking-[0.3em] shadow-2xl shadow-luxury-gold/30 hover:bg-luxury-gold/90 transition-all duration-500"
                      >
                        Apply Discount
                      </motion.button>
                    </motion.div>
                  ) : (
                    <motion.div key="input" className="space-y-6">
                      <div className="flex items-center justify-between">
                        <p className="text-[11px] font-bold text-luxury-ink/30 uppercase tracking-[0.3em]">Promo Code</p>
                      </div>
                      <div className="flex space-x-4">
                        <div className="relative flex-1">
                          <Tag className="absolute left-6 top-1/2 -translate-y-1/2 text-luxury-ink/20" size={18} strokeWidth={1.2} />
                          <input 
                            type="text" 
                            placeholder="ENTER CODE"
                            value={discountCode}
                            onChange={(e) => setDiscountCode(e.target.value.toUpperCase())}
                            className="w-full bg-luxury-ink/5 border-none rounded-full py-6 pl-16 pr-6 text-[11px] font-bold tracking-[0.3em] focus:ring-2 focus:ring-luxury-ink/10 transition-all placeholder:text-luxury-ink/20"
                          />
                        </div>
                        <button 
                          onClick={handleApplyDiscount}
                          disabled={isValidatingDiscount || !discountCode.trim()}
                          className="bg-luxury-ink text-luxury-bg px-12 rounded-full text-[11px] font-bold uppercase tracking-[0.3em] disabled:opacity-20 transition-all duration-500 hover:bg-luxury-ink/90 shadow-xl shadow-luxury-ink/20"
                        >
                          {isValidatingDiscount ? <Loader2 size={18} className="animate-spin" /> : 'Apply'}
                        </button>
                      </div>
                      {discountError && (
                        <motion.p 
                          initial={{ opacity: 0, x: -10 }}
                          animate={{ opacity: 1, x: 0 }}
                          className="text-[10px] font-bold text-luxury-gold uppercase tracking-[0.2em] px-6"
                        >
                          {discountError}
                        </motion.p>
                      )}
                      {nextDiscount && (
                        <motion.div 
                          initial={{ opacity: 0 }}
                          animate={{ opacity: 1 }}
                          className="p-6 bg-luxury-ink/5 rounded-2xl flex items-center space-x-4 border border-luxury-ink/5"
                        >
                          <div className="w-8 h-8 rounded-full bg-luxury-ink/5 flex items-center justify-center text-luxury-ink/20">
                            <Percent size={14} />
                          </div>
                          <p className="text-[11px] text-luxury-ink/40 font-medium tracking-wide">
                            Spend <span className="text-luxury-ink font-bold">MVR {(nextDiscount.minOrderAmount - selectedTotal).toFixed(2)}</span> more to unlock a <span className="text-luxury-gold font-bold">{nextDiscount.type === 'percentage' ? `${nextDiscount.value}%` : `MVR ${nextDiscount.value}`} discount</span>!
                          </p>
                        </motion.div>
                      )}
                    </motion.div>
                  )}
                </AnimatePresence>
              </div>

              <div className="space-y-5 pt-10 border-t border-luxury-ink/5">
                <div className="flex justify-between text-[15px]">
                  <span className="text-luxury-ink/40 font-medium tracking-wide">Subtotal</span>
                  <span className="text-luxury-ink font-bold">MVR {selectedTotal.toFixed(2)}</span>
                </div>
                {appliedDiscount && (
                  <div className="flex justify-between text-[15px] text-luxury-gold">
                    <span className="font-medium tracking-wide">Discount ({appliedDiscount.code})</span>
                    <span className="font-bold">- MVR {discountAmount.toFixed(2)}</span>
                  </div>
                )}
                <div className="flex justify-between text-[15px]">
                  <span className="text-luxury-ink/40 font-medium tracking-wide">Shipping</span>
                  <span className="text-luxury-ink font-bold uppercase tracking-[0.2em] text-[10px]">Complimentary</span>
                </div>
                <div className="pt-10 flex justify-between items-end border-t border-luxury-ink/5">
                  <span className="text-[11px] font-bold uppercase tracking-[0.4em] text-luxury-ink/30">Total</span>
                  <span className="text-4xl font-serif italic text-luxury-ink leading-none">MVR {finalTotal.toFixed(2)}</span>
                </div>
              </div>

              <div className="space-y-10">
                <label className="flex items-start space-x-5 cursor-pointer group">
                  <div className="relative flex items-center mt-1">
                    <input 
                      type="checkbox" 
                      checked={agreedToTerms}
                      onChange={(e) => setAgreedToTerms(e.target.checked)}
                      className="peer h-6 w-6 cursor-pointer appearance-none rounded-full border-2 border-luxury-ink/10 transition-all checked:border-luxury-ink checked:bg-luxury-ink"
                    />
                    <CheckCircle2 className="absolute h-4 w-4 text-luxury-bg opacity-0 peer-checked:opacity-100 left-1 pointer-events-none" />
                  </div>
                  <span className="text-[11px] text-luxury-ink/40 leading-relaxed font-medium group-hover:text-luxury-ink/60 transition-colors tracking-wide">
                    I agree to the <span className="text-luxury-ink font-bold underline underline-offset-8">Terms of Service</span> and <span className="text-luxury-ink font-bold underline underline-offset-8">Privacy Policy</span>.
                  </span>
                </label>

                {error && (
                  <motion.div 
                    initial={{ opacity: 0, y: -10 }}
                    animate={{ opacity: 1, y: 0 }}
                    className="p-6 bg-luxury-gold/5 border border-luxury-gold/10 rounded-2xl flex items-start space-x-4 text-luxury-gold shadow-sm"
                  >
                    <AlertCircle size={18} className="mt-0.5 flex-shrink-0" />
                    <p className="text-[11px] font-bold uppercase tracking-[0.2em] leading-relaxed">{error}</p>
                  </motion.div>
                )}

                <motion.button 
                  whileHover={{ scale: 1.01 }}
                  whileTap={{ scale: 0.99 }}
                  onClick={handleCheckout}
                  disabled={checkingOut || isVerifying || !agreedToTerms || (paymentMethod === 'bank_transfer' && !!verificationError)}
                  className="w-full bg-luxury-ink text-luxury-bg py-8 rounded-full font-bold uppercase tracking-[0.3em] text-[11px] transition-all duration-700 flex items-center justify-center space-x-4 disabled:opacity-20 disabled:cursor-not-allowed shadow-2xl shadow-luxury-ink/20 hover:bg-luxury-ink/90"
                >
                  {checkingOut || isVerifying ? (
                    <div className="flex items-center space-x-4">
                      <Loader2 size={18} className="animate-spin" />
                      <span>{isVerifying ? 'Verifying...' : 'Processing...'}</span>
                    </div>
                  ) : (
                    <>
                      <span>Place Order</span>
                      <ArrowRight size={18} />
                    </>
                  )}
                </motion.button>

                <div className="flex items-center justify-center space-x-12 pt-10 border-t border-luxury-ink/5">
                  <div className="flex flex-col items-center space-y-3">
                    <img src="https://upload.wikimedia.org/wikipedia/commons/5/5e/Visa_Inc._logo.svg" alt="Visa" className="h-3 opacity-20 grayscale hover:grayscale-0 transition-all duration-700" />
                    <span className="text-[8px] font-bold text-luxury-ink/20 uppercase tracking-[0.3em]">Secure</span>
                  </div>
                  <div className="flex flex-col items-center space-y-3">
                    <img src="https://upload.wikimedia.org/wikipedia/commons/2/2a/Mastercard-logo.svg" alt="Mastercard" className="h-5 opacity-20 grayscale hover:grayscale-0 transition-all duration-700" />
                    <span className="text-[8px] font-bold text-luxury-ink/20 uppercase tracking-[0.3em]">Verified</span>
                  </div>
                  <div className="flex flex-col items-center space-y-3">
                    <div className="flex items-center space-x-2 text-luxury-ink/20">
                      <CheckCircle2 size={14} />
                      <span className="text-[8px] font-bold uppercase tracking-[0.3em]">SSL Encrypted</span>
                    </div>
                  </div>
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
