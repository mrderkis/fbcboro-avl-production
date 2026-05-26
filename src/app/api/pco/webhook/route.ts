/**
 * PCO Webhooks endpoint — receives `people.v2.events.person.*` events
 * and patches the in-memory people cache so we don't have to re-fetch
 * `?include=person` on every Services API call.
 *
 * PCO payload shape (per https://api.planningcenteronline.com/webhooks docs):
 *   {
 *     "data": [
 *       {
 *         "id": "<delivery_id>",
 *         "type": "EventDelivery",
 *         "attributes": {
 *           "name": "people.v2.events.person.updated",
 *           "attempt": 1,
 *           "payload": "<JSON-string of the Person resource>"
 *         }
 *       }
 *     ]
 *   }
 *
 * Signature: `X-PCO-Webhooks-Authenticity` header = HMAC-SHA256(body, secret)
 */

import {
  verifySignature,
  upsertPerson,
  removePerson,
  type PcoPersonResource,
} from '@/lib/pcoSyncService';

interface EventDelivery {
  id: string;
  type: string;
  attributes: {
    name: string;
    attempt: number;
    payload: string;
  };
}

interface WebhookBody {
  data: EventDelivery[];
}

interface PayloadEnvelope {
  data: PcoPersonResource | null;
}

/**
 * Reads webhook secrets from env. Each PCO subscription has its own
 * authenticity_secret, so we accept any of them. Comma-separated list:
 *   PCO_WEBHOOK_SECRETS=secret1,secret2,secret3
 */
function getWebhookSecrets(): string[] {
  const raw = process.env.PCO_WEBHOOK_SECRETS ?? process.env.PCO_WEBHOOK_SECRET ?? '';
  return raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

export async function POST(request: Request): Promise<Response> {
  const secrets = getWebhookSecrets();
  if (secrets.length === 0) {
    console.error('[pcoWebhook] PCO_WEBHOOK_SECRETS not configured');
    return new Response('webhook secret not configured', { status: 500 });
  }

  let rawBody: string;
  try {
    rawBody = await request.text();
  } catch {
    return new Response('failed to read body', { status: 400 });
  }

  const sig = request.headers.get('x-pco-webhooks-authenticity');
  if (!verifySignature(rawBody, sig, secrets)) {
    console.warn('[pcoWebhook] signature mismatch — rejecting');
    return new Response('signature mismatch', { status: 401 });
  }

  let parsed: WebhookBody;
  try {
    parsed = JSON.parse(rawBody) as WebhookBody;
  } catch {
    return new Response('invalid json', { status: 400 });
  }

  let applied = 0;
  for (const delivery of parsed.data ?? []) {
    const eventName = delivery.attributes?.name ?? '';
    if (!eventName.startsWith('people.v2.events.person.')) continue;

    const payloadStr = delivery.attributes.payload;
    if (!payloadStr) continue;

    let envelope: PayloadEnvelope;
    try {
      envelope = JSON.parse(payloadStr) as PayloadEnvelope;
    } catch {
      continue;
    }

    const person = envelope.data;
    if (!person?.id) continue;

    if (eventName.endsWith('.destroyed')) {
      removePerson(person.id);
    } else {
      upsertPerson(person);
    }
    applied++;
  }

  if (applied > 0) {
    console.log(`[pcoWebhook] applied ${applied} person event(s)`);
  }
  return new Response('ok', { status: 200 });
}
