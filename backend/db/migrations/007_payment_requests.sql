BEGIN;

-- A request for a passenger to pay a ticket by mobile money. Money only counts once the provider confirms it:
-- the request becomes a row in payments (method mobile_money) at that moment, exactly once.
CREATE TABLE payment_requests (
    id                bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    company_id        bigint NOT NULL REFERENCES companies(id),
    ticket_id         bigint NOT NULL REFERENCES tickets(id),
    provider          text NOT NULL,
    msisdn            text NOT NULL CHECK (msisdn ~ '^[0-9]{8,15}$'),
    amount_cents      integer NOT NULL CHECK (amount_cents > 0),
    -- needs_review: money arrived but could not be applied (for example the ticket was paid in cash meanwhile).
    status            text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','succeeded','failed','expired','needs_review')),
    provider_ref      text,
    failure_reason    text CHECK (char_length(failure_reason) <= 300),
    requested_by      bigint REFERENCES users(id),
    client_request_id uuid NOT NULL,
    payment_client_id uuid NOT NULL DEFAULT gen_random_uuid(),
    created_at        timestamptz NOT NULL DEFAULT now(),
    updated_at        timestamptz NOT NULL DEFAULT now(),
    settled_at        timestamptz,
    UNIQUE (company_id, client_request_id)
);
CREATE UNIQUE INDEX payment_requests_provider_ref_key ON payment_requests (provider, provider_ref) WHERE provider_ref IS NOT NULL;
CREATE UNIQUE INDEX payment_requests_one_pending ON payment_requests (ticket_id) WHERE status = 'pending';
CREATE INDEX payment_requests_inbox_idx ON payment_requests (company_id, status, created_at DESC);

COMMIT;
