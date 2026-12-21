import { useState, useEffect, FormEvent } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { doc, getDoc, setDoc, addDoc, collection, serverTimestamp, getDocs } from 'firebase/firestore';
import { db } from '../../firebase';
import { ChevronLeft, Save } from 'lucide-react';

interface Category {
  name: string;
  description: string;
  slug: string;
  image: string;
  parentId?: string;
}

export default function CategoryForm() {
  const { id } = useParams();
  const navigate = useNavigate();
  const isEditing = !!id;

  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [categories, setCategories] = useState<{id: string, name: string}[]>([]);
  const [formData, setFormData] = useState<Category>({
    name: '',
    description: '',
    slug: '',
    image: '',
    parentId: '',
  });

  useEffect(() => {
    const fetchData = async () => {
      try {
        // Fetch all categories for the parent dropdown
        const catSnapshot = await getDocs(collection(db, 'categories'));
        const catData = catSnapshot.docs
          .map(doc => ({ id: doc.id, name: doc.data().name }))
          .filter(cat => cat.id !== id); // Don't allow selecting self as parent
        setCategories(catData);

        if (isEditing) {
          const docRef = doc(db, 'categories', id);
          const snap = await getDoc(docRef);
          if (snap.exists()) {
            const data = snap.data() as Category;
            setFormData({
              ...data,
              parentId: data.parentId || '',
            });
          }
        }
      } catch (error) {
        console.error("Error fetching data:", error);
      } finally {
        setLoading(false);
      }
    };
    fetchData();
  }, [id, isEditing]);

  const handleNameChange = (name: string) => {
    const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '');
    setFormData({ ...formData, name, slug });
  };

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setSaving(true);

    try {
      const categoryData = {
        ...formData,
        updatedAt: serverTimestamp(),
      };

      if (isEditing) {
        await setDoc(doc(db, 'categories', id), categoryData, { merge: true });
      } else {
        await addDoc(collection(db, 'categories'), {
          ...categoryData,
          createdAt: serverTimestamp(),
        });
      }
      navigate('/admin/categories');
    } catch (error) {
      console.error("Error saving category:", error);
    } finally {
      setSaving(false);
    }
  };

  if (loading) return <div className="h-screen flex items-center justify-center"><div className="animate-spin rounded-full h-8 w-8 border-b-2 border-black"></div></div>;

  return (
    <div className="max-w-2xl mx-auto space-y-8">
      <div className="flex items-center justify-between">
        <div className="flex items-center space-x-4">
          <button 
            onClick={() => navigate('/admin/categories')}
            className="p-2 hover:bg-white rounded-full transition-colors border border-transparent hover:border-gray-100"
          >
            <ChevronLeft size={20} />
          </button>
          <div>
            <h1 className="text-3xl font-bold tracking-tight">
              {isEditing ? 'Edit Category' : 'Add New Category'}
            </h1>
            <p className="text-gray-500 mt-1">
              {isEditing ? 'Update your category details.' : 'Create a new group for your products.'}
            </p>
          </div>
        </div>
      </div>

      <form onSubmit={handleSubmit} className="space-y-6">
        <div className="bg-white p-8 rounded-3xl border border-gray-100 shadow-sm space-y-6">
          <div className="space-y-2">
            <label className="text-sm font-bold uppercase tracking-widest text-gray-400">Category Name</label>
            <input 
              required
              type="text"
              value={formData.name}
              onChange={(e) => handleNameChange(e.target.value)}
              placeholder="e.g. Summer Collection"
              className="w-full px-4 py-3 border border-gray-200 rounded-2xl focus:outline-none focus:ring-1 focus:ring-black"
            />
          </div>

          <div className="space-y-2">
            <label className="text-sm font-bold uppercase tracking-widest text-gray-400">Slug (URL Path)</label>
            <input 
              required
              type="text"
              value={formData.slug}
              onChange={(e) => setFormData({ ...formData, slug: e.target.value })}
              placeholder="summer-collection"
              className="w-full px-4 py-3 border border-gray-200 rounded-2xl focus:outline-none focus:ring-1 focus:ring-black bg-gray-50"
            />
            <p className="text-[10px] text-gray-400">The slug is used in the URL to identify the category.</p>
          </div>

          <div className="space-y-2">
            <label className="text-sm font-bold uppercase tracking-widest text-gray-400">Parent Category</label>
            <select 
              value={formData.parentId}
              onChange={(e) => setFormData({ ...formData, parentId: e.target.value })}
              className="w-full px-4 py-3 border border-gray-200 rounded-2xl focus:outline-none focus:ring-1 focus:ring-black appearance-none bg-white"
            >
              <option value="">None (Top-level)</option>
              {categories.map(cat => (
                <option key={cat.id} value={cat.id}>{cat.name}</option>
              ))}
            </select>
            <p className="text-[10px] text-gray-400">Select a parent category if this is a subcategory.</p>
          </div>

          <div className="space-y-2">
            <label className="text-sm font-bold uppercase tracking-widest text-gray-400">Category Image URL</label>
            <input 
              type="url"
              value={formData.image}
              onChange={(e) => setFormData({ ...formData, image: e.target.value })}
              placeholder="https://images.unsplash.com/..."
              className="w-full px-4 py-3 border border-gray-200 rounded-2xl focus:outline-none focus:ring-1 focus:ring-black"
            />
            {formData.image && (
              <div className="mt-2 relative aspect-video rounded-xl overflow-hidden border border-gray-100">
                <img 
                  src={formData.image} 
                  alt="Preview" 
                  className="w-full h-full object-cover"
                  referrerPolicy="no-referrer"
                />
              </div>
            )}
          </div>

          <div className="space-y-2">
            <label className="text-sm font-bold uppercase tracking-widest text-gray-400">Description</label>
            <textarea 
              rows={4}
              value={formData.description}
              onChange={(e) => setFormData({ ...formData, description: e.target.value })}
              placeholder="Optional description for this category..."
              className="w-full px-4 py-3 border border-gray-200 rounded-2xl focus:outline-none focus:ring-1 focus:ring-black resize-none"
            />
          </div>
        </div>

        <button 
          type="submit"
          disabled={saving}
          className="w-full bg-black text-white py-4 rounded-full font-bold flex items-center justify-center space-x-2 hover:bg-gray-800 transition-colors disabled:opacity-50"
        >
          {saving ? (
            <div className="animate-spin rounded-full h-5 w-5 border-b-2 border-white"></div>
          ) : (
            <>
              <Save size={20} />
              <span>{isEditing ? 'Update Category' : 'Save Category'}</span>
            </>
          )}
        </button>
      </form>
    </div>
  );
}
