# Web agent handoff

Inspect the existing cart, checkout, HDFC hosted launch, HDFC return page and order history in the website repository first. Preserve their behavior and the existing COD path. Use the [shared API contract](RAZORPAY-FRONTEND-INTEGRATION.md) and existing credentialed browser session, including the approved Origin for JSON mutations.

Add a Razorpay browser launcher alongside the HDFC launcher. Choose from the **server response**, with missing provider on an online HDFC response treated as HDFC. Open Razorpay only when the order POST contains the `razorpay` launch object. Keep the checkout ID and request key across redirects, reloads and retries. Submit the SDK callback values to confirmation and render payment and fulfilment from the returned order. On SDK dismissal or request failure, refresh or resume the checkout. Preserve cart contents while the result is uncertain.

Test HDFC, Razorpay, COD, disabled launch, pending and paid, sandbox and fulfilment review, browser refresh, duplicated callbacks, and network loss. Use synthetic fixtures and the approved sandbox environment when available. Keep API and webhook secrets server-side.
