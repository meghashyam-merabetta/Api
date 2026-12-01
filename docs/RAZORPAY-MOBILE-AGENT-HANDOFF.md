# Android and iOS agent handoff

Inspect the existing mobile cart, checkout, HDFC SDK session, return handling and order history first. Preserve the HDFC native SDK and COD behavior. Use the [shared API contract](RAZORPAY-FRONTEND-INTEGRATION.md), bearer session and `X-App-Client: native`.

Add a Razorpay launcher for the official SDK supported by the app's Android/iOS stack. Choose from server-provided launch data. Pass the public key, provider order ID, paise amount and currency unchanged. Retain the distinct Merabetta checkout ID and original request key across foreground/background transitions. Send SDK confirmation back to Merabetta and render the backend's payment and fulfilment state. Treat cancellation, network loss and app closure as reasons to refresh the same checkout.

Test both platforms, native HDFC regression, COD, absent Razorpay launch data, expired session, repeated SDK callbacks, sandbox, background/foreground recovery, and paid stock review. Store session tokens securely and keep API and webhook secrets out of the app.
