/**
 * Clay enrichment (push-based, see docs/clay-setup.md):
 *   outbound: POST the lead to the Clay table's webhook source URL (CLAY_TABLE_WEBHOOK_URL);
 *   inbound:  the table's HTTP API column posts the result to /webhooks/clay/enrichment (x-clay-secret).
 * Optional auth header for the webhook source: x-clay-webhook-auth.  // VERIFY in the Clay table's webhook settings
 * Nothing is written to Zoho.
 */
import type { Enricher, EnricherResult } from "../../ports/index.js";
import { TransientError } from "../../ports/index.js";
import { cleanDomain } from "../../enrichment/normalize.js";

export interface ClayEnricherOptions {
  tableWebhookUrl?: string;
  tableWebhookToken?: string;
  fetch: typeof fetch;
}

export function createClayEnricher(opts: ClayEnricherOptions): Enricher {
  return {
    provider: "clay",
    enabled: () => !!opts.tableWebhookUrl,
    async enrich({ requestId, lead }): Promise<EnricherResult> {
      if (!opts.tableWebhookUrl) throw new Error("CLAY_TABLE_WEBHOOK_URL is not set");
      const row = {
        zoho_lead_id: lead.id,
        request_id: requestId,
        email: lead.email ?? null,
        first_name: lead.firstName ?? null,
        last_name: lead.lastName ?? null,
        company: lead.company ?? null,
        domain: cleanDomain(lead.domain) ?? null,
        linkedin_url: lead.linkedinUrl ?? null,
      };
      const res = await opts.fetch(opts.tableWebhookUrl, {
        method: "POST",
        headers: { "content-type": "application/json", ...(opts.tableWebhookToken ? { "x-clay-webhook-auth": opts.tableWebhookToken } : {}) },
        body: JSON.stringify(row),
      });
      if (res.status === 429 || res.status >= 500) throw new TransientError(`clay table webhook ${res.status}`, undefined, res.status);
      if (!res.ok) throw new Error(`clay table webhook ${res.status}: ${(await res.text()).slice(0, 300)}`);
      return { status: "pending" };
    },
  };
}
