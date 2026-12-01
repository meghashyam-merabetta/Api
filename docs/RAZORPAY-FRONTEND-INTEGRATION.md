# Merabetta web and mobile payment API

Use the same API and checkout IDs on web and mobile. The server selects the gateway. Never send a provider selector, price, amount, payment status or merchant credentials in a checkout request. A payment SDK success callback is only input to verification. Treat payment as paid only when the Merabetta response says `paymentStatus: "Paid"`. Show fulfilment separately using `status`, `fulfillmentBlocked` and `isTestOrder`.

## Authentication

- Web uses the existing HttpOnly `customer_auth` cookie. Use credentialed requests and the site's approved Origin for mutations. Do not read the cookie in JavaScript.
- Mobile uses `Authorization: Bearer <customer-session-token>` and `X-App-Client: native`. Use JSON for mutations. Obtain the token through the existing customer login flow and keep it in platform-secure storage.

## Create or resume checkout

`POST /api/app/orders` takes a strict JSON object.

| Field | Contract |
|---|---|
| `paymentMethod` | `online` (default) or `cod`. |
| `requestKey` | Required string, 10–100 characters. Persist one key per checkout submission and reuse it with identical input. |
| `items` | Required array of 1–50 distinct item IDs. Each item is exactly `{ id, quantity }`. ID is 1–100 characters and must resolve to a sellable catalog item. Quantity is an integer 1–99, additionally constrained by catalog limits and stock. |
| `couponCode` | Optional, trimmed and uppercased, then validated against `[A-Z0-9_-]{1,40}`. Only active, eligible codes apply. |
| `coupon` | Optional legacy literal `false`. Omit for new integration. |
| `address` | Required strict object. Trimmed `line1` (5–200), `state` and `city` (2–100), and six-digit `postalCode` starting with 1–9. Optional trimmed `line2`, `landmark`, `buildingName` (max 200) and `houseNumber` (max 100) default to empty strings. Optional nullable `location` is a strict object with `provider: "locationiq"`, `placeId` (max 200), `displayName` (1–2000), numeric `latitude` (−85 to 85), `longitude` (−180 to 180) and a string-to-string `address` map. A selected location requires a house number. |
| `notes` | Optional trimmed string, max 1000, default empty. |

```sh
curl "$API/api/app/orders" \
  -H 'X-App-Client: native' -H "Authorization: Bearer $CUSTOMER_TOKEN" \
  -H 'Content-Type: application/json' \
  --data '{"paymentMethod":"online","requestKey":"demo-checkout-001","items":[{"id":"product:101","quantity":1}],"address":{"line1":"1 Example Lane","city":"Delhi","state":"Delhi","postalCode":"110001"}}'
```

## Order response and gateway launch

Successful creation and confirmation responses return a direct order object. The existing order object contains `id`, `kind`, `inventorySchema`, `date`, `orderNumber`, `status`, `paymentStatus`, `paymentMethod`, `paymentEnvironment`, `isTestOrder`, `fulfillmentBlocked`, `total`, `subtotal`, `discount`, `delivery`, `handling`, `couponCode`, `coupon`, `pricingSettings`, `items` with catalog snapshots, `address`, `addressSnapshot`, `deliveryAddress`, `deliveryNotes`, `orderedBy`, `slot`, `paymentReturnUrl`, `receiptUrl`, and `paymentUrl`. Legacy snapshots can differ. HDFC rows also carry their existing `gatewayAuthMode`. Display totals are rupees.

- **HDFC web:** The existing direct response has no explicit HDFC provider marker. For online payments launch the existing hosted `paymentUrl` when present. Keep the existing return and receipt behavior.
- **HDFC native:** Keep `GET /api/app/orders/:id/payment-session` and its direct response `{ "orderId": "MB…", "sdkPayload": null, "clientId": null }`. The latter two fields can contain existing HDFC SDK values. An expired or unavailable payload can be null. This endpoint returns 409 for Razorpay and terminal HDFC checkouts.
- **Razorpay:** The order response has `paymentProvider: "razorpay"` and may contain the stored `gatewayOrderId`. The gateway launch object is present **only** when the POST response offers launch. HDFC return and receipt URLs are null for Razorpay. No internal account reference or secret is returned.
- **COD:** Keep the regular COD confirmation UI. No online launch applies.

Example Razorpay launch fields on a successful checkout POST (order excerpt):

```json
{
  "id": "MB000000000000000001",
  "orderNumber": "MB000000000000000001",
  "paymentProvider": "razorpay",
  "paymentStatus": "Pending",
  "status": "Payment pending",
  "total": 90,
  "paymentUrl": null,
  "razorpay": { "key": "rzp_test_PLACEHOLDER", "order_id": "order_EXAMPLE", "amount": 9000, "currency": "INR" }
}
```

Use `razorpay.key` as the public SDK key, `order_id` as the provider SDK order ID, and `amount` as integer paise. Keep the internal checkout `id` separately for Merabetta requests. `201` indicates new launch data, `200` can be a ready replay or terminal/COD state, and `202` is a saved or pending checkout response. Always inspect the body before launching. An absent launch object is a reason to refresh, even on a successful HTTP response.

## Confirm and read status

```sh
curl "$API/api/app/orders/$CHECKOUT_ID/payment-confirmation" \
  -H 'X-App-Client: native' -H "Authorization: Bearer $CUSTOMER_TOKEN" \
  -H 'Content-Type: application/json' \
  --data "{\"razorpay_order_id\":\"$GATEWAY_ORDER_ID\",\"razorpay_payment_id\":\"$GATEWAY_PAYMENT_ID\",\"razorpay_signature\":\"$CHECKOUT_SIGNATURE\"}"
```

The strict body contains exactly those three strings. The signature is 64 hexadecimal characters. Forward values from the SDK unchanged. The response is HTTP 200 with the same direct order object as status retrieval, without the create-only `razorpay` launch object. For example, a captured and fulfillable response includes `"paymentStatus":"Paid","status":"Confirmed","fulfillmentBlocked":false`. An authorized or failed individual Razorpay payment can still return `"paymentStatus":"Pending"`.

- `GET /api/app/orders/:id` returns the current direct order object and may reconcile gateway state.
- `GET /api/app/orders` returns `{ "data": [/* order objects */] }`. It includes customer-owned checkout snapshots as well as promoted orders.
- On dismissal or lost connectivity, keep the checkout ID and request key. Read status when the app resumes. On transient errors, retry status with backoff, or retry confirmation with the same callback values. Reuse the original checkout body and request key to retrieve eligible launch data. Never generate a new key to work around an uncertain charge.
- Poll only while a payment screen is active, with backoff and a bounded session. Stop when paid, terminally failed or the screen closes. Recheck pending cases on foreground/history. A paid fulfilment-blocked checkout should show payment received and order under review. Sandbox paid payments do not fulfil real orders.
- Errors use `{ "error": "..." }`. Validation errors use 422 with `details`; 401 means login required, 403 can mean an invalid Origin, 404 means the checkout is unavailable to this customer, and 409 indicates state/provider conflict or a reused key with different input. A 502 or 503 during a gateway operation can be uncertain. Refresh status before inviting another payment. Invalid confirmation signatures return 422.

Razorpay launch is inactive by default. Before relying on it, confirm the target environment has completed the activation checklist. See [operations and staging checklist](RAZORPAY-OPERATIONS.md).
