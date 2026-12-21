import { useEffect } from 'react';
import { onAuthStateChanged } from 'firebase/auth';
import { doc, getDoc } from 'firebase/firestore';
import { useDispatch, useSelector } from 'react-redux';
import { auth, db } from '../firebase';
import { setUser, setLoading } from '../redux/slices/authSlice';
import { syncWishlist, clearWishlist } from '../redux/slices/wishlistSlice';
import { RootState } from '../redux/store';

export const useAuth = () => {
  const dispatch = useDispatch();
  const { user, loading } = useSelector((state: RootState) => state.auth);

  useEffect(() => {
    const unsubscribe = onAuthStateChanged(auth, async (firebaseUser) => {
      if (firebaseUser) {
        // Fetch user role from Firestore
        const userDoc = await getDoc(doc(db, 'users', firebaseUser.uid));
        const userData = userDoc.data();
        
        const isAdminEmail = firebaseUser.email === 'ibryxx@gmail.com';
        dispatch(setUser({
          uid: firebaseUser.uid,
          email: firebaseUser.email,
          displayName: firebaseUser.displayName,
          photoURL: firebaseUser.photoURL,
          role: isAdminEmail ? 'admin' : (userData?.role || 'customer'),
        }));
        
        // Sync wishlist
        dispatch(syncWishlist(firebaseUser.uid) as any);
      } else {
        dispatch(setUser(null));
        dispatch(clearWishlist());
      }
      dispatch(setLoading(false));
    });

    return () => unsubscribe();
  }, [dispatch]);

  return { user, loading };
};
