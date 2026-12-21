import { signInWithPopup, GoogleAuthProvider } from 'firebase/auth';
import { auth, db } from '../firebase';
import { doc, getDoc, setDoc, serverTimestamp } from 'firebase/firestore';
import { useNavigate } from 'react-router-dom';
import { motion } from 'motion/react';
import { useState } from 'react';
import { AlertCircle } from 'lucide-react';

export default function LoginPage() {
  const navigate = useNavigate();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleGoogleLogin = async () => {
    if (loading) return;
    
    const provider = new GoogleAuthProvider();
    setLoading(true);
    setError(null);

    try {
      const result = await signInWithPopup(auth, provider);
      const user = result.user;

      // Check if user exists in Firestore
      const userRef = doc(db, 'users', user.uid);
      const userSnap = await getDoc(userRef);

      if (!userSnap.exists()) {
        const isAdminEmail = user.email === 'ibryxx@gmail.com';
        // Create new user profile
        await setDoc(userRef, {
          uid: user.uid,
          name: user.displayName,
          email: user.email,
          role: isAdminEmail ? 'admin' : 'customer',
          profileImage: user.photoURL,
          createdAt: serverTimestamp(),
        });
      }

      navigate('/');
    } catch (err: any) {
      console.error("Login failed:", err);
      if (err.code === 'auth/popup-blocked') {
        setError('The login popup was blocked by your browser. Please allow popups for this site and try again.');
      } else if (err.code === 'auth/cancelled-popup-request') {
        setError('A login request was already in progress. Please wait or refresh the page.');
      } else if (err.code === 'auth/popup-closed-by-user') {
        setError('Login was cancelled. Please try again.');
      } else {
        setError('An unexpected error occurred during login. Please try again.');
      }
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="min-h-screen bg-luxury-bg selection:bg-luxury-ink selection:text-luxury-bg flex items-center justify-center px-6 py-24">
      <motion.div 
        initial={{ opacity: 0, y: 30 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ duration: 1, ease: [0.22, 1, 0.36, 1] }}
        className="max-w-md w-full bg-white rounded-[2.5rem] p-12 sm:p-16 shadow-2xl shadow-luxury-ink/5 border border-luxury-ink/5 text-center space-y-12"
      >
        <div className="space-y-4">
          <h1 className="text-4xl sm:text-5xl font-serif italic tracking-tight text-luxury-ink">Welcome Back</h1>
          <p className="text-luxury-ink/40 font-medium text-[11px] uppercase tracking-[0.4em]">Sign in to your curated experience</p>
        </div>

        {error && (
          <motion.div 
            initial={{ opacity: 0, scale: 0.98 }}
            animate={{ opacity: 1, scale: 1 }}
            className="p-6 bg-luxury-gold/5 border border-luxury-gold/10 rounded-2xl flex items-start space-x-4 text-left"
          >
            <AlertCircle className="text-luxury-gold flex-shrink-0 mt-0.5" size={18} strokeWidth={1.2} />
            <p className="text-[11px] font-bold text-luxury-gold uppercase tracking-[0.2em] leading-relaxed">{error}</p>
          </motion.div>
        )}

        <div className="space-y-6">
          <button 
            onClick={handleGoogleLogin}
            disabled={loading}
            className={`w-full flex items-center justify-center space-x-4 bg-luxury-bg border border-luxury-ink/10 py-6 rounded-full font-bold uppercase tracking-[0.3em] text-[11px] transition-all duration-500 ${loading ? 'opacity-50 cursor-not-allowed' : 'hover:border-luxury-ink/30 hover:bg-luxury-sand/5 active:scale-95'}`}
          >
            {loading ? (
              <div className="animate-spin rounded-full h-5 w-5 border-b-2 border-luxury-ink"></div>
            ) : (
              <>
                <img src="https://www.gstatic.com/firebasejs/ui/2.0.0/images/auth/google.svg" alt="Google" className="w-5 h-5" />
                <span>Continue with Google</span>
              </>
            )}
          </button>
        </div>

        <div className="space-y-8">
          <div className="flex justify-center gap-6">
            <div className="h-[1px] w-8 bg-luxury-ink/10 my-auto" />
            <span className="text-[10px] font-serif italic text-luxury-ink/20">The Art of Living</span>
            <div className="h-[1px] w-8 bg-luxury-ink/10 my-auto" />
          </div>
          <p className="text-[10px] text-luxury-ink/30 uppercase tracking-[0.4em] font-bold leading-relaxed">
            By continuing, you agree to our <br />
            <span className="text-luxury-ink/60 hover:text-luxury-ink cursor-pointer transition-colors">Terms of Service</span> & <span className="text-luxury-ink/60 hover:text-luxury-ink cursor-pointer transition-colors">Privacy Policy</span>.
          </p>
        </div>
      </motion.div>
    </div>
  );
}
