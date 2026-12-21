import React from 'react';
import { motion } from 'motion/react';
import { Link } from 'react-router-dom';
import { ArrowRight } from 'lucide-react';

interface BentoItem {
  id: string;
  title: string;
  subtitle: string;
  imageUrl: string;
  link: string;
  gridSpan: 'small' | 'medium' | 'large';
}

interface BentoGridProps {
  items: BentoItem[];
}

export default function BentoGrid({ items }: BentoGridProps) {
  if (items.length === 0) return null;

  const getSpanClass = (span: string) => {
    switch (span) {
      case 'large': return 'md:col-span-8 md:row-span-2';
      case 'medium': return 'md:col-span-4 md:row-span-2';
      default: return 'md:col-span-4 md:row-span-1';
    }
  };

  return (
    <section className="py-24 sm:py-32 px-4 sm:px-8 lg:px-16 bg-luxury-bg">
      <div className="text-center mb-16 sm:mb-24">
        <h2 className="text-4xl sm:text-6xl font-serif italic text-luxury-ink mb-6">
          The <span className="text-luxury-gold">Edit</span>
        </h2>
        <p className="text-luxury-ink/60 text-sm sm:text-base max-w-lg mx-auto font-light tracking-wide">
          Curated stories and seasonal highlights from our creative studio.
        </p>
      </div>

      <div className="grid grid-cols-1 md:grid-cols-12 gap-6 sm:gap-8 auto-rows-[300px] sm:auto-rows-[500px]">
        {items.map((item, i) => (
          <motion.div
            key={item.id}
            initial={{ opacity: 0, y: 20 }}
            whileInView={{ opacity: 1, y: 0 }}
            transition={{ 
              duration: 0.8, 
              delay: i * 0.1,
              ease: [0.21, 0.45, 0.32, 0.9]
            }}
            viewport={{ once: true }}
            className={`relative overflow-hidden rounded-3xl group cursor-pointer ${getSpanClass(item.gridSpan)}`}
          >
            {item.imageUrl?.trim() ? (
              <img 
                src={item.imageUrl.trim()} 
                alt={item.title}
                className="w-full h-full object-cover transition-transform duration-[2000ms] ease-out group-hover:scale-105"
                referrerPolicy="no-referrer"
                loading="lazy"
              />
            ) : (
              <div className="w-full h-full bg-neutral-900" />
            )}
            <div className="absolute inset-0 bg-gradient-to-t from-luxury-ink/80 via-luxury-ink/20 to-transparent opacity-60 group-hover:opacity-80 transition-opacity duration-700" />
            
            <div className="absolute bottom-8 left-8 right-8 sm:bottom-12 sm:left-12 sm:right-12 transform transition-transform duration-700 group-hover:-translate-y-2">
              <p className="text-luxury-bg/70 text-[10px] sm:text-xs uppercase tracking-[0.4em] font-medium mb-3">
                {item.subtitle}
              </p>
              <h3 className="text-luxury-bg text-3xl sm:text-4xl font-serif italic mb-6 leading-tight">
                {item.title}
              </h3>
              <Link 
                to={item.link} 
                className="inline-flex items-center space-x-3 text-luxury-bg text-[10px] sm:text-xs font-semibold uppercase tracking-[0.2em] group/link"
              >
                <span className="relative">
                  Explore
                  <span className="absolute -bottom-1 left-0 w-0 h-px bg-luxury-bg transition-all duration-300 group-hover/link:w-full" />
                </span>
                <ArrowRight size={14} className="transition-transform duration-300 group-hover/link:translate-x-1" />
              </Link>
            </div>
          </motion.div>
        ))}
      </div>
    </section>
  );
}
