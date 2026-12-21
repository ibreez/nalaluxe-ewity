import { Link } from 'react-router-dom';
import { Edit2, Trash2, Tag } from 'lucide-react';

interface Category {
  id: string;
  name: string;
  description: string;
  slug: string;
  parentId?: string;
  image?: string;
}

interface CategoryTableProps {
  categories: Category[];
  allCategories: Category[];
  loading: boolean;
  searchTerm: string;
  onDelete: (id: string) => void;
}

export default function CategoryTable({ categories, allCategories, loading, searchTerm, onDelete }: CategoryTableProps) {
  const getParentName = (parentId?: string) => {
    if (!parentId) return null;
    return allCategories.find(c => c.id === parentId)?.name;
  };

  // Helper to build a flat list in hierarchical order
  const getHierarchicalList = (items: Category[], parentId: string | null = null, level = 0): (Category & { level: number })[] => {
    return items
      .filter(item => (item.parentId || null) === parentId)
      .reduce((acc, item) => [
        ...acc,
        { ...item, level },
        ...getHierarchicalList(items, item.id, level + 1)
      ], [] as (Category & { level: number })[]);
  };

  const hierarchicalCategories = searchTerm ? categories.map(c => ({ ...c, level: 0 })) : getHierarchicalList(categories);

  return (
    <div className="bg-white rounded-3xl border border-gray-100 shadow-sm overflow-hidden">
      <div className="overflow-x-auto">
        <table className="w-full text-left">
          <thead>
            <tr className="bg-gray-50 text-xs font-bold uppercase tracking-widest text-gray-400">
              <th className="px-6 py-4">Image</th>
              <th className="px-6 py-4">Category Name</th>
              <th className="px-6 py-4">Parent</th>
              <th className="px-6 py-4">Slug</th>
              <th className="px-6 py-4 text-right">Actions</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-gray-50">
            {loading ? (
              [1, 2, 3].map(i => (
                <tr key={i} className="animate-pulse">
                  <td className="px-6 py-4"><div className="h-10 w-10 bg-gray-100 rounded-lg" /></td>
                  <td className="px-6 py-4"><div className="h-6 bg-gray-100 rounded w-32" /></td>
                  <td className="px-6 py-4"><div className="h-6 bg-gray-100 rounded w-24" /></td>
                  <td className="px-6 py-4"><div className="h-4 bg-gray-100 rounded w-24" /></td>
                  <td className="px-6 py-4"><div className="h-4 bg-gray-100 rounded w-8 ml-auto" /></td>
                </tr>
              ))
            ) : hierarchicalCategories.length === 0 ? (
              <tr>
                <td colSpan={5} className="px-6 py-12 text-center text-gray-500">
                  <Tag className="mx-auto mb-4 text-gray-300" size={48} />
                  <p>No categories found.</p>
                </td>
              </tr>
            ) : (
              hierarchicalCategories.map((category) => (
                <tr key={category.id} className="hover:bg-gray-50 transition-colors">
                  <td className="px-6 py-4">
                    <div className="h-10 w-10 rounded-lg overflow-hidden bg-gray-100 border border-gray-100">
                      {category.image ? (
                        <img 
                          src={category.image} 
                          alt={category.name} 
                          className="w-full h-full object-cover"
                          referrerPolicy="no-referrer"
                        />
                      ) : (
                        <div className="w-full h-full flex items-center justify-center text-gray-300">
                          <Tag size={16} />
                        </div>
                      )}
                    </div>
                  </td>
                  <td className="px-6 py-4">
                    <div className="flex items-center">
                      {category.level > 0 && (
                        <div 
                          className="flex items-center" 
                          style={{ marginLeft: `${(category.level - 1) * 24}px` }}
                        >
                          <div className="w-6 h-px bg-gray-200 mr-2" />
                        </div>
                      )}
                      <span className={`text-sm ${category.level === 0 ? 'font-bold' : 'font-medium text-gray-600'}`}>
                        {category.name}
                      </span>
                    </div>
                  </td>
                  <td className="px-6 py-4">
                    {category.parentId ? (
                      <span className="text-xs font-medium px-2 py-1 bg-gray-100 rounded-full text-gray-600">
                        {getParentName(category.parentId)}
                      </span>
                    ) : (
                      <span className="text-xs text-gray-400 italic">None</span>
                    )}
                  </td>
                  <td className="px-6 py-4 text-sm text-gray-500">
                    <code className="bg-gray-100 px-2 py-1 rounded text-xs">{category.slug}</code>
                  </td>
                  <td className="px-6 py-4 text-right">
                    <div className="flex justify-end space-x-2">
                      <Link 
                        to={`/admin/categories/edit/${category.id}`}
                        className="flex items-center space-x-1 px-3 py-1.5 text-xs font-bold uppercase tracking-wider text-gray-400 hover:text-black hover:bg-gray-100 rounded-xl transition-all"
                      >
                        <Edit2 size={14} />
                        <span>Edit</span>
                      </Link>
                      <button 
                        onClick={() => onDelete(category.id)}
                        className="flex items-center space-x-1 px-3 py-1.5 text-xs font-bold uppercase tracking-wider text-gray-400 hover:text-red-500 hover:bg-red-50 rounded-xl transition-all"
                      >
                        <Trash2 size={14} />
                        <span>Delete</span>
                      </button>
                    </div>
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}
