import React from 'react';
import { Link, useLocation } from 'react-router-dom';
import { motion } from 'motion/react';

interface BreadcrumbItem {
  label: string;
  path: string;
  isCurrent?: boolean;
}

interface BreadcrumbsProps {
  items?: BreadcrumbItem[];
  className?: string;
}

export default function Breadcrumbs({ items, className = "" }: BreadcrumbsProps) {
  const location = useLocation();

  // Default breadcrumbs based on path if items are not provided
  const generateBreadcrumbs = () => {
    const pathnames = location.pathname.split('/').filter((x) => x);
    const breadcrumbs: BreadcrumbItem[] = [
      { label: 'Home', path: '/' }
    ];

    let currentPath = '';
    pathnames.forEach((name, index) => {
      currentPath += `/${name}`;
      const isLast = index === pathnames.length - 1;
      
      // Basic formatting for names (e.g., product IDs would need special handling)
      let label = name.charAt(0).toUpperCase() + name.slice(1).replace(/-/g, ' ');
      
      // Special cases
      if (name === 'products') label = 'Collection';
      if (name === 'cart') label = 'Boutique Bag';
      if (name === 'profile') label = 'Private Profile';
      
      breadcrumbs.push({
        label,
        path: currentPath,
        isCurrent: isLast
      });
    });

    return breadcrumbs;
  };

  const breadcrumbItems = items || generateBreadcrumbs();

  return (
    <nav className={`flex items-center space-x-4 ${className}`} aria-label="Breadcrumb">
      {breadcrumbItems.map((item, index) => (
        <React.Fragment key={item.path}>
          <div className="flex items-center">
            {item.isCurrent ? (
              <span className="text-[10px] lg:text-[11px] uppercase tracking-[0.2em] font-medium text-luxury-ink">
                {item.label}
              </span>
            ) : (
              <Link 
                to={item.path}
                className="text-[10px] lg:text-[11px] uppercase tracking-[0.2em] font-light text-slate-400 hover:text-luxury-gold transition-colors duration-500"
              >
                <motion.span
                  whileHover={{ letterSpacing: '0.3em' }}
                  transition={{ duration: 0.4 }}
                >
                  {item.label}
                </motion.span>
              </Link>
            )}
          </div>
          
          {index < breadcrumbItems.length - 1 && (
            <span className="text-[10px] text-slate-300 font-light select-none">
              —
            </span>
          )}
        </React.Fragment>
      ))}
    </nav>
  );
}
