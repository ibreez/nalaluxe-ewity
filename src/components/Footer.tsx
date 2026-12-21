import { Link } from 'react-router-dom';
import { Facebook, Instagram, Twitter, Mail, Phone, MapPin, ArrowRight, ArrowUpRight } from 'lucide-react';
import { motion } from 'motion/react';

export default function Footer() {
  const currentYear = new Date().getFullYear();

  const footerLinks = [
    {
      title: 'Collections',
      links: [
        { name: 'Apparel', path: '/products?category=Apparel' },
        { name: 'Accessories', path: '/products?category=Accessories' },
        { name: 'Footwear', path: '/products?category=Footwear' },
        { name: 'New Arrivals', path: '/products?sort=newest' },
      ]
    },
    {
      title: 'Support',
      links: [
        { name: 'My Account', path: '/profile' },
        { name: 'Shipping & Returns', path: '/cart' },
        { name: 'Size Guide', path: '#' },
        { name: 'Privacy Policy', path: '#' },
      ]
    },
    {
      title: 'Contact',
      links: [
        { name: '+960 9991103', path: 'https://wa.me/9609991103' },
        { name: 'ibryxx@gmail.com', path: 'mailto:ibryxx@gmail.com' },
        { name: 'Male\', Maldives', path: '#' },
      ]
    }
  ];

  return (
    <footer className="bg-luxury-bg border-t border-luxury-ink/5 pt-32 pb-16 overflow-hidden">
      <div className="max-w-7xl mx-auto px-6 sm:px-8 lg:px-12">
        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-12 gap-16 mb-32">
          {/* Brand Section */}
          <div className="lg:col-span-4 space-y-10">
            <Link to="/" className="text-4xl font-serif italic tracking-tight text-luxury-ink">
              NalaLuxe
            </Link>
            <p className="text-luxury-ink/60 text-sm font-light leading-relaxed max-w-xs tracking-wide">
              Curating the finest luxury apparel and accessories for the modern lifestyle. Quality, elegance, and exclusivity in every piece.
            </p>
            <div className="flex items-center space-x-8">
              {[Instagram, Facebook, Twitter].map((Icon, i) => (
                <a key={i} href="#" className="text-luxury-ink/40 hover:text-luxury-gold transition-colors duration-300">
                  <Icon size={20} strokeWidth={1.2} />
                </a>
              ))}
            </div>
          </div>

          {/* Links Sections */}
          <div className="lg:col-span-8 grid grid-cols-2 sm:grid-cols-3 gap-12">
            {footerLinks.map((section) => (
              <div key={section.title} className="space-y-10">
                <h4 className="text-[11px] font-semibold uppercase tracking-[0.4em] text-luxury-ink/30">{section.title}</h4>
                <ul className="space-y-5">
                  {section.links.map((link) => (
                    <li key={link.name}>
                      <Link 
                        to={link.path} 
                        className="group flex items-center text-[13px] font-light text-luxury-ink/70 hover:text-luxury-ink transition-colors duration-300 tracking-wide"
                      >
                        <span className="relative">
                          {link.name}
                          <span className="absolute -bottom-1 left-0 w-0 h-px bg-luxury-ink transition-all duration-300 group-hover:w-full" />
                        </span>
                        {link.path.startsWith('http') && <ArrowUpRight size={12} className="ml-2 opacity-0 group-hover:opacity-100 transition-opacity" />}
                      </Link>
                    </li>
                  ))}
                </ul>
              </div>
            ))}
          </div>
        </div>

        {/* Bottom Section */}
        <div className="pt-16 border-t border-luxury-ink/5 flex flex-col md:flex-row justify-between items-center gap-10">
          <div className="flex flex-col md:flex-row items-center gap-6 md:gap-12">
            <p className="text-[11px] font-medium text-luxury-ink/30 uppercase tracking-[0.3em]">
              © {currentYear} NalaLuxe
            </p>
            <div className="flex items-center gap-8">
              <Link to="#" className="text-[11px] font-medium text-luxury-ink/30 hover:text-luxury-ink transition-colors uppercase tracking-[0.3em]">Privacy</Link>
              <Link to="#" className="text-[11px] font-medium text-luxury-ink/30 hover:text-luxury-ink transition-colors uppercase tracking-[0.3em]">Terms</Link>
              <Link to="#" className="text-[11px] font-medium text-luxury-ink/30 hover:text-luxury-ink transition-colors uppercase tracking-[0.3em]">Cookies</Link>
            </div>
          </div>
          
          <div className="flex items-center space-x-4">
             <div className="w-10 h-6 bg-luxury-ink/5 rounded-sm" />
             <div className="w-10 h-6 bg-luxury-ink/5 rounded-sm" />
             <div className="w-10 h-6 bg-luxury-ink/5 rounded-sm" />
          </div>
        </div>
      </div>
    </footer>
  );
}
