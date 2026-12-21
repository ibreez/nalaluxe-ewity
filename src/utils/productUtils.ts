import { Product, ProductImage } from '../types';

export function getProductImageUrl(product: Product | undefined, index: number = 0): string {
  if (!product || !product.images || !product.images[index]) return '';
  const img = product.images[index];
  if (typeof img === 'string') return img.trim();
  return (img.url || '').trim();
}

export function normalizeProductImages(images: (ProductImage | string)[] | undefined): ProductImage[] {
  if (!images) return [];
  return images.map(img => typeof img === 'string' ? { url: img } : img);
}
