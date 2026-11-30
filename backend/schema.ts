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
];
