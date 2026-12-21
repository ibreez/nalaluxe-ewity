import React, { useState, useEffect } from 'react';
import { db, auth } from '../firebase';
import { 
  collection, 
  query, 
  where, 
  orderBy, 
  onSnapshot, 
  addDoc, 
  serverTimestamp,
  Timestamp
} from 'firebase/firestore';
import { Star, MessageSquare, User, Send } from 'lucide-react';
import { motion, AnimatePresence } from 'motion/react';
import { Link } from 'react-router-dom';

interface Review {
  id: string;
  productId: string;
  userId: string;
  userName: string;
  rating: number;
  comment: string;
  createdAt: Timestamp;
}

interface ReviewSectionProps {
  productId: string;
}

const LuxuryDiamond = ({ filled, className, size = "w-1.5 h-1.5" }: { filled: boolean; className?: string; size?: string }) => (
  <svg 
    viewBox="0 0 24 24" 
    className={`${size} ${className} transition-all duration-700`}
    fill={filled ? "currentColor" : "none"}
    stroke="currentColor"
    strokeWidth="1.5"
  >
    <rect x="12" y="2" width="14" height="14" transform="rotate(45 12 2)" />
  </svg>
);

export default function ReviewSection({ productId }: ReviewSectionProps) {
  const [reviews, setReviews] = useState<Review[]>([]);
  const [rating, setRating] = useState(5);
  const [comment, setComment] = useState('');
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [isFocused, setIsFocused] = useState(false);

  useEffect(() => {
    const q = query(
      collection(db, 'reviews'),
      where('productId', '==', productId),
      orderBy('createdAt', 'desc')
    );

    const unsubscribe = onSnapshot(q, (snapshot) => {
      const fetchedReviews = snapshot.docs.map(doc => ({
        id: doc.id,
        ...doc.data()
      })) as Review[];
      setReviews(fetchedReviews);
    }, (err) => {
      console.error("Error fetching reviews:", err);
    });

    return () => unsubscribe();
  }, [productId]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!auth.currentUser) {
      setError("Please sign in to leave a review.");
      return;
    }
    if (!comment.trim()) return;

    setIsSubmitting(true);
    setError(null);

    try {
      await addDoc(collection(db, 'reviews'), {
        productId,
        userId: auth.currentUser.uid,
        userName: auth.currentUser.displayName || 'Anonymous',
        rating,
        comment,
        createdAt: serverTimestamp()
      });
      setComment('');
      setRating(5);
    } catch (err) {
      console.error("Error submitting review:", err);
      setError("Failed to submit review. Please try again.");
    } finally {
      setIsSubmitting(false);
    }
  };

  const averageRating = reviews.length > 0 
    ? (reviews.reduce((acc, rev) => acc + rev.rating, 0) / reviews.length).toFixed(1)
    : 0;

  return (
    <div className="mt-64 border-t border-black/5 pt-32 px-6 lg:px-12">
      <div className="max-w-7xl mx-auto">
        <div className="flex flex-col lg:flex-row lg:items-start justify-between gap-12 lg:gap-24 mb-48">
          <div className="space-y-8 lg:sticky lg:top-32">
            <h3 className="text-6xl lg:text-8xl font-light tracking-tighter text-luxury-ink uppercase font-sans leading-[0.85]">
              Guest <br />
              <span className="font-serif italic lowercase tracking-normal text-luxury-gold">Reflections</span>
            </h3>
            <div className="flex items-center gap-6">
              <div className="flex items-center gap-1.5">
                {[1, 2, 3, 4, 5].map((s) => (
                  <LuxuryDiamond 
                    key={s} 
                    filled={s <= Number(averageRating)} 
                    className={s <= Number(averageRating) ? "text-luxury-gold" : "text-slate-300"} 
                  />
                ))}
              </div>
              <span className="text-[10px] font-bold uppercase tracking-[0.4em] text-slate-400">
                {averageRating} / 5.0 <span className="mx-2 opacity-30">|</span> {reviews.length} Entries
              </span>
            </div>
          </div>

          {/* Journal Style Review Form - Private Correspondence */}
          {auth.currentUser ? (
            <form onSubmit={handleSubmit} className="flex-1 max-w-xl">
              <div className="space-y-16">
                <div className="flex items-center gap-12 border-b border-black/5 pb-6">
                  <span className="text-[10px] font-bold uppercase tracking-[0.4em] text-slate-400">Rating</span>
                  <div className="flex items-center gap-4">
                    {[1, 2, 3, 4, 5].map((s) => (
                      <button
                        key={s}
                        type="button"
                        onClick={() => setRating(s)}
                        className="focus:outline-none transition-transform hover:scale-150"
                      >
                        <LuxuryDiamond 
                          filled={s <= rating} 
                          size="w-3.5 h-3.5"
                          className={s <= rating ? "text-luxury-gold" : "text-slate-300"} 
                        />
                      </button>
                    ))}
                  </div>
                </div>

                <div className="relative group">
                  <textarea
                    value={comment}
                    onFocus={() => setIsFocused(true)}
                    onBlur={() => setIsFocused(false)}
                    onChange={(e) => setComment(e.target.value)}
                    placeholder="Leave a reflection..."
                    className="w-full bg-transparent py-6 text-2xl font-serif italic focus:outline-none transition-all placeholder:text-slate-300 min-h-[120px] resize-none leading-relaxed"
                  />
                  <motion.div 
                    className="absolute bottom-0 left-0 h-[0.5px] bg-black/10 w-full"
                    animate={{ 
                      backgroundColor: isFocused || comment.length > 0 ? '#C5A059' : 'rgba(0,0,0,0.05)',
                      height: isFocused ? '1px' : '0.5px'
                    }}
                  />
                  
                  <div className="flex justify-end mt-12">
                    <button 
                      type="submit"
                      disabled={isSubmitting || !comment.trim()}
                      className="text-luxury-gold-dark hover:text-black transition-all disabled:opacity-30 flex items-center gap-4 group"
                    >
                      <span className="text-[10px] font-bold uppercase tracking-[0.5em]">Send Reflection</span>
                      <motion.span 
                        className="text-2xl"
                        whileHover={{ x: 8 }}
                        transition={{ duration: 0.4, ease: "easeOut" }}
                      >
                        →
                      </motion.span>
                    </button>
                  </div>
                </div>
                {error && <p className="text-[10px] text-red-500 font-bold uppercase tracking-widest">{error}</p>}
              </div>
            </form>
          ) : (
            <div className="flex-1 max-w-xl py-16 border-b border-black/5">
              <p className="text-lg text-slate-400 font-serif italic">
                Please <Link to="/profile" className="text-luxury-ink underline underline-offset-8 decoration-luxury-gold/30 hover:decoration-luxury-gold transition-all">authenticate</Link> to leave a reflection.
              </p>
            </div>
          )}
        </div>

        {/* Reflections Gallery - Editorial Snapshot Layout */}
        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-12 lg:gap-16 items-start">
          <AnimatePresence mode="popLayout">
            {reviews.length > 0 ? (
              reviews.map((review, idx) => {
                const isFeatured = idx % 3 === 1; // Card B (The Featured)
                const isMinimalist = idx % 3 === 0; // Card A (The Minimalist)
                const isShort = idx % 3 === 2; // Card C (The Short)

                return (
                  <motion.div 
                    key={review.id}
                    initial={{ opacity: 0, y: 40 }}
                    whileInView={{ opacity: 1, y: 0 }}
                    viewport={{ once: true }}
                    className={`relative flex flex-col justify-between group transition-all duration-700 hover:-translate-y-2 max-w-[450px] mx-auto w-full ${
                      isFeatured 
                        ? 'bg-luxury-ink text-white p-16 lg:p-20 min-h-[450px]' 
                        : 'bg-white border-t-[0.5px] border-black/5 hover:border-luxury-gold p-16 lg:p-20 min-h-[350px]'
                    }`}
                  >
                    {/* Top Border for Non-Featured */}
                    {!isFeatured && (
                      <div className="absolute top-0 left-0 w-full h-[0.5px] bg-black/5 group-hover:bg-luxury-gold transition-colors duration-700" />
                    )}
                    
                    {/* Featured Card Paper Texture */}
                    {isFeatured && (
                      <>
                        <div className="absolute inset-0 opacity-[0.04] pointer-events-none bg-[url('https://www.transparenttextures.com/patterns/paper-fibers.png')]" />
                        <div 
                          className="absolute inset-0 opacity-[0.03] pointer-events-none mix-blend-overlay"
                          style={{ 
                            backgroundImage: `url("data:image/svg+xml,%3Csvg viewBox='0 0 200 200' xmlns='http://www.w3.org/2000/svg'%3E%3Cfilter id='noiseFilter'%3E%3CfeTurbulence type='fractalNoise' baseFrequency='0.65' numOctaves='3' stitchTiles='stitch'/%3E%3C/filter%3E%3Crect width='100%25' height='100%25' filter='url(%23noiseFilter)'/%3E%3C/svg%3E")` 
                          }} 
                        />
                      </>
                    )}

                    <div className="space-y-12 relative z-10">
                      <div className="flex justify-between items-start">
                        <span className={`text-6xl lg:text-7xl font-sans font-thin tracking-tighter leading-none ${isFeatured ? 'text-luxury-gold/40' : 'text-black/10'}`}>
                          {review.rating}.0
                        </span>
                        <div className="flex flex-col items-end gap-2">
                          <span className={`text-[10px] font-sans tracking-widest ${isFeatured ? 'text-luxury-gold/60' : 'text-slate-400'}`}>
                            {review.rating}.0 / 5
                          </span>
                          <div className="flex items-center gap-1">
                            <LuxuryDiamond 
                              filled={true} 
                              className={isFeatured ? "text-luxury-gold" : "text-luxury-gold"} 
                            />
                          </div>
                        </div>
                      </div>
                      
                      <p className={`text-xl lg:text-2xl font-serif italic leading-relaxed ${isFeatured ? 'text-white/90' : 'text-slate-600'}`}>
                        {review.comment}
                      </p>
                    </div>

                    <div className={`pt-12 flex items-center justify-between border-t ${isFeatured ? 'border-white/10' : 'border-black/5'} relative z-10`}>
                      <div className="space-y-2">
                        <h4 className={`text-[10px] uppercase tracking-[0.2em] font-sans font-light ${isFeatured ? 'text-luxury-gold' : 'text-black'} opacity-60`}>
                          {review.userName}
                        </h4>
                        <p className="text-[9px] font-serif italic text-slate-400">Authenticated Purchase</p>
                      </div>
                      <span className="text-[9px] text-slate-400 uppercase tracking-widest font-medium">
                        {review.createdAt?.toDate().toLocaleDateString('en-US', { month: 'short', year: 'numeric' })}
                      </span>
                    </div>
                  </motion.div>
                );
              })
            ) : (
              <motion.div 
                key="empty-state"
                initial={{ opacity: 0 }}
                animate={{ opacity: 1 }}
                exit={{ opacity: 0 }}
                className="lg:col-span-3 grid grid-cols-1 lg:grid-cols-2 gap-24 items-center py-32"
              >
                <div className="space-y-12">
                  <div className="w-16 h-[0.5px] bg-luxury-gold" />
                  <div className="space-y-6">
                    <h4 className="text-4xl lg:text-5xl font-serif italic text-luxury-ink leading-tight">The archive is <br />currently silent.</h4>
                    <p className="text-base text-slate-400 leading-relaxed max-w-sm font-light">
                      Be the first to document your experience with this piece. Your reflection will be logged in our seasonal archives for future provenance.
                    </p>
                  </div>
                </div>
                <div className="relative aspect-[4/5] bg-white overflow-hidden group">
                  <img 
                    src="https://picsum.photos/seed/stitching/1200/1500" 
                    alt="Craftsmanship Detail" 
                    className="w-full h-full object-cover grayscale opacity-40 group-hover:grayscale-0 group-hover:opacity-100 transition-all duration-1000 scale-110 group-hover:scale-100"
                    referrerPolicy="no-referrer"
                  />
                  <div className="absolute inset-0 bg-black/5" />
                  <div className="absolute bottom-12 left-12 text-[10px] font-mono text-black/30 uppercase tracking-[0.4em] transform -rotate-90 origin-left">
                    Detail_Archive_001.jpg
                  </div>
                </div>
              </motion.div>
            )}
            {reviews.length === 1 && (
              <motion.div 
                key="extra-detail"
                initial={{ opacity: 0, scale: 0.95 }}
                animate={{ opacity: 1, scale: 1 }}
                className="lg:col-span-2 relative aspect-[16/9] bg-white overflow-hidden group self-center w-full max-w-4xl mx-auto"
              >
                <img 
                  src="https://picsum.photos/seed/stitching/1600/900" 
                  alt="Craftsmanship Detail" 
                  className="w-full h-full object-cover grayscale opacity-40 group-hover:grayscale-0 group-hover:opacity-100 transition-all duration-1000 scale-110 group-hover:scale-100"
                  referrerPolicy="no-referrer"
                />
                <div className="absolute inset-0 bg-black/5" />
                <div className="absolute bottom-12 left-12 text-[10px] font-mono text-black/30 uppercase tracking-[0.4em] transform -rotate-90 origin-left">
                  Detail_Archive_001.jpg
                </div>
              </motion.div>
            )}
          </AnimatePresence>
        </div>

        {reviews.length > 3 && (
          <div className="mt-48 text-center">
            <button className="text-[11px] uppercase tracking-[0.6em] font-bold border-b border-black pb-6 hover:text-luxury-gold hover:border-luxury-gold transition-all">
              View Entire Archive ({reviews.length})
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
