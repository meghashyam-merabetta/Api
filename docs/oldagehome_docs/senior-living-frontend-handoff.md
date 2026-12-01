# Senior Living Subscription — Frontend & Backend Integration Handoff

This document describes the live APIs for `/senior-living`, the dedicated Senior Living subscription plan & checkout (Razorpay + HDFC), server-side home locking, Peace-of-Mind admission refund reporting, enquiries, and wishlist sync.

---

## 1. Public Old-Age Homes (Server-Side Locking)

### List Homes
- **GET** `/api/app/old-age-homes?limit=500&offset=0` *(also supports `city`, `state`, `service`, `q`, `cursor`)*
- **Auth:** Optional (`customer_auth` cookie or `Authorization: Bearer <token>`).
- **Behavior:**
  - Only homes where both `oldagehome.poc_client.status = 'ACTIVE'` and `oldagehome.poc_admin.status = 'ACTIVE'` (`deleted_at IS NULL`) are returned.
  - Unsubscribed / guest users receive full details (`locked: false`) for up to **3 `ACTIVE` `Trust/NGO` homes** only.
  - All other homes return a redacted stub (`locked: true`):
    ```json
    {
      "id": "uuid",
      "locked": true,
      "organizationType": "Private",
      "city": "Pune",
      "state": "Maharashtra"
    }
    ```
  - Active subscribers receive `locked: false` with full details for all homes in their `unlockedHomeIds`.

### Get Single Home Detail
- **GET** `/api/app/old-age-homes/:id`
- **Auth:** Optional.
- **Responses:**
  - `200`: `{ "data": { ...fullHome, "locked": false } }`
  - `403`: `{ "error": "Subscription required to view this home", "code": "SUBSCRIPTION_REQUIRED" }`
  - `404`: `{ "error": "Old age home not found" }`

---

## 2. Subscription Plan & Dedicated Checkout (100% Independent of CMS Products)

Senior Living plans are stored in **`oldagehome.senior_living_plans`** (completely independent of `public.products` and inaccessible to CMS product editing, deletion, copying, coupons, or mixed product carts).

### Get Live Plan Details
- **GET** `/api/app/senior-living/plan` *(Public)*
- **Response (`200`):**
  ```json
  {
    "data": {
      "planId": "senior-living-6m",
      "planName": "Senior Living Plus - 6-Month Area Access",
      "description": "6-month access to up to 10 verified Private and Trust/NGO senior living homes...",
      "priceInr": 999,
      "mrpInr": 999,
      "amountPaise": 99900,
      "currency": "INR",
      "durationMonths": 6,
      "unlockLimit": 10,
      "searchRadiusKm": 20,
      "active": true
    }
  }
  ```

### Create Dedicated Subscription Checkout
- **POST** `/api/app/senior-living/subscription/checkout` *(Customer Auth Required)*
- **Strict Body** *(coupons, quantities, prices, and mixed cart items are rejected)*:
  ```json
  {
    "requestKey": "unique-idempotency-key",
    "area": "Wakad",
    "city": "Pune",
    "state": "Maharashtra",
    "pinCode": "411046"
  }
  ```
- **Concurrency & Duplicate Protection:**
  - Acquires a per-customer transaction lock (`pg_advisory_xact_lock`).
  - Returns `409` if the customer already has an active unexpired subscription.
  - Replays idempotently when called with the same `requestKey` + location.
- **Response (`201` / `200`):**
  - **When Razorpay is active for Website (`paymentProvider: "razorpay"`):**
    Returns `data.razorpay: { key, order_id, amount, currency }`. Open Razorpay Checkout modal and verify via `POST /api/app/senior-living/subscription/checkout/:id/payment-confirmation`.
  - **When HDFC is active (`paymentProvider: "hdfc"`):**
    Returns `data.paymentUrl`. Redirect browser to `paymentUrl`.

### Confirm Razorpay Payment
- **POST** `/api/app/senior-living/subscription/checkout/:id/payment-confirmation` *(Customer Auth Required)*
- **Body:**
  ```json
  {
    "razorpay_order_id": "order_...",
    "razorpay_payment_id": "pay_...",
    "razorpay_signature": "64-char-hex-hmac"
  }
  ```
- **Response (`200`):** `{ "data": { "checkoutId": "MB...", "paymentStatus": "Paid", "subscription": { ...activeSubscription } } }`

### Poll / Reconcile Checkout Status
- **GET** `/api/app/senior-living/subscription/checkout/:id` *(Customer Auth Required)*
- Reconciles payment with Razorpay/HDFC and returns `{ "data": { ..., "subscription": ... } }`.

---

## 3. Subscription Status & Peace-of-Mind Admission Refund

### Get Active Subscription
- **GET** `/api/app/senior-living/subscription` *(Customer Auth Required)*
- **Response (`200`):** `{ "data": SeniorLivingSubscription | null }`

### Report Admission Confirmation
- **POST** `/api/app/senior-living/subscription/admission-confirm` *(Customer Auth Required)*
- **Body:** `{ "homeId": "uuid-from-unlockedHomeIds", "notes": "Admitted on 10 Dec" }`

---

## 4. Senior Living Enquiries & Wishlist

- **Submit Enquiry (unlocked homes only):** `POST /api/app/senior-living/enquiries` *(returns `403 SUBSCRIPTION_REQUIRED` if home is locked)*
- **List My Enquiries:** `GET /api/app/senior-living/enquiries` *(Customer Auth Required)*
- **Save / Remove Home in Wishlist:** `PUT /api/app/wishlist/items/home:<uuid>` and `DELETE /api/app/wishlist/items/home:<uuid>` *(Customer Auth Required)*
