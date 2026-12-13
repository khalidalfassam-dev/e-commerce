# EventHub

An event-ticket storefront. Events, bundles, and orders are stored in Supabase. The cart and this browser's order history are kept in localStorage.

## Files

- `index.html`: page shell, header, and footer
- `styles.css`: all styling
- `app.js`: router, Supabase API calls, cart, checkout, sign-in, and admin
- `.gitignore`: ignore rules for the repo

## Run it

Open the folder with a local web server. Opening `index.html` directly as a file won't run the script.

Any static server works, for example:

```powershell
cd "C:\Users\khali\OneDrive\Desktop\e commerce"
npx serve .
```

Then visit the URL it prints (usually http://localhost:3000).

## Pages

| Route | What it does |
| --- | --- |
| `#/` | Browse events, search, and filter by category |
| `#/event/<id>` | Event details, ticket option and quantity picker, add to cart |
| `#/cart` | Edit quantities, remove items, see totals |
| `#/checkout` | Enter name and email, place an order |
| `#/orders` | Orders placed from this browser |
| `#/login` | Admin sign-in |
| `#/admin` | Create, edit, or delete events and bundles (admins only) |

## Backend (Supabase)

- **Tables:** `events`, `ticket_bundles`, `orders`, `order_items`, `admins`.
- **Visitors** can read events and bundles. They cannot read orders or change anything.
- **Orders** are created by the `place_order()` function, which checks prices, the 10-ticket limit, and remaining stock on the server.
- **Admins** are sign-in accounts whose user ID is in the `admins` table. The `is_admin()` function checks this, and row-level security uses it to limit event and bundle changes to admins.
- The publishable key in `app.js` is meant to be public. The database rules are what protect the data.

To make someone an admin, create their account under Authentication → Users in the Supabase dashboard, then run:

```sql
insert into public.admins (user_id)
select id from auth.users where email = 'person@example.com';
```

## Local browser storage

| Key | Contents |
| --- | --- |
| `eh_cart` | `[{ eventId, bundleId, qty }]` |
| `eh_orders` | Orders placed from this browser |
| `eh_session` | Admin sign-in session |

Clearing site data in the browser erases the cart, order history, and sign-in.

## Notes

- **No payment is taken.** Checkout records the order and updates ticket counts. Don't add card fields without a payment provider.
- Each order is limited to 10 tickets per event.
- Image URLs must be full `http://` or `https://` links.
