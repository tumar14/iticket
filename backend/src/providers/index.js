import { createSandboxProvider } from './sandbox.js';

// A provider module offers three things (see sandbox.js for a working example):
//   requestPayment({ reference, msisdn, amountCents, narration }) -> { providerRef }
//   checkStatus(providerRef)                                      -> { status: 'pending' | 'succeeded' | 'failed', amountCents?, reason? }
//   verifyWebhook({ rawBody, headers })                           -> { providerRef, status, amountCents?, reason? }  (throws if not authentic)
// A real provider is added here once its agreement, credentials and API documentation are in hand.
const factories = { sandbox: createSandboxProvider };
const instances = new Map();

export function activeProvider() {
  const name = process.env.PAYMENT_PROVIDER;
  if (!name) return null;
  if (name === 'sandbox' && process.env.NODE_ENV === 'production') {
    throw new Error('The sandbox payment provider moves no money and must not be used in production');
  }
  if (!factories[name]) throw new Error(`Unknown PAYMENT_PROVIDER "${name}"`);
  if (!instances.has(name)) instances.set(name, factories[name]());
  return instances.get(name);
}

export function providerByName(name) {
  let active = null;
  try { active = activeProvider(); } catch { /* misconfigured: no provider */ }
  return active && active.name === name ? active : null;
}
