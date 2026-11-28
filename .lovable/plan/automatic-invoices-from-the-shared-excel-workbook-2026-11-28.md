# Automatic invoices from the shared Excel workbook

## User experience
- Add a Microsoft Excel connection for each signed-in staff member, with clear connect/reconnect status on the Invoices page.
- While the Invoices page is open, check the selected workbook every minute and show how many invoices were created or skipped; refresh the invoice list after successful inserts.
- Read medicine names from column A and issued quantities from column F. Split `20+20+20` into three separate invoices, each for quantity 20.
- On first connection, record existing cell contents as a baseline; only new quantity entries are processed, preventing a surprise import of old data.

## Technical approach
- Use the Microsoft Excel App User Connector, derive the provider identity from the authenticated user, and keep each user's encrypted connection key server-side.
- Add protected, durable sync state to prevent duplicate invoices across refreshes or staff members. Create invoices through an authenticated Edge Function, preserving invoice numbering, invoice items, stock updates, and existing invoice-list refresh behavior.
- Verify parsing and idempotency, including the concrete `20+20+20` case, and check the live invoice-page flow.

## Setup dependency
- No Microsoft Excel App User Connector client is configured in this workspace. A workspace admin must create one and enable offline access before staff can connect. Its Microsoft app must allow personal Microsoft accounts and include `https://connector-gateway.lovable.dev/api/v1/app-users/oauth2/callback` as an authorized redirect URI.
