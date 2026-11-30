# Razorpay operations and staging checklist

## Before any approved activation

1. Obtain authoritative copies or migration history for `037-hdfc-sdk-sessions.sql` and `040-product-inventory-reservations.sql`. Verify deployed revision, PostgreSQL schema, ownership, constraints, inventory relations and privileges. The current migration runner remains blocked by its missing files.
2. Apply `041-razorpay-payment-persistence.sql` transactionally, then apply `041-razorpay-order-index.sql` through an autocommit client with stop-on-error. Do not wrap the concurrent index phase in an outer transaction. Verify the metadata constraint is validated and the named indexes are unique, ready and valid. Investigate invalid index remnants before retry.
3. Keep `PAYMENT_DEFAULT_PROVIDER=hdfc` and `RAZORPAY_ENABLED=false` through HDFC browser, native SDK, callback and COD smoke tests. Configure Razorpay `RAZORPAY_ENVIRONMENT=sandbox`, `RAZORPAY_ACCOUNT_REF` (stable internal reference), `RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET`, `RAZORPAY_WEBHOOK_ACCOUNT_ID` (provider `acc_…` ID) and `RAZORPAY_WEBHOOK_SECRET` through approved secret configuration.
4. Configure `POST /api/payments/razorpay/webhook` for payment authorized/failed/captured and order paid events. Verify account binding, raw signature, retries and monitoring. With approval, use `PAYMENT_DEFAULT_PROVIDER=razorpay` **and** `RAZORPAY_ENABLED=true` for sandbox checkout acceptance tests. Check the local application and schema harness results and require separate approval before any shared or live activation.
5. To deactivate, set `PAYMENT_DEFAULT_PROVIDER=hdfc` and `RAZORPAY_ENABLED=false`. Keep matching credentials, webhook routing and workers for existing Razorpay checkouts. Roll back application code only to a version that can continue reconciling outstanding payments, or after arranging compatible reconciliation. Retain both financial tables after payment activity starts. Empty-schema rollback can drop the scoped expression index concurrently, then drop the new tables and checkout metadata constraint in a transaction.

## Uncertain remote creation

Find Razorpay checkouts with `session_state='unknown'` and absent `payload.gatewayOrderId`. Use the internal checkout ID as the provider receipt. Look for an existing order via authorized provider tooling. Independently verify one exact match for receipt, integer amount, currency, account and mode. Multiple candidates or inconclusive evidence require review, with the fence left in place. Do not resubmit the create request.

An authorized operator can attach the verified ID in a reviewed transaction that locks the checkout and conditionally updates only a still-unknown Razorpay checkout with the same amount, currency, account and environment and no order ID. Preserve the checkout ID and payment state, set the session ready, and document the operator, evidence and outcome in the operational audit trail. The unique index must accept the scoped ID. Use ordinary reconciliation after attachment. This release has no automatic attachment or resubmission utility.

## Captures and webhook recovery

- Find `checkout_gateway_payments.review_code='additional_capture'`. Use `checkout_id` to locate the checkout and `is_fulfillment_payment` to identify the winner. Review the extra payment with the provider under the stored account. Do not repeat fulfilment. Refund operations are outside this release.
- Inspect inbox `received`, `retryable` and `review` events by scope and order/payment IDs. Expired processing leases are reclaimed automatically. For a reviewed transient failure, reconcile provider state and requeue only with explicit authorization and no current lease. Preserve the original digest and event identity. Investigate digest conflicts using authorized provider delivery records before taking any action.
- Open Razorpay checkouts with a stored order ID remain eligible for polling past the HDFC seven-day window when their stock state is reserved or released. Charged orders are not continuously polled. Rely on durable webhooks, customer status refresh and operations reconciliation for additional late captures. Unknown order assignments and review events require operator follow-up. Dismissing the UI does not expire the order or release stock.

## Credential rotation

Keep the same stable account reference when rotating keys for the same merchant and mode. Verify the replacement keys can fetch outstanding orders and confirm any required callback replay strategy before revoking old credentials. The current adapter uses one configured API secret and one webhook secret. Old client signatures and retried deliveries signed with an earlier secret can be rejected after rotation. Arrange an overlap or provider delivery/reconciliation plan before changing secrets, and do not recycle the account reference for a different merchant. This process supports one active Razorpay account/environment pair per deployment.
