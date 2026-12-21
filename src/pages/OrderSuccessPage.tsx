import { Link, useLocation } from 'react-router-dom';
import { CheckCircle2, ShoppingBag, ArrowRight, Package, Calendar, CreditCard, Banknote, Send } from 'lucide-react';
import { motion } from 'motion/react';
import { useEffect, useState } from 'react';

export default function OrderSuccessPage() {
  const location = useLocation();
  const [botUsername, setBotUsername] = useState<string | null>(null);
  const {
    orderId,
    orderNumber,
    total,
    paymentMethod,
    paymentStatus,
    paymentReference,
    fulfilmentType,
    ewityOrderNumber,
    ewitySyncStatus,
    items,
  } = location.state || {
    orderId: 'UNKNOWN',
    orderNumber: null,
    total: 0,
    paymentMethod: 'cod',
    paymentStatus: 'pending',
    paymentReference: null,
    fulfilmentType: 'delivery',
    ewityOrderNumber: null,
    ewitySyncStatus: null,
    items: [],
  };

  const isUnpaid = !paymentStatus || paymentStatus === 'pending' || paymentStatus === 'initiated';
  const paymentLabel =
    paymentMethod === 'bml'
      ? 'Bank of Maldives (BML)'
      : paymentMethod === 'bank_transfer'
      ? 'Bank Transfer'
      : 'Cash on Delivery';

  useEffect(() => {
    const fetchBotUsername = async () => {
      try {
        const res = await fetch('/api/public/telegram-info');
        if (!res.ok) return;
        const data = await res.json();
        if (data.enabled && data.botUsername) {
          setBotUsername(data.botUsername);
        }
      } catch (error) {
        console.error("Error fetching bot username:", error);
      }
    };
    fetchBotUsername();
  }, []);

  if (!location.state) {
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
            <h1 className="text-4xl font-serif italic text-luxury-ink">No Order Found</h1>
            <p className="text-luxury-ink/60 font-light leading-relaxed tracking-wide">It looks like you haven't placed an order recently or your session has expired.</p>
          </div>
          <Link to="/" className="inline-flex items-center space-x-4 bg-luxury-ink text-luxury-bg px-12 py-6 rounded-full font-bold uppercase tracking-[0.3em] text-[11px] hover:bg-luxury-ink/90 transition-all shadow-2xl shadow-luxury-ink/20">
            <span>Go Shopping</span>
            <ArrowRight size={16} />
          </Link>
        </motion.div>
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-luxury-bg selection:bg-luxury-ink selection:text-luxury-bg flex items-center justify-center px-6 py-24 sm:py-32">
      <motion.div 
        initial={{ opacity: 0, y: 30 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ duration: 1, ease: [0.22, 1, 0.36, 1] }}
        className="max-w-xl w-full text-center space-y-16"
      >
        <div className="flex flex-col items-center space-y-8">
          <motion.div
            initial={{ scale: 0, rotate: -15 }}
            animate={{ scale: 1, rotate: 0 }}
            transition={{ type: "spring", damping: 15, stiffness: 150, delay: 0.3 }}
            className="w-32 h-32 bg-luxury-gold/10 rounded-full flex items-center justify-center text-luxury-gold shadow-xl shadow-luxury-gold/5 border border-luxury-gold/20"
          >
            <CheckCircle2 size={48} strokeWidth={1.2} />
          </motion.div>
          <div className="space-y-4">
            <h1 className="text-5xl sm:text-7xl font-serif italic tracking-tight text-luxury-ink">Order Placed!</h1>
            <p className="text-luxury-ink/40 font-medium text-[11px] uppercase tracking-[0.4em]">
              Your curated selection is being prepared
            </p>
          </div>
          <p className="text-luxury-ink/60 font-light leading-relaxed max-w-sm mx-auto">
            Thank you for your purchase. We've received your order and our artisans are now processing it with the utmost care.
          </p>
        </div>

        <div className="bg-white rounded-[2.5rem] p-10 sm:p-14 shadow-2xl shadow-luxury-ink/5 border border-luxury-ink/5 space-y-12 text-left">
          <div className="space-y-8">
            <p className="text-[11px] font-bold text-luxury-ink/30 uppercase tracking-[0.4em]">Order Details</p>
            
            <div className="grid grid-cols-1 gap-6">
              <div className="flex justify-between items-center">
                <div className="flex items-center space-x-4 text-luxury-ink/40">
                  <Package size={18} strokeWidth={1.2} />
                  <span className="text-[11px] font-bold uppercase tracking-[0.3em]">Reference</span>
                </div>
                <span className="text-sm font-bold text-luxury-ink font-mono tracking-wider">
                  {orderNumber || `#${orderId.slice(-8).toUpperCase()}`}
                </span>
              </div>

              {ewityOrderNumber && (
                <div className="flex justify-between items-center">
                  <div className="flex items-center space-x-4 text-luxury-ink/40">
                    <Package size={18} strokeWidth={1.2} />
                    <span className="text-[11px] font-bold uppercase tracking-[0.3em]">POS Reference</span>
                  </div>
                  <span className="text-sm font-bold text-luxury-ink font-mono tracking-wider">{ewityOrderNumber}</span>
                </div>
              )}

              <div className="flex justify-between items-center">
                <div className="flex items-center space-x-4 text-luxury-ink/40">
                  <Package size={18} strokeWidth={1.2} />
                  <span className="text-[11px] font-bold uppercase tracking-[0.3em]">Fulfilment</span>
                </div>
                <span className="text-[11px] font-bold uppercase tracking-[0.3em] text-luxury-ink">
                  {fulfilmentType === 'pickup' ? 'Store Pickup' : 'Delivery'}
                  {ewitySyncStatus === 'synced' ? ' · Awaiting Confirmation' : ''}
                </span>
              </div>

              <div className="flex justify-between items-center">
                <div className="flex items-center space-x-4 text-luxury-ink/40">
                  <Calendar size={18} strokeWidth={1.2} />
                  <span className="text-[11px] font-bold uppercase tracking-[0.3em]">Date</span>
                </div>
                <span className="text-sm font-bold text-luxury-ink tracking-wide">{new Date().toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' })}</span>
              </div>

              <div className="flex justify-between items-center">
                <div className="flex items-center space-x-4 text-luxury-ink/40">
                  {paymentMethod === 'cod' ? <Banknote size={18} strokeWidth={1.2} /> : <CreditCard size={18} strokeWidth={1.2} />}
                  <span className="text-[11px] font-bold uppercase tracking-[0.3em]">Payment</span>
                </div>
                <span className="text-[11px] font-bold uppercase tracking-[0.3em] text-luxury-ink text-right">
                  {paymentLabel}
                </span>
              </div>

              <div className="flex justify-between items-center">
                <div className="flex items-center space-x-4 text-luxury-ink/40">
                  <CreditCard size={18} strokeWidth={1.2} />
                  <span className="text-[11px] font-bold uppercase tracking-[0.3em]">Payment Status</span>
                </div>
                <span className={`text-[11px] font-bold uppercase tracking-[0.3em] ${isUnpaid ? 'text-amber-700' : 'text-emerald-700'}`}>
                  {isUnpaid ? 'Pending (Unpaid)' : String(paymentStatus).replace(/_/g, ' ')}
                </span>
              </div>

              {paymentReference && (
                <div className="flex justify-between items-center">
                  <div className="flex items-center space-x-4 text-luxury-ink/40">
                    <Package size={18} strokeWidth={1.2} />
                    <span className="text-[11px] font-bold uppercase tracking-[0.3em]">Payment Ref</span>
                  </div>
                  <span className="text-xs font-mono font-bold text-luxury-ink">{paymentReference}</span>
                </div>
              )}
            </div>
          </div>

          <div className="pt-10 border-t border-luxury-ink/5 space-y-8">
            <p className="text-[11px] font-bold text-luxury-ink/30 uppercase tracking-[0.4em]">Items Summary</p>
            <div className="space-y-5">
              {items.map((item: any, index: number) => (
                <div key={index} className="flex justify-between items-center text-sm">
                  <span className="text-luxury-ink/60 font-medium tracking-wide">
                    <span className="font-bold text-luxury-ink">{item.quantity}x</span> {item.name}
                  </span>
                  <span className="font-bold text-luxury-ink">MVR {(item.price * item.quantity).toFixed(2)}</span>
                </div>
              ))}
            </div>
          </div>

          <div className="pt-10 border-t border-luxury-ink/5 flex justify-between items-end">
            <div className="space-y-1">
              <span className="text-[11px] font-bold text-luxury-ink/30 uppercase tracking-[0.4em]">
                {paymentMethod === 'cod' && isUnpaid ? 'Amount Due on Delivery' : 'Order Total'}
              </span>
              <p className="text-luxury-gold font-bold text-[10px] uppercase tracking-[0.2em]">
                {paymentMethod === 'cod' && isUnpaid ? 'Pay cash upon delivery or pickup' : 'Inclusive of all taxes'}
              </p>
            </div>
            <span className="text-4xl font-bold text-luxury-ink tracking-tight">MVR {total.toFixed(2)}</span>
          </div>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-6">
          <Link 
            to="/profile" 
            className="w-full bg-luxury-ink text-luxury-bg py-6 rounded-full font-bold uppercase tracking-[0.3em] text-[11px] hover:bg-luxury-ink/90 transition-all shadow-2xl shadow-luxury-ink/20 flex items-center justify-center space-x-4"
          >
            <span>Track My Order</span>
            <ArrowRight size={16} />
          </Link>
          <Link 
            to="/" 
            className="w-full bg-white text-luxury-ink py-6 rounded-full font-bold uppercase tracking-[0.3em] text-[11px] border border-luxury-ink/10 hover:border-luxury-ink/30 transition-all flex items-center justify-center space-x-4"
          >
            <ShoppingBag size={16} strokeWidth={1.2} />
            <span>Continue Shopping</span>
          </Link>
        </div>

        {botUsername && (
          <motion.div
            initial={{ opacity: 0, y: 10 }}
            animate={{ opacity: 1, y: 0 }}
            transition={{ delay: 0.8 }}
            className="bg-sky-50 rounded-3xl p-8 border border-sky-100 space-y-4"
          >
            <div className="flex items-center justify-center space-x-3 text-sky-600">
              <Send size={20} />
              <span className="text-[11px] font-bold uppercase tracking-[0.3em]">Get Updates on Telegram</span>
            </div>
            <p className="text-sky-900/60 text-xs font-light leading-relaxed">
              Connect your order to our Telegram bot to receive real-time updates on your delivery status.
            </p>
            <a 
              href={`https://t.me/${encodeURIComponent(botUsername.replace(/[^a-zA-Z0-9_]/g, ''))}?start=${encodeURIComponent(String(orderId || ''))}`}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center space-x-3 bg-sky-500 text-white px-8 py-4 rounded-full text-[10px] font-bold uppercase tracking-[0.2em] hover:bg-sky-600 transition-all shadow-lg shadow-sky-500/20"
            >
              <span>Connect to Bot</span>
              <Send size={14} />
            </a>
          </motion.div>
        )}

        <div className="pt-8 space-y-4">
          <p className="text-[10px] text-luxury-ink/30 uppercase tracking-[0.4em] font-bold">
            A confirmation email has been sent to your inbox.
          </p>
          <div className="flex justify-center gap-8">
            <div className="h-[1px] w-12 bg-luxury-ink/10 my-auto" />
            <span className="text-[10px] font-serif italic text-luxury-ink/20">The Art of Living</span>
            <div className="h-[1px] w-12 bg-luxury-ink/10 my-auto" />
          </div>
        </div>
      </motion.div>
    </div>
  );
}
