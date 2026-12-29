import { useState, useEffect, FormEvent, useMemo, useRef } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { doc, getDoc, setDoc, addDoc, collection, getDocs, serverTimestamp } from 'firebase/firestore';
import { db } from '../../firebase';
import { 
  ChevronLeft, 
  Save, 
  Plus, 
  Trash2, 
  Image as ImageIcon, 
  GripVertical, 
  Star, 
  Tag,
  X,
  Loader2,
  AlertCircle,
  CheckCircle2
} from 'lucide-react';
import { motion } from 'motion/react';
import { 
  DndContext, 
  closestCenter, 
  KeyboardSensor, 
  PointerSensor, 
  useSensor, 
  useSensors, 
  DragEndEvent 
} from '@dnd-kit/core';
import { 
  arrayMove, 
  SortableContext, 
  sortableKeyboardCoordinates, 
  rectSortingStrategy, 
  useSortable 
} from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import { restrictToWindowEdges } from '@dnd-kit/modifiers';
import { Product, ProductImage, Category, Variant, Attribute, AttributeValue } from '../../types';
import { normalizeProductImages } from '../../utils/productUtils';
import { HexColorPicker } from 'react-colorful';

interface SortableImageProps {
  image: ProductImage;
  index: number;
  onRemove: (index: number) => void;
  onUpdate: (index: number, updates: Partial<ProductImage>) => void;
  onMakePrimary: (index: number) => void;
  availableColors: string[];
}

const SortableImage = ({ image, index, onRemove, onUpdate, onMakePrimary, availableColors }: SortableImageProps) => {
  const {
    attributes,
    listeners,
    setNodeRef,
    transform,
    transition,
    isDragging,
  } = useSortable({ id: image.url });

  const style = {
    transform: CSS.Transform.toString(transform),
    transition,
    zIndex: isDragging ? 50 : 0,
  };

  return (
    <div
      ref={setNodeRef}
      style={style}
      className={`relative group bg-slate-50 rounded-xl border border-slate-100 overflow-hidden transition-all ${isDragging ? 'shadow-2xl scale-105 ring-2 ring-black' : 'hover:border-slate-200'}`}
    >
      <div className="aspect-square relative">
        {image.url?.trim() ? (
          <img
            src={image.url.trim()}
            alt=""
            className="w-full h-full object-cover"
            referrerPolicy="no-referrer"
          />
        ) : null}
        <div className="absolute inset-0 bg-black/40 opacity-0 group-hover:opacity-100 transition-opacity flex items-center justify-center gap-2">
          <button
            type="button"
            {...attributes}
            {...listeners}
            className="p-2 bg-white rounded-full text-slate-600 hover:text-black transition-colors cursor-grab active:cursor-grabbing"
            title="Drag to reorder"
          >
            <GripVertical size={16} />
          </button>
          <button
            type="button"
            onClick={() => onRemove(index)}
            className="p-2 bg-white rounded-full text-red-500 hover:bg-red-50 transition-colors"
            title="Remove image"
          >
            <Trash2 size={16} />
          </button>
        </div>
        {index === 0 && (
          <div className="absolute top-2 left-2 px-2 py-1 bg-black text-white text-[8px] font-bold uppercase tracking-widest rounded-sm flex items-center gap-1">
            <Star size={8} fill="currentColor" /> Primary
          </div>
        )}
        {image.color && (
          <div className="absolute bottom-2 left-2 px-2 py-1 bg-white/90 backdrop-blur-sm text-slate-900 text-[8px] font-bold uppercase tracking-widest rounded-sm flex items-center gap-1 border border-black/5">
            <Tag size={8} /> {image.color}
          </div>
        )}
      </div>
      <div className="p-3 space-y-2">
        <div className="flex items-center gap-2">
          <select
            value={image.color || ''}
            onChange={(e) => onUpdate(index, { color: e.target.value || undefined })}
            className="flex-1 text-[10px] font-bold uppercase tracking-widest bg-transparent border-none focus:ring-0 p-0 text-slate-500 hover:text-black transition-colors"
          >
            <option value="">No Color</option>
            {availableColors.map(color => (
              <option key={color} value={color}>{color}</option>
            ))}
          </select>
          {index !== 0 && (
            <button
              type="button"
              onClick={() => onMakePrimary(index)}
              className="text-[10px] font-bold uppercase tracking-widest text-slate-400 hover:text-black transition-colors"
            >
              Set Primary
            </button>
          )}
        </div>
      </div>
    </div>
  );
};

export default function ProductForm() {
  const { id } = useParams();
  const navigate = useNavigate();
  const isEditing = !!id;

  const [loading, setLoading] = useState(true);
  const [activeColorPicker, setActiveColorPicker] = useState<{attrIndex: number, valIndex: number} | null>(null);

  useEffect(() => {
    const handleClickOutside = (event: MouseEvent) => {
      const target = event.target as HTMLElement;
      if (!target.closest('.color-picker-container') && !target.closest('.color-picker-trigger')) {
        setActiveColorPicker(null);
      }
    };

    if (activeColorPicker) {
      document.addEventListener('mousedown', handleClickOutside);
    }
    return () => {
      document.removeEventListener('mousedown', handleClickOutside);
    };
  }, [activeColorPicker]);

  const [saving, setSaving] = useState(false);
  const [allCategories, setAllCategories] = useState<Category[]>([]);
  const [parentCategory, setParentCategory] = useState<string>('');
  const [formData, setFormData] = useState<Omit<Product, 'id'>>({
    name: '',
    description: '',
    price: 0,
    category: '',
    images: [],
    stock: 0,
    salePrice: 0,
    isTrending: false,
    attributes: [],
    variants: [],
    atelierArchive: {
      technicalSpecs: '',
      careInstructions: '',
    },
    provenance: {
      craftedIn: '',
      delivery: '',
      returns: '',
      authenticity: '',
    },
  });

  const sensors = useSensors(
    useSensor(PointerSensor),
    useSensor(KeyboardSensor, {
      coordinateGetter: sortableKeyboardCoordinates,
    })
  );

  const availableColors = useMemo(() => {
    const colorAttr = formData.attributes?.find(a => a.name.toLowerCase() === 'color');
    return colorAttr ? colorAttr.values.map(v => v.name) : [];
  }, [formData.attributes]);

  useEffect(() => {
    const fetchData = async () => {
      try {
        // Fetch categories
        const catSnapshot = await getDocs(collection(db, 'categories'));
        const catData = catSnapshot.docs.map(doc => ({ 
          id: doc.id, 
          name: doc.data().name,
          parentId: doc.data().parentId 
        } as Category));
        setAllCategories(catData);

        if (isEditing) {
          const docRef = doc(db, 'products', id);
          const snap = await getDoc(docRef);
          if (snap.exists()) {
            const data = snap.data() as Product;
            setFormData({
              ...data,
              images: normalizeProductImages(data.images),
            });

            // Find if the selected category is a subcategory and set parent
            const currentCat = catData.find(c => c.id === data.category || c.name === data.category);
            if (currentCat) {
              if (currentCat.parentId) {
                setParentCategory(currentCat.parentId);
                setFormData(prev => ({ ...prev, category: currentCat.id }));
              } else {
                setParentCategory(currentCat.id);
                setFormData(prev => ({ ...prev, category: currentCat.id }));
              }
            }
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

  const topLevelCategories = allCategories.filter(c => !c.parentId);
  const subCategories = allCategories.filter(c => c.parentId === parentCategory);

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setSaving(true);

    try {
      const productData: any = {
        name: formData.name,
        description: formData.description,
        price: Number(formData.price),
        salePrice: formData.salePrice ? Number(formData.salePrice) : null,
        stock: Number(formData.stock),
        category: formData.category,
        isTrending: !!formData.isTrending,
        images: normalizeProductImages(formData.images)
          .filter(img => img.url.trim() !== '')
          .map(img => ({
            url: img.url.trim(),
            color: img.color || null,
            source: 'custom' as const,
          })),
        image: normalizeProductImages(formData.images)
          .map(img => img.url.trim())
          .find(Boolean) || null,
        imageSource: 'custom' as const,
        attributes: (formData.attributes || []).map(attr => ({
          name: attr.name,
          values: attr.values.map(val => ({
            name: val.name,
            hex: val.hex || null
          }))
        })),
        variants: (formData.variants || []).map(v => ({
          id: v.id,
          sku: v.sku,
          price: (v.price === undefined || v.price === null) ? null : Number(v.price),
          stock: Number(v.stock),
          attributes: v.attributes || {}
        })),
        atelierArchive: {
          technicalSpecs: formData.atelierArchive?.technicalSpecs || '',
          careInstructions: formData.atelierArchive?.careInstructions || '',
        },
        provenance: {
          craftedIn: formData.provenance?.craftedIn || '',
          delivery: formData.provenance?.delivery || '',
          returns: formData.provenance?.returns || '',
          authenticity: formData.provenance?.authenticity || '',
        },
        updatedAt: serverTimestamp(),
      };

      if (isEditing) {
        await setDoc(doc(db, 'products', id), productData, { merge: true });
      } else {
        await addDoc(collection(db, 'products'), {
          ...productData,
          createdAt: serverTimestamp(),
        });
      }
      navigate('/admin/products');
    } catch (error) {
      console.error("Error saving product:", error);
    } finally {
      setSaving(false);
    }
  };

  const handleImageAdd = (url: string) => {
    if (!url.trim()) return;
    if (formData.images.some(img => (typeof img === 'string' ? img : (img as ProductImage).url) === url)) return;
    setFormData({
      ...formData,
      images: [...formData.images, { url: url.trim() }]
    });
  };

  const handleImageRemove = (index: number) => {
    const newImages = formData.images.filter((_, i) => i !== index);
    setFormData({ ...formData, images: newImages });
  };

  const handleImageUpdate = (index: number, updates: Partial<ProductImage>) => {
    const newImages = normalizeProductImages(formData.images);
    newImages[index] = { ...newImages[index], ...updates };
    setFormData({ ...formData, images: newImages });
  };

  const handleMakePrimary = (index: number) => {
    const newImages = [...formData.images];
    const [primary] = newImages.splice(index, 1);
    newImages.unshift(primary);
    setFormData({ ...formData, images: newImages });
  };

  const handleDragEnd = (event: DragEndEvent) => {
    const { active, over } = event;
    if (over && active.id !== over.id) {
      setFormData((prev) => {
        const oldIndex = prev.images.findIndex((img) => (typeof img === 'string' ? img : (img as ProductImage).url) === active.id);
        const newIndex = prev.images.findIndex((img) => (typeof img === 'string' ? img : (img as ProductImage).url) === over.id);
        return {
          ...prev,
          images: arrayMove(prev.images, oldIndex, newIndex),
        };
      });
    }
  };

  const addAttribute = () => {
    const newAttributes = [...(formData.attributes || []), { name: '', values: [] }];
    setFormData({ ...formData, attributes: newAttributes });
  };

  const updateAttributeName = (index: number, name: string) => {
    const newAttributes = [...(formData.attributes || [])];
    newAttributes[index] = { ...newAttributes[index], name };
    setFormData({ ...formData, attributes: newAttributes });
  };

  const removeAttribute = (index: number) => {
    const newAttributes = (formData.attributes || []).filter((_, i) => i !== index);
    setFormData({ ...formData, attributes: newAttributes });
  };

  const addAttributeValue = (attrIndex: number, value: string, hex?: string) => {
    if (!value.trim()) return;
    const newAttributes = [...(formData.attributes || [])];
    const values = [...newAttributes[attrIndex].values];
    if (values.some(v => v.name.toLowerCase() === value.toLowerCase())) return;
    values.push({ name: value.trim(), hex });
    newAttributes[attrIndex] = { ...newAttributes[attrIndex], values };
    setFormData({ ...formData, attributes: newAttributes });
  };

  const removeAttributeValue = (attrIndex: number, valueIndex: number) => {
    const newAttributes = [...(formData.attributes || [])];
    const values = newAttributes[attrIndex].values.filter((_, i) => i !== valueIndex);
    newAttributes[attrIndex] = { ...newAttributes[attrIndex], values };
    setFormData({ ...formData, attributes: newAttributes });
  };

  const generateVariants = () => {
    if (!formData.attributes || formData.attributes.length === 0) return;

    // Filter out groups with no values to avoid empty results
    const activeAttributes = formData.attributes.filter(attr => attr.name && attr.values.length > 0);
    if (activeAttributes.length === 0) return;

    // The 'Reduce' magic that creates combinations (Cartesian Product)
    // We store both attribute name and value to maintain the Record structure
    const combinations = activeAttributes.reduce((acc: any[][], curr) => {
      return acc.flatMap(a => curr.values.map(b => [...a, { name: curr.name, value: b.name }]));
    }, [[]]);

    const newVariants: Variant[] = combinations.map((combo) => {
      const attributesObj: Record<string, string> = {};
      combo.forEach(item => {
        attributesObj[item.name] = item.value;
      });

      // Sort keys to ensure stable ID generation regardless of attribute order
      const sortedKeys = Object.keys(attributesObj).sort();
      const id = sortedKeys.map(key => attributesObj[key]).join('-').toLowerCase().replace(/\s+/g, '-');
      
      // Auto-populate SKU: JOINING the attributes with a dash (e.g., MIN-RED-S)
      const skuPrefix = (formData.name || 'MIN').substring(0, 3).toUpperCase();
      const skuSuffix = sortedKeys.map(key => attributesObj[key].toUpperCase().replace(/\s+/g, '')).join('-');
      const sku = `${skuPrefix}-${skuSuffix}`;

      // Try to find existing variant to preserve data (price, stock)
      const existing = formData.variants?.find(v => v.id === id);
      if (existing) return { ...existing, sku };

      return {
        id,
        sku,
        price: null,
        stock: 0,
        attributes: attributesObj
      };
    });

    setFormData({ ...formData, variants: newVariants });
  };

  const updateVariantData = (index: number, field: keyof Variant, value: any) => {
    const newVariants = [...(formData.variants || [])];
    newVariants[index] = { ...newVariants[index], [field]: value };
    
    // Auto-calculate total stock
    const totalStock = newVariants.reduce((sum, v) => sum + Number(v.stock), 0);
    setFormData({ ...formData, variants: newVariants, stock: totalStock });
  };

  const removeVariant = (index: number) => {
    const newVariants = (formData.variants || []).filter((_, i) => i !== index);
    const totalStock = newVariants.reduce((sum, v) => sum + Number(v.stock), 0);
    setFormData({ ...formData, variants: newVariants, stock: totalStock });
  };

  if (loading) return <div className="h-screen flex items-center justify-center"><div className="animate-spin rounded-full h-8 w-8 border-b-2 border-black"></div></div>;

  return (
    <div className="max-w-4xl mx-auto space-y-8">
      <div className="flex items-center justify-between">
        <div className="flex items-center space-x-4">
          <button 
            onClick={() => navigate('/admin/products')}
            className="p-2 hover:bg-white rounded-full transition-colors border border-transparent hover:border-gray-100"
          >
            <ChevronLeft size={20} />
          </button>
          <div>
            <h1 className="text-3xl font-bold tracking-tight">
              {isEditing ? 'Edit Product' : 'Add New Product'}
            </h1>
            <p className="text-gray-500 mt-1">
              {isEditing ? 'Update your product details.' : 'Fill in the information to list a new product.'}
            </p>
          </div>
        </div>
      </div>

      <form onSubmit={handleSubmit} className="grid grid-cols-1 md:grid-cols-3 gap-8">
        <div className="md:col-span-2 space-y-6">
          <div className="bg-white p-8 rounded-3xl border border-gray-100 shadow-sm space-y-6">
            <div className="space-y-2">
              <label className="text-sm font-bold uppercase tracking-widest text-gray-400">Product Name</label>
              <input 
                required
                type="text"
                value={formData.name}
                onChange={(e) => setFormData({ ...formData, name: e.target.value })}
                placeholder="e.g. Premium Cotton Tee"
                className="w-full px-4 py-3 border border-gray-200 rounded-2xl focus:outline-none focus:ring-1 focus:ring-black"
              />
            </div>

            <div className="space-y-2">
              <label className="text-sm font-bold uppercase tracking-widest text-gray-400">Description</label>
              <textarea 
                required
                rows={5}
                value={formData.description}
                onChange={(e) => setFormData({ ...formData, description: e.target.value })}
                placeholder="Describe your product..."
                className="w-full px-4 py-3 border border-gray-200 rounded-2xl focus:outline-none focus:ring-1 focus:ring-black resize-none"
              />
            </div>

            <div className="grid grid-cols-2 gap-4">
              <div className="space-y-2">
                <label className="text-sm font-bold uppercase tracking-widest text-gray-400">Price (MVR)</label>
                <input 
                  required
                  type="number"
                  step="0.01"
                  value={formData.price}
                  onChange={(e) => setFormData({ ...formData, price: Number(e.target.value) })}
                  className="w-full px-4 py-3 border border-gray-200 rounded-2xl focus:outline-none focus:ring-1 focus:ring-black"
                />
              </div>
              <div className="space-y-2">
                <label className="text-sm font-bold uppercase tracking-widest text-gray-400">Sale Price (MVR)</label>
                <input 
                  type="number"
                  step="0.01"
                  value={formData.salePrice || ''}
                  onChange={(e) => setFormData({ ...formData, salePrice: e.target.value ? Number(e.target.value) : undefined })}
                  placeholder="Optional"
                  className="w-full px-4 py-3 border border-gray-200 rounded-2xl focus:outline-none focus:ring-1 focus:ring-black"
                />
              </div>
            </div>

            <div className="flex items-center space-x-3 p-4 bg-gray-50 rounded-2xl">
              <input 
                type="checkbox"
                id="isTrending"
                checked={formData.isTrending || false}
                onChange={(e) => setFormData({ ...formData, isTrending: e.target.checked })}
                className="w-5 h-5 rounded border-gray-300 text-black focus:ring-black"
              />
              <label htmlFor="isTrending" className="text-sm font-bold uppercase tracking-widest text-gray-600 cursor-pointer">
                Mark as Trending
              </label>
            </div>

            <div className="space-y-2">
              <label className="text-sm font-bold uppercase tracking-widest text-gray-400">Global Stock</label>
              <input 
                required
                type="number"
                value={formData.stock}
                onChange={(e) => setFormData({ ...formData, stock: Number(e.target.value) })}
                className="w-full px-4 py-3 border border-gray-200 rounded-2xl focus:outline-none focus:ring-1 focus:ring-black"
                disabled={formData.variants && formData.variants.length > 0}
              />
              {formData.variants && formData.variants.length > 0 && (
                <p className="text-xs text-gray-400 italic">Stock is automatically calculated from variants.</p>
              )}
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div className="space-y-2">
                <label className="text-sm font-bold uppercase tracking-widest text-gray-400">Main Category</label>
                <select 
                  required
                  value={parentCategory}
                  onChange={(e) => {
                    setParentCategory(e.target.value);
                    setFormData({ ...formData, category: e.target.value });
                  }}
                  className="w-full px-4 py-3 border border-gray-200 rounded-2xl focus:outline-none focus:ring-1 focus:ring-black appearance-none bg-white"
                >
                  <option value="">Select a category</option>
                  {topLevelCategories.map(cat => (
                    <option key={cat.id} value={cat.id}>{cat.name}</option>
                  ))}
                </select>
              </div>

              <div className="space-y-2">
                <label className="text-sm font-bold uppercase tracking-widest text-gray-400">Subcategory</label>
                <select 
                  value={formData.category === parentCategory ? '' : formData.category}
                  onChange={(e) => setFormData({ ...formData, category: e.target.value || parentCategory })}
                  disabled={!parentCategory || subCategories.length === 0}
                  className="w-full px-4 py-3 border border-gray-200 rounded-2xl focus:outline-none focus:ring-1 focus:ring-black appearance-none bg-white disabled:bg-gray-50 disabled:text-gray-400"
                >
                  <option value="">None (Top-level only)</option>
                  {subCategories.map(cat => (
                    <option key={cat.id} value={cat.id}>{cat.name}</option>
                  ))}
                </select>
              </div>
            </div>

            <div className="pt-6 border-t border-gray-100 space-y-8">
              <div className="flex justify-between items-center">
                <div className="space-y-1">
                  <h3 className="text-lg font-bold">Attributes</h3>
                  <p className="text-sm text-gray-500">Define attributes like Color and Size to generate variants.</p>
                </div>
                <button 
                  type="button"
                  onClick={addAttribute}
                  className="flex items-center space-x-2 text-sm font-bold bg-gray-100 hover:bg-gray-200 px-4 py-2 rounded-full transition-colors"
                >
                  <Plus size={16} />
                  <span>Add Attribute</span>
                </button>
              </div>

              <div className="space-y-6">
                {formData.attributes?.map((attr, attrIndex) => (
                  <div key={attrIndex} className="p-8 bg-gray-50 rounded-[32px] space-y-6 relative group border border-transparent hover:border-gray-200 transition-all">
                    <button 
                      type="button"
                      onClick={() => removeAttribute(attrIndex)}
                      className="absolute top-6 right-6 p-2 text-gray-400 hover:text-red-500 transition-colors opacity-0 group-hover:opacity-100"
                    >
                      <Trash2 size={18} />
                    </button>

                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-8">
                      <div className="space-y-3">
                        <label className="text-[10px] font-bold uppercase tracking-[0.2em] text-gray-400">Attribute Name</label>
                        <input 
                          type="text"
                          value={attr.name}
                          onChange={(e) => updateAttributeName(attrIndex, e.target.value)}
                          placeholder="e.g. Color, Size"
                          className="w-full px-5 py-3.5 bg-white border border-gray-200 rounded-2xl text-sm font-medium focus:outline-none focus:ring-2 focus:ring-black/5 focus:border-black transition-all"
                        />
                      </div>
                      <div className="space-y-3">
                        <label className="text-[10px] font-bold uppercase tracking-[0.2em] text-gray-400">Add Value</label>
                        <div className="flex gap-3">
                          <input 
                            type="text"
                            placeholder="e.g. Navy, XL"
                            className="flex-1 px-5 py-3.5 bg-white border border-gray-200 rounded-2xl text-sm font-medium focus:outline-none focus:ring-2 focus:ring-black/5 focus:border-black transition-all"
                            onKeyDown={(e) => {
                              if (e.key === 'Enter') {
                                e.preventDefault();
                                addAttributeValue(attrIndex, (e.target as HTMLInputElement).value);
                                (e.target as HTMLInputElement).value = '';
                              }
                            }}
                          />
                          <button 
                            type="button"
                            onClick={(e) => {
                              const input = e.currentTarget.previousElementSibling as HTMLInputElement;
                              addAttributeValue(attrIndex, input.value);
                              input.value = '';
                            }}
                            className="w-12 h-12 flex items-center justify-center bg-black text-white rounded-2xl hover:bg-gray-800 transition-all shadow-lg shadow-black/10"
                          >
                            <Plus size={20} />
                          </button>
                        </div>
                      </div>
                    </div>

                    <div className="flex flex-wrap gap-3">
                      {attr.values.map((val, valIndex) => (
                        <div 
                          key={valIndex}
                          className="flex items-center gap-3 bg-white border border-gray-100 pl-4 pr-2 py-2 rounded-2xl group/val shadow-sm hover:shadow-md transition-all"
                        >
                          {val.hex && (
                            <div className="w-4 h-4 rounded-full border border-black/5 shadow-inner" style={{ backgroundColor: val.hex }} />
                          )}
                          <span className="text-xs font-bold text-gray-900">{val.name}</span>
                          
                          {attr.name.toLowerCase() === 'color' && (
                            <div className="relative">
                              <button 
                                type="button" 
                                onClick={() => setActiveColorPicker(
                                  activeColorPicker?.attrIndex === attrIndex && activeColorPicker?.valIndex === valIndex 
                                  ? null 
                                  : { attrIndex, valIndex }
                                )}
                                className={`p-1.5 rounded-lg transition-colors color-picker-trigger ${
                                  activeColorPicker?.attrIndex === attrIndex && activeColorPicker?.valIndex === valIndex 
                                  ? 'bg-gray-100 text-black' 
                                  : 'hover:bg-gray-50 text-gray-400'
                                }`}
                              >
                                <Tag size={12} />
                              </button>
                              {activeColorPicker?.attrIndex === attrIndex && activeColorPicker?.valIndex === valIndex && (
                                <div className="absolute bottom-full left-1/2 -translate-x-1/2 mb-3 z-50 bg-white p-3 rounded-[24px] shadow-2xl border border-gray-100 color-picker-container">
                                  <HexColorPicker 
                                    color={val.hex || '#000000'} 
                                    onChange={(newHex) => {
                                      const newAttrs = [...(formData.attributes || [])];
                                      const newValues = [...newAttrs[attrIndex].values];
                                      newValues[valIndex] = { ...newValues[valIndex], hex: newHex };
                                      newAttrs[attrIndex] = { ...newAttrs[attrIndex], values: newValues };
                                      setFormData({ ...formData, attributes: newAttrs });
                                    }} 
                                  />
                                </div>
                              )}
                            </div>
                          )}

                          <button 
                            type="button"
                            onClick={() => removeAttributeValue(attrIndex, valIndex)}
                            className="p-1.5 text-gray-300 hover:text-red-500 hover:bg-red-50 rounded-lg transition-all"
                          >
                            <X size={14} />
                          </button>
                        </div>
                      ))}
                      {attr.values.length === 0 && (
                        <p className="text-[10px] font-bold uppercase tracking-widest text-gray-300 italic py-2">No values added yet</p>
                      )}
                    </div>
                  </div>
                ))}

                <div className="flex flex-col items-center justify-center py-12 px-8 bg-gray-50 rounded-[40px] border-2 border-dashed border-gray-200 group hover:border-black/10 transition-all">
                  <button 
                    type="button"
                    onClick={generateVariants}
                    disabled={!formData.attributes || formData.attributes.length === 0 || formData.attributes.some(a => !a.name || a.values.length === 0)}
                    className="px-12 py-5 bg-white border border-gray-200 rounded-full text-[10px] font-bold uppercase tracking-[0.3em] text-gray-400 hover:text-black hover:border-black hover:shadow-xl hover:-translate-y-1 disabled:opacity-50 disabled:cursor-not-allowed disabled:hover:translate-y-0 disabled:hover:shadow-none transition-all"
                  >
                    Generate Variant Matrix
                  </button>
                  <p className="mt-4 text-[10px] font-medium text-gray-400 uppercase tracking-widest">
                    {(!formData.attributes || formData.attributes.length === 0) 
                      ? "Add attributes first to generate combinations" 
                      : "Creates all possible combinations of your attributes"}
                  </p>
                </div>
              </div>
            </div>

            <div className="pt-12 border-t border-gray-100 space-y-8">
              <div className="space-y-1">
                <h3 className="text-xl font-bold">Luxury Details</h3>
                <p className="text-sm text-gray-500">Define the provenance and archive details for this piece.</p>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-6">
                <div className="space-y-2">
                  <label className="text-[10px] font-bold uppercase tracking-[0.2em] text-gray-400">Crafted In</label>
                  <input 
                    type="text"
                    value={formData.provenance?.craftedIn || ''}
                    onChange={(e) => setFormData({ ...formData, provenance: { ...formData.provenance, craftedIn: e.target.value } })}
                    placeholder="e.g. Florence, Italy"
                    className="w-full px-4 py-3 border border-gray-200 rounded-2xl focus:outline-none focus:ring-1 focus:ring-black"
                  />
                </div>
                <div className="space-y-2">
                  <label className="text-[10px] font-bold uppercase tracking-[0.2em] text-gray-400">Delivery</label>
                  <input 
                    type="text"
                    value={formData.provenance?.delivery || ''}
                    onChange={(e) => setFormData({ ...formData, provenance: { ...formData.provenance, delivery: e.target.value } })}
                    placeholder="e.g. Complimentary Express"
                    className="w-full px-4 py-3 border border-gray-200 rounded-2xl focus:outline-none focus:ring-1 focus:ring-black"
                  />
                </div>
                <div className="space-y-2">
                  <label className="text-[10px] font-bold uppercase tracking-[0.2em] text-gray-400">Returns</label>
                  <input 
                    type="text"
                    value={formData.provenance?.returns || ''}
                    onChange={(e) => setFormData({ ...formData, provenance: { ...formData.provenance, returns: e.target.value } })}
                    placeholder="e.g. 30-Day Concierge"
                    className="w-full px-4 py-3 border border-gray-200 rounded-2xl focus:outline-none focus:ring-1 focus:ring-black"
                  />
                </div>
                <div className="space-y-2">
                  <label className="text-[10px] font-bold uppercase tracking-[0.2em] text-gray-400">Authenticity</label>
                  <input 
                    type="text"
                    value={formData.provenance?.authenticity || ''}
                    onChange={(e) => setFormData({ ...formData, provenance: { ...formData.provenance, authenticity: e.target.value } })}
                    placeholder="e.g. Digital Certificate"
                    className="w-full px-4 py-3 border border-gray-200 rounded-2xl focus:outline-none focus:ring-1 focus:ring-black"
                  />
                </div>
              </div>

              <div className="space-y-6">
                <div className="space-y-2">
                  <label className="text-[10px] font-bold uppercase tracking-[0.2em] text-gray-400">Technical Specifications</label>
                  <textarea 
                    rows={3}
                    value={formData.atelierArchive?.technicalSpecs || ''}
                    onChange={(e) => setFormData({ ...formData, atelierArchive: { ...formData.atelierArchive, technicalSpecs: e.target.value } })}
                    placeholder="Detail the craftsmanship and materials..."
                    className="w-full px-4 py-3 border border-gray-200 rounded-2xl focus:outline-none focus:ring-1 focus:ring-black resize-none"
                  />
                </div>
                <div className="space-y-2">
                  <label className="text-[10px] font-bold uppercase tracking-[0.2em] text-gray-400">Care Instructions</label>
                  <textarea 
                    rows={3}
                    value={formData.atelierArchive?.careInstructions || ''}
                    onChange={(e) => setFormData({ ...formData, atelierArchive: { ...formData.atelierArchive, careInstructions: e.target.value } })}
                    placeholder="How to maintain this piece..."
                    className="w-full px-4 py-3 border border-gray-200 rounded-2xl focus:outline-none focus:ring-1 focus:ring-black resize-none"
                  />
                </div>
              </div>
            </div>

            <div className="pt-12 border-t border-gray-100 space-y-8">
              <div className="flex justify-between items-end">
                <div className="space-y-1">
                  <h3 className="text-xl font-bold">Variant Matrix</h3>
                  <p className="text-sm text-gray-500">Manage price, stock, and SKUs for each combination.</p>
                </div>
                {formData.variants && formData.variants.length > 0 && (
                  <button 
                    type="button"
                    onClick={() => setFormData({ ...formData, variants: [] })}
                    className="text-[10px] font-bold uppercase tracking-widest text-red-500 hover:text-red-600 transition-colors"
                  >
                    Clear All Variants
                  </button>
                )}
              </div>

              <div className="overflow-x-auto">
                <table className="w-full text-left border-collapse">
                  <thead>
                    <tr className="border-b border-gray-100">
                      <th className="py-4 text-[10px] font-bold uppercase tracking-widest text-gray-400">Variant</th>
                      <th className="py-4 text-[10px] font-bold uppercase tracking-widest text-gray-400">SKU</th>
                      <th className="py-4 text-[10px] font-bold uppercase tracking-widest text-gray-400">Price Override</th>
                      <th className="py-4 text-[10px] font-bold uppercase tracking-widest text-gray-400">Stock</th>
                      <th className="py-4"></th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-gray-50">
                    {formData.variants?.map((variant, index) => (
                      <tr key={variant.id || `variant-${index}`} className="group">
                        <td className="py-4">
                          <div className="flex flex-col">
                            <span className="text-xs font-bold text-gray-900">
                              {Object.values(variant.attributes).join(' / ')}
                            </span>
                            <div className="flex flex-wrap gap-1 mt-1">
                              {Object.entries(variant.attributes).map(([key, val]) => (
                                <span key={key} className="text-[8px] font-bold bg-gray-100 px-1.5 py-0.5 rounded uppercase tracking-wider text-gray-400">
                                  {key}: {val}
                                </span>
                              ))}
                            </div>
                          </div>
                        </td>
                        <td className="py-4">
                          <input 
                            type="text"
                            value={variant.sku}
                            onChange={(e) => updateVariantData(index, 'sku', e.target.value)}
                            className="w-32 px-2 py-1 border border-gray-100 rounded-lg text-xs focus:outline-none focus:ring-1 focus:ring-black"
                          />
                        </td>
                        <td className="py-4">
                          <input 
                            type="number"
                            placeholder={formData.price.toString()}
                            value={variant.price || ''}
                            onChange={(e) => updateVariantData(index, 'price', e.target.value ? Number(e.target.value) : null)}
                            className="w-24 px-2 py-1 border border-gray-100 rounded-lg text-xs focus:outline-none focus:ring-1 focus:ring-black"
                          />
                        </td>
                        <td className="py-4">
                          <input 
                            type="number"
                            value={variant.stock}
                            onChange={(e) => updateVariantData(index, 'stock', Number(e.target.value))}
                            className="w-20 px-2 py-1 border border-gray-100 rounded-lg text-xs focus:outline-none focus:ring-1 focus:ring-black"
                          />
                        </td>
                        <td className="py-4 text-right">
                          <button 
                            type="button"
                            onClick={() => removeVariant(index)}
                            className="p-2 text-gray-300 hover:text-red-500 transition-colors opacity-0 group-hover:opacity-100"
                          >
                            <Trash2 size={16} />
                          </button>
                        </td>
                      </tr>
                    ))}
                    {(!formData.variants || formData.variants.length === 0) && (
                      <tr key="empty-variants">
                        <td colSpan={5} className="py-12 text-center text-gray-400 text-sm italic">
                          No variants generated. Define attributes above to start.
                        </td>
                      </tr>
                    )}
                  </tbody>
                </table>
              </div>
            </div>
          </div>
        </div>

        <div className="space-y-6">
          <div className="bg-white p-8 rounded-3xl border border-gray-100 shadow-sm space-y-6">
            <div className="flex justify-between items-center">
              <label className="text-sm font-bold uppercase tracking-widest text-gray-400">Images</label>
              <div className="flex gap-2">
                <input
                  type="text"
                  placeholder="Paste URL"
                  className="text-xs border-gray-200 rounded-xl focus:ring-black focus:border-black w-32"
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      handleImageAdd((e.target as HTMLInputElement).value);
                      (e.target as HTMLInputElement).value = '';
                    }
                  }}
                />
                <button 
                  type="button"
                  onClick={(e) => {
                    const input = e.currentTarget.previousElementSibling as HTMLInputElement;
                    handleImageAdd(input.value);
                    input.value = '';
                  }}
                  className="p-2 bg-black text-white rounded-xl hover:bg-gray-800 transition-colors"
                >
                  <Plus size={18} />
                </button>
              </div>
            </div>
            
            <DndContext
              sensors={sensors}
              collisionDetection={closestCenter}
              onDragEnd={handleDragEnd}
              modifiers={[restrictToWindowEdges]}
            >
              <SortableContext
                items={normalizeProductImages(formData.images).map(img => img.url)}
                strategy={rectSortingStrategy}
              >
                <div className="grid grid-cols-2 gap-4">
                  {formData.images.map((image, index) => (
                    <SortableImage
                      key={typeof image === 'string' ? image : (image as ProductImage).url}
                      image={typeof image === 'string' ? { url: image } : (image as ProductImage)}
                      index={index}
                      onRemove={handleImageRemove}
                      onUpdate={handleImageUpdate}
                      onMakePrimary={handleMakePrimary}
                      availableColors={availableColors}
                    />
                  ))}
                  {formData.images.length === 0 && (
                    <div className="col-span-full py-12 border-2 border-dashed border-gray-100 rounded-3xl flex flex-col items-center justify-center text-gray-400 space-y-2">
                      <ImageIcon size={32} strokeWidth={1} />
                      <p className="text-[10px] font-bold uppercase tracking-widest">No images added</p>
                    </div>
                  )}
                </div>
              </SortableContext>
            </DndContext>
            <p className="text-[9px] text-gray-400 font-medium italic">Drag to reorder. First is primary.</p>
          </div>

          {(formData.syncSource === 'ewity' || formData.ewityProductId) && (
            <div className="bg-zinc-50 p-6 rounded-3xl border border-zinc-200 space-y-3">
              <div className="flex items-center justify-between">
                <span className="text-[10px] font-bold uppercase tracking-[0.2em] text-zinc-500">
                  Ewity POS Sync
                </span>
                <span className="px-2 py-0.5 rounded-full bg-zinc-900 text-white text-[9px] font-bold uppercase tracking-wider">
                  Synced
                </span>
              </div>
              <div className="space-y-2 text-xs">
                <div className="flex justify-between gap-2">
                  <span className="text-zinc-500">Product ID</span>
                  <span className="font-mono font-semibold text-zinc-900 truncate">
                    {formData.ewityProductId || '—'}
                  </span>
                </div>
                <div className="flex justify-between gap-2">
                  <span className="text-zinc-500">Location ID</span>
                  <span className="font-mono font-semibold text-zinc-900 truncate">
                    {formData.ewityLocationId || '—'}
                  </span>
                </div>
                <div className="flex justify-between gap-2">
                  <span className="text-zinc-500">Last Synced</span>
                  <span className="font-medium text-zinc-700 text-right">
                    {formData.lastSyncedAt?.toDate
                      ? formData.lastSyncedAt.toDate().toLocaleString()
                      : typeof formData.lastSyncedAt === 'string'
                      ? new Date(formData.lastSyncedAt).toLocaleString()
                      : '—'}
                  </span>
                </div>
              </div>
              <p className="text-[10px] text-zinc-400 leading-relaxed pt-1">
                Storefront descriptions, images, provenance, and atelier archive fields are preserved across Ewity syncs.
              </p>
            </div>
          )}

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
                <span>{isEditing ? 'Update Product' : 'Save Product'}</span>
              </>
            )}
          </button>
        </div>
      </form>
    </div>
  );
}
