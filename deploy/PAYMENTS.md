# Mobile money: what is built and what is still needed

The app has everything on our side of mobile money. No real provider is connected. Only the fake `sandbox` provider exists. It moves no money, and the server refuses to start with it when `NODE_ENV=production`. No real provider's API details were assumed anywhere in the code.

## What is built

1. The conductor asks the passenger's phone to approve a payment from the ticket card (Mobile money button, shown only when a provider is set up).
2. The server records a `payment_requests` row, calls the provider, and tracks the answer by polling and by webhook (`POST /payment-webhooks/:provider`, signature checked against the raw body).
3. A successful answer creates exactly one `payments` row (method `mobile_money`). Repeated or simultaneous answers are safe.
4. Odd cases go to `needs_review` for a person to resolve:
   - the amount received differs from the amount requested;
   - money arrived after the ticket was paid in cash or cancelled (refund the passenger);
   - an answer arrives after the 10-minute wait (it is still applied if the ticket is unpaid).
5. Phone numbers are stored for the provider but only the last 3 digits are returned to the apps.

## What must be obtained before going live

Mark all of these "check against the source": the provider's own documents and the regulator decide them.

1. **A provider agreement** (for example MTN MoMo or another Eswatini mobile money operator). Ask for a merchant or collections account. Each company on the platform may need its own merchant account, or the platform operator collects and pays out. That is a business decision that also affects licensing.
2. **API documentation and sandbox credentials** from the provider: the request-payment call, the status call, the webhook format and the signature scheme.
3. **Credentials stored as files**, mode 600, owned by the `iticket` user, referenced from `iticket.env` by path. Keep the master copy in Vaultwarden. Never put them on a command line, in the repository or in logs.
4. **A public HTTPS callback address** for webhooks, with the provider's IP ranges allow-listed if they publish any. The webhook route is rate limited and verifies the signature. Confirm the provider's scheme matches `verifyWebhook` before relying on it.
5. **A provider module** in `backend/src/providers/` offering `requestPayment`, `checkStatus` and `verifyWebhook` (see `sandbox.js`), registered in `providers/index.js`, with tests against the provider's sandbox.
6. **Licensing question.** Ask the provider, and if they cannot answer, the Central Bank of Eswatini, whether collecting fares on behalf of bus operators needs a payment-service licence or only a merchant agreement.
7. **Data protection.** Passenger phone numbers are personal data under the Data Protection Act 2022. Decide the retention period, add it to the privacy notice, and confirm what the provider keeps.
8. **Money operations**: fees (who bears them), settlement timing, refunds, disputes, and daily reconciliation of the provider statement against `payments` and `payment_requests`. The owner dashboard shows payments; a screen for `needs_review` items and refunds is not built yet.
9. **Fares** stay as set by the Road Transportation Board. Mobile money must not add a surcharge unless the rules allow it.

## Going live checklist

1. Provider module added, tested against the provider's sandbox, reviewed.
2. `PAYMENT_PROVIDER` set to the provider's name; webhook secret file in place.
3. A real small-value payment made and traced through to the payments list.
4. A refused payment, an abandoned payment and a late confirmation each tried on purpose.
5. Someone named to check `needs_review` items daily.
