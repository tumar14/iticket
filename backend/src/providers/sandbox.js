import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';

// A FAKE payment provider for development and tests. It moves no money and does not model any real provider.
// Phone numbers decide the outcome: ending 00 fails, ending 11 stays pending until approve() is called, anything else
// succeeds on the first status check. Webhooks are signed with HMAC-SHA256 using the secret in PAYMENT_WEBHOOK_SECRET_FILE.
export function createSandboxProvider() {
  const requests = new Map();

  const outcome = (msisdn) => (msisdn.endsWith('00') ? 'failed' : msisdn.endsWith('11') ? 'pending' : 'succeeded');

  return {
    name: 'sandbox',

    async requestPayment({ msisdn, amountCents }) {
      const providerRef = `sbx_${randomUUID()}`;
      requests.set(providerRef, { amountCents, status: outcome(msisdn), reason: outcome(msisdn) === 'failed' ? 'Insufficient funds (sandbox)' : undefined });
      return { providerRef };
    },

    async checkStatus(providerRef) {
      const r = requests.get(providerRef);
      if (!r) return { status: 'failed', reason: 'Unknown reference' };
      return { status: r.status, amountCents: r.amountCents, reason: r.reason };
    },

    // Test hook: the passenger approves on their phone.
    approve(providerRef) {
      const r = requests.get(providerRef);
      if (r) r.status = 'succeeded';
    },

    verifyWebhook({ rawBody, headers }) {
      const file = process.env.PAYMENT_WEBHOOK_SECRET_FILE;
      if (!file) throw new Error('Webhook secret is not configured');
      const secret = readFileSync(file, 'utf8').trim();
      const expected = createHmac('sha256', secret).update(rawBody).digest();
      const given = Buffer.from(String(headers['x-signature'] ?? ''), 'hex');
      if (given.length !== expected.length || !timingSafeEqual(given, expected)) throw new Error('Bad signature');
      const body = JSON.parse(rawBody.toString('utf8'));
      return { providerRef: String(body.providerRef), status: body.status, amountCents: body.amountCents, reason: body.reason };
    },
  };
}
