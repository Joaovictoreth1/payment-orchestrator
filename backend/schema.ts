export const migrations = [
  `
  CREATE TABLE merchants (
    id uuid PRIMARY KEY, email text NOT NULL UNIQUE, password_hash text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now()
  );
  CREATE TABLE sessions (
    token_hash text PRIMARY KEY, merchant_id uuid NOT NULL REFERENCES merchants ON DELETE CASCADE,
    expires_at timestamptz NOT NULL
  );
  CREATE TABLE api_keys (
    id uuid PRIMARY KEY, merchant_id uuid NOT NULL REFERENCES merchants ON DELETE CASCADE,
    name text NOT NULL, prefix text NOT NULL, token_hash text NOT NULL UNIQUE,
    created_at timestamptz NOT NULL DEFAULT now(), revoked_at timestamptz
  );
  CREATE TABLE charges (
    id uuid PRIMARY KEY, merchant_id uuid NOT NULL REFERENCES merchants ON DELETE CASCADE,
    amount_cents integer NOT NULL CHECK (amount_cents > 0),
    method text NOT NULL CHECK (method IN ('PIX', 'CARD')),
    provider text NOT NULL CHECK (provider IN ('sandbox', 'mercado_pago')),
    kind text NOT NULL CHECK (kind IN ('charge', 'payment_link')),
    status text NOT NULL CHECK (status IN ('processing','pending','approved','declined','unknown')),
    checkout_url text, provider_id text, payer_email text,
    created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now()
  );
  CREATE INDEX charges_merchant_created ON charges (merchant_id, created_at DESC, id DESC);
  CREATE TABLE idempotency_keys (
    merchant_id uuid NOT NULL REFERENCES merchants ON DELETE CASCADE, key text NOT NULL,
    request_hash text NOT NULL, charge_id uuid NOT NULL REFERENCES charges,
    PRIMARY KEY (merchant_id, key)
  );
  CREATE TABLE webhook_endpoints (
    id uuid PRIMARY KEY, merchant_id uuid NOT NULL REFERENCES merchants ON DELETE CASCADE,
    url text NOT NULL, secret_ciphertext text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(), disabled_at timestamptz
  );
  CREATE TABLE webhook_deliveries (
    id uuid PRIMARY KEY, endpoint_id uuid NOT NULL REFERENCES webhook_endpoints,
    payload text NOT NULL, attempts integer NOT NULL DEFAULT 0,
    next_attempt_at timestamptz NOT NULL DEFAULT now(),
    delivered_at timestamptz, last_error text, last_status integer,
    created_at timestamptz NOT NULL DEFAULT now()
  );
  CREATE INDEX webhook_pending ON webhook_deliveries (next_attempt_at)
    WHERE delivered_at IS NULL AND attempts < 6;
  `,
  `
  CREATE TABLE customers (
    id uuid PRIMARY KEY, merchant_id uuid NOT NULL REFERENCES merchants ON DELETE CASCADE,
    name text NOT NULL, email text NOT NULL, document text, created_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (merchant_id, id)
  );
  CREATE INDEX customers_merchant_created ON customers (merchant_id, created_at DESC, id DESC);
  ALTER TABLE charges ADD COLUMN customer_id uuid,
    ADD FOREIGN KEY (merchant_id, customer_id) REFERENCES customers (merchant_id, id),
    ADD UNIQUE (merchant_id, id),
    ADD COLUMN refunded_cents integer NOT NULL DEFAULT 0 CHECK (refunded_cents BETWEEN 0 AND amount_cents),
    DROP CONSTRAINT charges_status_check,
    ADD CONSTRAINT charges_status_check CHECK (status IN ('processing','pending','approved','declined','unknown','partially_refunded','refunded'));
  CREATE INDEX charges_customer_created ON charges (merchant_id, customer_id, created_at DESC, id DESC) WHERE customer_id IS NOT NULL;
  CREATE TABLE refunds (
    id uuid PRIMARY KEY, merchant_id uuid NOT NULL, charge_id uuid NOT NULL,
    idempotency_key text NOT NULL, requested_cents integer, amount_cents integer NOT NULL CHECK (amount_cents > 0),
    status text NOT NULL CHECK (status IN ('pending','approved','failed')),
    provider_id text, created_at timestamptz NOT NULL DEFAULT now(),
    FOREIGN KEY (merchant_id, charge_id) REFERENCES charges (merchant_id, id) ON DELETE CASCADE,
    UNIQUE (merchant_id, idempotency_key)
  );
  CREATE INDEX refunds_charge ON refunds (merchant_id, charge_id, created_at DESC, id DESC);
  CREATE TABLE charge_events (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    merchant_id uuid NOT NULL, charge_id uuid NOT NULL, type text NOT NULL,
    data jsonb NOT NULL, created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    FOREIGN KEY (merchant_id, charge_id) REFERENCES charges (merchant_id, id) ON DELETE CASCADE
  );
  CREATE INDEX charge_events_timeline ON charge_events (merchant_id, charge_id, id DESC);
  INSERT INTO charge_events (merchant_id, charge_id, type, data, created_at)
    SELECT merchant_id, id, 'created', '{}'::jsonb, created_at FROM charges;
  INSERT INTO charge_events (merchant_id, charge_id, type, data, created_at)
    SELECT merchant_id, id, CASE WHEN status = 'approved' AND method = 'PIX' THEN 'paid' ELSE status END,
      '{}'::jsonb, updated_at FROM charges WHERE status IN ('approved','declined');
  ALTER TABLE webhook_deliveries ADD COLUMN charge_id uuid REFERENCES charges(id) ON DELETE SET NULL,
    ADD COLUMN replay_of uuid;
  UPDATE webhook_deliveries d SET charge_id = c.id
    FROM webhook_endpoints e JOIN charges c ON c.merchant_id = e.merchant_id
    WHERE e.id = d.endpoint_id AND c.id::text = d.payload::jsonb #>> '{data,id}';
  CREATE INDEX webhook_delivery_replays ON webhook_deliveries (endpoint_id, created_at DESC) WHERE replay_of IS NOT NULL;
  `,
  `
  ALTER TABLE refunds ADD COLUMN next_reconcile_at timestamptz NOT NULL DEFAULT (now() + interval '1 minute');
  CREATE INDEX refunds_pending_reconcile ON refunds (next_reconcile_at, id) WHERE status = 'pending';
  `,
];
