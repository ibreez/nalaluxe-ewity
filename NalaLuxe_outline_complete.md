NalaLuxe: Complete Feature Map & App Outline
NalaLuxe is a premium luxury fashion e-commerce platform tailored for the Maldivian market. It combines high-end editorial design with robust full-stack functionality to provide a seamless "concierge-style" shopping experience.
1. Information Architecture
A tree-style map of the application's routing and structural hierarchy.
code
Text
Root (App.tsx)
├── Public / Storefront (Navbar & Footer)
│   ├── Home (/) — Hero, Featured Collections, Social Feed
│   ├── Catalog (/products) — Search, Category Filters, Sorting
│   │   └── Product Detail (/product/:id) — Variants, Reviews, Related Items
│   ├── Shopping Cart (/cart) — Item Management, Checkout Flow
│   ├── Authentication (/login) — Google OAuth Integration
│   ├── Member Profile (/profile) — Tabbed Interface
│   │   ├── Personal Info (Membership Tiers)
│   │   ├── Saved Address (Shipping Management)
│   │   ├── My Orders (History & Tracking)
│   │   ├── Wishlist (Curated Items)
│   │   └── Settings (Notification Preferences)
│   └── Post-Purchase (/order-success) — AI Receipt Verification Upload
│
└── Admin Suite (/admin) — Restricted Access
    ├── Dashboard — Analytics Overview
    ├── Catalog Management (Products & Categories)
    ├── Order Management — Status Updates & Verification
    ├── User Management — Role Assignments
    ├── Content Management (Homepage, Banners, Discounts)
    └── System Settings

2. Functional Features
Storefront Pages
Page	Must-Have Features	Delight Features
Home	Dynamic Banners, Category Navigation	Interactive Bento Grids, Animated Social Feed
Catalog	Real-time Search, Category Filtering	Multi-criteria Sorting, Skeleton Loading States
Product Detail	Variant Selection (Size/Color), Pricing	Review Sentiment Analysis, Related Item Sliders
Cart & Checkout	Quantity Adjustment, Address Validation	Mini-Cart Preview, Real-time Total Calculation
Profile	Order History, Personal Data Management	Membership Tiers (Gold/Platinum/Diamond)
Specialized Built-in Features
AI-Powered Receipt Verification: Automates the verification of bank transfer screenshots (common in the Maldives) using Gemini AI to extract transaction IDs and amounts.
Dynamic Membership Engine: Automatically promotes users to higher tiers (Silver → Gold → Platinum → Diamond) based on acquisition frequency.
Real-time Inventory Sync: Firestore-backed state ensures stock levels are accurate across all sessions.
3. User Flow
The step-by-step journey from discovery to fulfillment.
Landing: User arrives at the Home Page; greeted by high-impact editorial banners and curated "New Arrivals."
Discovery: User uses the Global Search or Mega Menu to filter by collection (e.g., "Luxury Bags").
Evaluation: User clicks a product; reviews high-resolution imagery, selects a size, and reads verified member reviews.
Selection: User adds item to Dynamic Cart (managed via Redux); continues shopping or proceeds to checkout.
Transaction: User selects a saved address from their profile, chooses a payment method, and confirms the order.
Verification: On the Order Success page, the user uploads their bank transfer receipt. The AI Verification engine processes the image.
Management: User tracks the order status (Processing → Shipped → Delivered) via the Member Profile dashboard.

4. Data & State Management
Global State (Redux Toolkit)
Auth State: Tracks currentUser object, role (Admin/User), and authentication status.
Cart State: Manages an array of cartItems, calculating subtotal, tax, and shipping dynamically.
Wishlist State: Persists a curated list of product IDs for the user across sessions.
Database Schema (Firebase Firestore)
products: Name, description, price, stock, variants, images, category.
categories: Name, slug, cover image.
orders: UserID, item list, total, status, payment reference, receipt URL.
users: Profile data, saved addresses, membership tier, marketing preferences.
homepage_config: Dynamic layout settings for the Hero, Bento, and Carousel sections.

5. Future Scalability
AI Personal Stylist: Integrate a Gemini-powered chatbot that recommends outfits based on the user's past purchases and current Maldivian weather/events.
Loyalty Points System: A "NalaPoints" ledger where users earn points for every MVR spent, redeemable for exclusive discounts or early access to drops.
Multi-Vendor Marketplace: Expand the Admin suite to allow local Maldivian designers to list their own products, with NalaLuxe acting as the premium fulfillment partner.
Progressive Web App (PWA): Implement service workers and manifest files to allow users to "install" the app on their mobile devices for offline wishlist browsing and push notifications.
Live Concierge Integration: A direct WhatsApp or in-app chat integration for high-tier (Diamond) members to request specific luxury items not currently in the catalog.
Tech Stack Summary
Frontend: React 18, TypeScript, Vite.
Styling: Tailwind CSS (Utility-first), Framer Motion (Animations).
Backend/BaaS: Firebase (Auth, Firestore, Storage).
State: Redux Toolkit.
Intelligence: Google Gemini API (Receipt OCR & Content Generation).
Icons: Lucide React.