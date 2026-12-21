# PROJECT: E-COMMERCE WEBSITE + EWITY POS + BML PAYMENT GATEWAY

## ROLE

You are a senior full-stack developer and system integration engineer working inside my existing Google AI Studio project.

I have an existing e-commerce website built using React and Node.js. The website has:
- An existing React frontend.
- An existing Node.js backend.
- An existing PostgreSQL database.
- An existing admin dashboard.
- Existing product, category, cart, checkout, customer, and order functionality.

Your task is to integrate the existing website with Ewity POS and Bank of Maldives (BML) Payment Gateway.

IMPORTANT: This is an enhancement to an existing application. Do not create a new application or replace the current system.

## PRIMARY OBJECTIVES

1. Automatically synchronize products, prices, categories, variants, and stock from Ewity POS to the website.
2. Send website customer orders directly to Ewity POS.
3. Ensure website orders are visible to staff in Ewity POS, ideally through a dedicated "Web Orders" tab.
4. Support Cash on Delivery (COD).
5. Integrate Bank of Maldives (BML) Payment Gateway for online payments.
6. Design the payment architecture so additional payment gateways can be implemented in the future.
7. Synchronize order statuses and payment statuses between the website and Ewity.
8. Preserve the existing PostgreSQL database, frontend, backend, admin dashboard, authentication, and design.

## DOCUMENTATION

Ewity API documentation supplied by the project owner:

https://documenter.getpostman.com/view/6379014/2sA3Qs9Bcb#715a7e40-4904-4ea0-851b-089436d87012

Additional Ewity Online Ordering Platform API documentation:

https://ewity-api.readme.io/docs/getting-started

Ewity API reference:

https://ewity-api.readme.io/

BML Merchant Services:

https://www.bankofmaldives.com.mv/business-and-sme/business-banking-services/merchant-services

BML Payment Gateway API documentation must be obtained from BML or the merchant's official integration materials.

Documentation is authoritative. Never invent API endpoints, request fields, response fields, credentials, authentication methods, payment signatures, or webhook structures.

# IMPLEMENTATION RULES

- Work exclusively within the existing project.
- Inspect the project before making changes.
- Do not replace the existing database.
- Do not delete existing products, categories, customers, orders, or admin accounts.
- Do not redesign the website unless required for integration.
- Do not hardcode API credentials.
- Do not expose Ewity or BML secret keys in React code.
- All external API requests must originate from the Node.js backend.
- Follow the existing project coding style, architecture, naming conventions, and UI components.
- Use database migrations for schema changes.
- Make migrations backward-compatible wherever possible.
- Maintain existing website functionality.
- Use server-side validation for all checkout and payment operations.
- Use idempotency mechanisms to prevent duplicate orders and payments.
- Use proper transaction handling.
- Include logging and error handling.
- Do not use mock data in production.
- Do not mark payments as successful based only on a frontend redirect.
- Do not assume a payment gateway is activated before its credentials and configuration are supplied.
- Do not bypass authentication or authorization.
- Do not silently ignore integration errors.
- Do not proceed to the next phase until the current phase is completed, tested, and documented.

# PHASE 0 — EXISTING PROJECT AUDIT

First, inspect the entire existing project.

Identify:

- React frontend structure.
- Node.js backend structure.
- PostgreSQL connection and schema.
- Existing product tables and fields.
- Existing category tables.
- Existing inventory or stock tables.
- Existing cart and checkout logic.
- Existing order tables and order statuses.
- Existing payment tables and payment status handling.
- Existing customer tables.
- Existing admin dashboard.
- Existing authentication and authorization.
- Existing API routes.
- Existing environment configuration.
- Existing deployment configuration.
- Existing product image storage.
- Existing background jobs or scheduled tasks.

Prepare a technical integration plan showing:

1. Existing components that can be reused.
2. Existing components that require modification.
3. New backend services required.
4. New database tables or columns required.
5. Ewity API endpoints required.
6. BML API integration requirements.
7. Potential compatibility issues.
8. Security risks.
9. Deployment requirements.

Do not modify files during the initial audit.

Provide the audit results and wait for approval before starting Phase 1.

# PHASE 1 — EWITY POS API CONNECTION AND PRODUCT SYNCHRONIZATION

## 1.1 Ewity API authentication

Implement secure server-side authentication for Ewity.

Use the authentication method and API credentials specified by the applicable Ewity API documentation.

Create secure environment variables, for example:

EWITY_API_BASE_URL=
EWITY_API_TOKEN=
EWITY_ONLINE_LOCATION_ID=
EWITY_PLATFORM_ID=

Only create environment variables that are actually required by the chosen API.

Do not expose credentials to the React frontend.

Create a backend Ewity integration service responsible for:
- API authentication.
- Request handling.
- Response parsing.
- Error handling.
- Rate-limit handling.
- Timeout handling.
- Retry handling.
- Logging.

## 1.2 Product synchronization

Implement product synchronization from Ewity POS to the existing PostgreSQL database.

Synchronize the following fields whenever available:

- Ewity product ID.
- Ewity variant ID.
- Product name.
- Product description.
- SKU.
- Barcode.
- Category.
- Brand.
- Product image.
- Selling price.
- Variant information.
- Unit of measurement.
- Stock quantity.
- Tax information.
- Product availability.
- Active/inactive status.
- Last synchronization timestamp.

Use the appropriate Ewity catalogue API for the selected online location.

Do not use unrelated generic product endpoints if the Online Ordering Platform catalogue API is the correct source for storefront ordering.

## 1.3 Product mapping

Create a stable mapping between the existing website products and Ewity products.

Requirements:

- Ewity IDs must be stored in dedicated fields.
- Do not rely on product names for matching.
- Prevent duplicate product creation.
- Preserve website-specific content.
- Preserve existing product URLs and slugs wherever possible.
- Handle new products.
- Handle updated products.
- Handle deleted or deactivated products.
- Handle products with multiple variants.
- Handle products with no stock.
- Handle products with missing images.

Ewity must be the master source for synchronized product information.

Website-specific content, such as SEO titles, custom descriptions, banners, and featured-product settings, should remain editable in the existing admin dashboard.

## 1.4 Automatic synchronization

Implement scheduled product synchronization.

Recommended initial interval: every 15 minutes.

Use the existing scheduling infrastructure if available. Otherwise implement a suitable server-side scheduler or background job.

Requirements:

- Full initial synchronization.
- Incremental synchronization where supported.
- Periodic reconciliation.
- Manual synchronization.
- Sync status tracking.
- Sync error reporting.
- Retry for transient errors.
- Prevention of overlapping synchronization jobs.

If Ewity provides suitable catalogue webhooks, implement webhook-triggered synchronization as an additional mechanism.

## 1.5 Admin dashboard

Add an Ewity Integration section to the existing admin dashboard.

Include:

- Connection status.
- Last successful sync.
- Next scheduled sync.
- Total synced products.
- Failed sync count.
- Manual "Sync Now" button.
- Sync history.
- Error details.
- Ewity location selection where applicable.

Do not expose secret credentials in the dashboard after they have been saved.

## 1.6 Phase 1 acceptance criteria

- Existing products remain intact.
- Ewity products are imported correctly.
- Product updates synchronize correctly.
- Prices synchronize correctly.
- Stock synchronizes correctly.
- Variants synchronize correctly.
- No duplicate products are created.
- Failed synchronization can be retried.
- Admin dashboard displays integration status.
- Existing website functionality remains operational.

# PHASE 2 — EWITY WEB ORDER INTEGRATION

## 2.1 Architecture

Use the Ewity Online Ordering Platform API when it is appropriate for external website orders.

The documented API uses the `/platform-v1` API family for platform orders.

Do not mix the platform-order API with other Ewity API families without confirming their authentication, schemas, and purposes.

Implement a backend service named according to the existing project conventions, such as:

EwityOrderService

Responsibilities:

- Validate checkout data.
- Validate product availability.
- Validate stock.
- Validate prices.
- Validate customer details.
- Validate delivery information.
- Validate cart quantities.
- Calculate the order using authoritative Ewity data.
- Submit orders to Ewity.
- Retrieve order details.
- Synchronize order statuses.
- Record integration errors.

## 2.2 Cart validation

Before checkout, validate the cart with Ewity.

Use the documented Validate Cart endpoint.

Validate:

- Product variant IDs.
- Quantities.
- Stock availability.
- Current prices.
- Taxes.
- Modifiers where supported.
- Delivery or pickup eligibility.
- Fees where applicable.

Do not trust prices or totals submitted by the React frontend.

If a product is unavailable or its price has changed, inform the customer and require confirmation before checkout.

## 2.3 Order creation

When a customer places an order:

1. Validate the customer's cart against Ewity.
2. Validate customer information.
3. Validate delivery or pickup details.
4. Create a local order record.
5. Submit the order to Ewity.
6. Store the returned Ewity order ID and order number.
7. Store the order status.
8. Store the payment method.
9. Display order confirmation to the customer.
10. Synchronize subsequent order status changes.

The order request must follow the official Ewity API schema.

Required customer information should include:
- Customer name.
- Mobile number.
- Email where applicable.
- Delivery address when delivery is selected.
- Customer notes.

Use the correct Ewity online location ID.

Do not create duplicate orders when the same checkout request is retried.

## 2.4 Web Orders tab in Ewity POS

The preferred requirement is a dedicated "Web Orders" tab or screen within Ewity POS.

Investigate whether this can be implemented using:
- Ewity's existing Online Ordering order queue.
- Ewity's embedded platform application capabilities.
- Ewity's supported custom POS UI extension mechanism.

The objective is for staff to see website orders in Ewity POS without logging into the website admin dashboard.

The Web Orders interface should ideally show:

- New orders.
- Pending orders.
- Accepted orders.
- Preparing orders.
- Ready for pickup.
- On delivery.
- Completed orders.
- Cancelled orders.

Each order should display:

- Website order number.
- Ewity order number.
- Customer name.
- Customer mobile.
- Ordered products.
- Product quantities.
- Total amount.
- Delivery or pickup method.
- Payment method.
- Payment status.
- Customer notes.
- Order creation time.

IMPORTANT:

Do not assume that the standard order-creation API can create a custom native POS tab.

If a native custom tab requires an Ewity developer application, merchant installation, permissions, or additional Ewity approval, identify those requirements.

If the standard Online Ordering queue already displays these orders, use it as the initial implementation and document how to identify website orders.

Do not fabricate a custom POS interface that is not actually supported by Ewity.

## 2.5 Order status synchronization

Synchronize order statuses between Ewity and the website.

Map the actual Ewity statuses to the existing website order statuses.

The synchronization must handle:

- Pending.
- Acknowledged.
- Accepted.
- Ready for pickup.
- On delivery.
- Completed.
- Cancelled.
- Review requested, if applicable.

Do not invent status values in Ewity.

Implement webhook support where available.

If webhooks are unavailable, use scheduled polling.

## 2.6 Order notifications

Notify customers when:

- Order is received.
- Order is accepted.
- Order is being prepared.
- Order is ready.
- Order is dispatched.
- Order is completed.
- Order is cancelled.

Reuse the existing notification infrastructure if available.

Do not create unnecessary new notification providers.

# PHASE 3 — CASH ON DELIVERY AND BML PAYMENT GATEWAY

## 3.1 Payment architecture

Implement a modular payment architecture.

Create a common payment interface using the project's existing backend conventions.

Example conceptual interface:

PaymentProvider:
- createPayment()
- verifyPayment()
- getPaymentStatus()
- handleWebhook()
- refundPayment()

Implement:

1. Cash on Delivery provider.
2. Bank of Maldives (BML) Payment Gateway provider.

Design the architecture so future gateways can be added without rewriting checkout, order processing, or the database.

Future providers must be configurable and must not require changes to the core order service.

## 3.2 Cash on Delivery

Allow customers to select Cash on Delivery at checkout.

Requirements:

- Create the order in Ewity using the documented online-ordering workflow.
- Store COD as the payment method in the website database.
- Keep the payment status unpaid or pending until payment is collected.
- Ensure the payment is not falsely marked as paid.
- Synchronize payment collection when the supported Ewity workflow allows it.
- Display COD clearly in the order details.
- Support COD orders for delivery and pickup, where enabled.

## 3.3 BML Payment Gateway

Integrate BML Payment Gateway.

IMPORTANT: Obtain the actual BML merchant integration documentation before implementing the payment API.

Do not invent BML endpoints or payment request formats.

Use the official BML API specifications for:

- Payment initiation.
- Transaction reference creation.
- Redirect or checkout handling.
- Payment verification.
- Callback handling.
- Webhook verification.
- Transaction status checks.
- Refunds, if supported.

The BML implementation must be server-side.

Store credentials securely using environment variables.

Example variables, to be adapted to official BML documentation:

BML_MERCHANT_ID=
BML_API_KEY=
BML_API_SECRET=
BML_API_BASE_URL=
BML_WEBHOOK_SECRET=

Only implement variables actually required by BML.

## 3.4 BML checkout workflow

The expected workflow is:

1. Customer adds products to the cart.
2. Customer proceeds to checkout.
3. Ewity validates the cart.
4. Website creates a local order.
5. Website submits the order to Ewity.
6. Website initiates BML payment using the official BML integration.
7. Customer completes payment on the BML payment interface.
8. Backend verifies payment using BML's authoritative verification mechanism.
9. Backend updates the local payment record.
10. Backend waits for Ewity order acceptance and bill generation.
11. Backend records the collected payment against the Ewity order using the documented payment API.
12. Website order status and payment status are synchronized.

Important Ewity rule:

The Ewity platform order starts in pending status and has no bill until the merchant accepts it.

The Ewity payment-recording endpoint must not be called before the bill exists.

Handle this condition through webhook notifications or order-status polling.

Do not mark the Ewity order as paid until the payment has been successfully recorded and confirmed.

If the BML payment succeeds before Ewity accepts the order, retain the verified payment locally and retry the Ewity payment-recording step when the order becomes eligible.

If the order is cancelled after successful BML payment, handle the refund or manual-review process using the official BML refund functionality. Never silently discard the payment.

## 3.5 Payment security

Implement:

- Server-side payment verification.
- Secure callback handling.
- Webhook signature verification where specified.
- Idempotent payment processing.
- Duplicate transaction prevention.
- Payment reference tracking.
- Amount validation.
- Currency validation.
- Order-reference validation.
- Audit logs.
- Secure error handling.

Never trust:
- Frontend payment success messages.
- Browser redirect parameters alone.
- User-submitted transaction IDs.
- User-submitted payment amounts.

Do not store card numbers, CVV, or other prohibited cardholder data.

## 3.6 Payment statuses

Use the existing payment status model where possible.

Ensure the system can represent:

- Pending.
- Initiated.
- Successful.
- Failed.
- Cancelled.
- Refunded.
- Partially refunded.
- Awaiting Ewity settlement.

Keep the payment state separate from the order fulfillment state.

# PHASE 4 — POSTGRESQL DATABASE AND DATA INTEGRITY

Inspect the current database schema before making any changes.

Extend the existing database as required.

Potential additions:

- Ewity product mapping fields.
- Ewity order mapping fields.
- Payment provider configuration.
- Payment transactions.
- Ewity synchronization logs.
- Webhook event records.
- Payment reconciliation records.

These are conceptual requirements, not mandatory table names. Follow the existing project schema.

Requirements:

- Use migrations.
- Add unique constraints for external IDs.
- Add indexes where necessary.
- Use transactions for important operations.
- Prevent duplicate orders.
- Prevent duplicate payments.
- Maintain data integrity.
- Preserve existing database data.
- Maintain compatibility with existing frontend queries.
- Use the existing PostgreSQL connection configuration.
- Do not recreate the database.

Implement appropriate audit logging.

# PHASE 5 — ADMIN DASHBOARD ENHANCEMENTS

Enhance the existing admin dashboard.

Add an Ecommerce Integrations section.

Subsections:

1. Ewity POS.
2. Payment Gateways.
3. Sync Logs.
4. Web Order Logs.
5. Payment Reconciliation.

Ewity section:

- Connection status.
- Product sync status.
- Last sync time.
- Manual sync button.
- Error logs.
- Location configuration.

Payment Gateways section:

- BML configuration status.
- Enable/disable BML.
- Enable/disable COD.
- Payment gateway health status.
- Test mode / live mode where officially supported.
- Payment transaction history.

Web Orders section:

- Website order history.
- Ewity order reference.
- Customer details.
- Order status.
- Payment status.
- Synchronization status.
- Error details.

Do not display secrets in plaintext.

Only authorized administrators can manage integrations.

# PHASE 6 — WEBHOOKS, BACKGROUND JOBS, AND RELIABILITY

Implement the required webhook handlers.

Ewity webhook requirements:

- Verify signatures using the documented procedure.
- Use the raw request body when required.
- Reject invalid signatures.
- Handle duplicate event deliveries.
- Store processed event IDs.
- Respond quickly.
- Process events reliably.
- Retry failed internal processing.

Use the actual Ewity event names and payload schemas from its documentation.

Potential events include order status changes and catalogue updates, where supported.

BML webhook requirements:

- Verify the signature using official BML documentation.
- Validate transaction details.
- Prevent duplicate processing.
- Update payment records only after verification.

Implement reliable background jobs for:

- Product synchronization.
- Order status reconciliation.
- Payment reconciliation.
- Failed integration retries.
- Webhook processing.

Use the existing background-job system if available.

Do not create overlapping jobs.

# PHASE 7 — TESTING AND QUALITY ASSURANCE

Test the integration comprehensively.

## Product sync tests

- Initial product import.
- Product update.
- Price update.
- Stock update.
- Product deactivation.
- Variant synchronization.
- Missing product image.
- Duplicate product prevention.
- Ewity API timeout.
- Invalid Ewity credentials.
- Partial sync failure.

## Order tests

- COD checkout.
- BML checkout.
- Delivery order.
- Pickup order.
- Invalid customer information.
- Invalid delivery address.
- Out-of-stock product.
- Price changed before checkout.
- Ewity validation failure.
- Ewity order creation failure.
- Duplicate checkout request.
- Order acceptance.
- Order cancellation.
- Order status update.
- Webhook duplication.

## Payment tests

- BML payment initiation.
- BML payment success.
- BML payment failure.
- BML payment cancellation.
- Invalid payment signature.
- Duplicate callback.
- Incorrect payment amount.
- Incorrect order reference.
- Successful payment before Ewity acceptance.
- Successful payment after Ewity acceptance.
- Ewity payment-recording retry.
- COD payment collection.
- Refund handling.

Use sandbox or test mode wherever available.

Do not perform real payments during development testing.

## Regression testing

Ensure existing website features remain functional:

- Customer registration.
- Login.
- Product browsing.
- Search.
- Categories.
- Cart.
- Checkout.
- Existing admin dashboard.
- Existing order management.
- Existing database operations.

# PHASE 8 — DEPLOYMENT AND PRODUCTION READINESS

Inspect the current deployment environment before making deployment changes.

Prepare:

- Environment variable documentation.
- Database migration instructions.
- Ewity configuration instructions.
- BML merchant configuration instructions.
- Webhook registration instructions.
- Background-job configuration.
- Production logging configuration.
- Monitoring instructions.
- Rollback instructions.

Ensure:

- HTTPS is used.
- API secrets are not committed to Git.
- Production credentials are separate from development credentials.
- Database backups are available before migrations.
- The application starts successfully in production.
- Webhook endpoints are accessible externally.
- Background jobs run reliably in the deployed environment.

Do not assume Google AI Studio Preview is a permanent production environment.

Verify that the deployed hosting environment supports:
- Persistent Node.js execution.
- Background scheduling.
- Webhook endpoints.
- PostgreSQL connections.
- Required server-side environment variables.

If a feature is unsupported by the current hosting environment, explain the limitation and propose a compatible deployment configuration without changing the current deployment automatically.

# PHASE 9 — FINAL VERIFICATION

After completing the implementation, provide a final report containing:

1. Summary of changes.
2. Files created.
3. Files modified.
4. Database migrations created.
5. Ewity endpoints implemented.
6. BML endpoints implemented.
7. Product sync implementation details.
8. Order sync implementation details.
9. Payment workflow implementation details.
10. Web Orders tab implementation status.
11. Test cases executed.
12. Test results.
13. Remaining configuration requirements.
14. Remaining API access requirements.
15. Deployment requirements.
16. Known limitations.

Clearly distinguish between:

- Implemented and tested.
- Implemented but not tested.
- Waiting for credentials.
- Waiting for merchant activation.
- Waiting for Ewity developer approval.
- Not supported by the current API.

Do not claim an integration is live or working if it has not been verified.

# EXECUTION INSTRUCTIONS

Execute this project in phases.

Start with Phase 0 only.

After Phase 0:
- Present the audit.
- Present the implementation plan.
- Identify required credentials and API access.
- Identify any unsupported requirements.
- Wait for my approval.

After approval, execute Phase 1.

Complete and test each phase before proceeding to the next phase.

Do not attempt to implement all phases simultaneously.

Preserve the existing website and database throughout the project.

The ultimate goal is a production-ready e-commerce website connected to Ewity POS, with automatic product synchronization, website orders visible in Ewity POS, COD, BML online payments, and support for future payment gateways.