import React, { useState, useEffect } from 'react';
import { motion, AnimatePresence } from 'motion/react';
import { Link } from 'react-router-dom';
import { ArrowRight, ChevronLeft, ChevronRight } from 'lucide-react';

interface Slide {
  id: string;
  title: string;
  subtitle: string;
  imageUrl: string;
  link: string;
}

interface HeroSliderProps {
  slides: Slide[];
}

export default function HeroSlider({ slides }: HeroSliderProps) {
  const [current, setCurrent] = useState(0);

  useEffect(() => {
    if (slides.length <= 1) return;
    const timer = setInterval(() => {
      setCurrent((prev) => (prev + 1) % slides.length);
    }, 5000);
    return () => clearInterval(timer);
  }, [slides.length]);

  if (slides.length === 0) return null;

  const next = () => setCurrent((prev) => (prev + 1) % slides.length);
  const prev = () => setCurrent((prev) => (prev - 1 + slides.length) % slides.length);

  return (
    <section className="relative h-[90vh] sm:h-[80vh] bg-black overflow-hidden">
      <AnimatePresence mode="wait">
        <motion.div
          key={current}
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: 1 }}
          className="absolute inset-0"
        >
          {slides[current].imageUrl?.trim() ? (
            <motion.img 
              key={`img-${current}`}
              initial={{ scale: 1.1, opacity: 0 }}
              animate={{ scale: 1, opacity: 0.6 }}
              transition={{ duration: 1.5, ease: "easeOut" }}
              src={slides[current].imageUrl.trim()} 
              alt={slides[current].title}
              className="w-full h-full object-cover"
              referrerPolicy="no-referrer"
            />
          ) : null}
          <div className="absolute inset-0 flex flex-col justify-center px-6 sm:px-8 lg:px-16">
            <motion.div
              initial={{ y: 50, opacity: 0 }}
              animate={{ y: 0, opacity: 1 }}
              transition={{ delay: 0.5, duration: 0.8 }}
              className="max-w-3xl"
            >
              <motion.h1 
                initial={{ opacity: 0, y: 20 }}
                animate={{ opacity: 1, y: 0 }}
                transition={{ delay: 0.6, duration: 1.2, ease: [0.22, 1, 0.36, 1] }}
                className="font-serif italic text-[12vw] sm:text-[8vw] lg:text-[7vw] leading-[1] text-white mb-8"
              >
                {slides[current].title}
              </motion.h1>
              <motion.p 
                initial={{ opacity: 0, y: 20 }}
                animate={{ opacity: 1, y: 0 }}
                transition={{ delay: 0.8, duration: 1.2, ease: [0.22, 1, 0.36, 1] }}
                className="text-white/80 text-base sm:text-xl mb-12 max-w-lg font-light leading-relaxed"
              >
                {slides[current].subtitle}
              </motion.p>
              <motion.div
                initial={{ opacity: 0, y: 20 }}
                animate={{ opacity: 1, y: 0 }}
                transition={{ delay: 1, duration: 1.2, ease: [0.22, 1, 0.36, 1] }}
              >
                <Link 
                  to={slides[current].link}
                  className="inline-flex items-center space-x-6 bg-white text-luxury-ink px-10 py-5 sm:px-12 sm:py-6 font-medium uppercase tracking-[0.2em] text-[10px] sm:text-xs hover:bg-luxury-sand transition-all duration-700 group"
                >
                  <span>Explore Collection</span>
                  <ArrowRight size={16} className="group-hover:translate-x-2 transition-transform duration-500" />
                </Link>
              </motion.div>
            </motion.div>
          </div>
        </motion.div>
      </AnimatePresence>

      {slides.length > 1 && (
        <>
          <div className="absolute bottom-12 right-6 sm:bottom-16 sm:right-16 flex space-x-4 z-20">
            <button onClick={prev} className="p-4 border border-white/20 text-white hover:bg-white hover:text-luxury-ink transition-all duration-500 backdrop-blur-sm">
              <ChevronLeft size={20} />
            </button>
            <button onClick={next} className="p-4 border border-white/20 text-white hover:bg-white hover:text-luxury-ink transition-all duration-500 backdrop-blur-sm">
              <ChevronRight size={20} />
            </button>
          </div>
          
          <div className="absolute bottom-12 left-6 sm:bottom-16 sm:left-16 flex items-center space-x-6 z-20">
            <span className="text-[10px] font-medium text-white tracking-[0.4em] uppercase">0{current + 1}</span>
            <div className="flex space-x-2">
              {slides.map((_, i) => (
                <div 
                  key={i}
                  className={`h-[1px] transition-all duration-1000 ${i === current ? 'w-12 bg-white' : 'w-4 bg-white/20'}`}
                />
              ))}
            </div>
            <span className="text-[10px] font-medium text-white/40 tracking-[0.4em] uppercase">0{slides.length}</span>
          </div>
        </>
      )}
    </section>
  );
}
