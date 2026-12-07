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
  `
  CREATE TABLE users (
    id uuid PRIMARY KEY, email text NOT NULL UNIQUE, password_hash text NOT NULL
  );
  INSERT INTO users SELECT id, email, password_hash FROM merchants;
  ALTER TABLE merchants DROP COLUMN password_hash, DROP CONSTRAINT merchants_email_key;
  CREATE TABLE merchant_members (
    merchant_id uuid NOT NULL REFERENCES merchants ON DELETE CASCADE,
    user_id uuid NOT NULL REFERENCES users ON DELETE CASCADE,
    role text NOT NULL CHECK (role IN ('owner','admin','viewer')),
    PRIMARY KEY (merchant_id, user_id)
  );
  INSERT INTO merchant_members SELECT id, id, 'owner' FROM merchants;
  CREATE INDEX merchant_members_user ON merchant_members (user_id, merchant_id);
  ALTER TABLE sessions ADD COLUMN user_id uuid REFERENCES users ON DELETE CASCADE;
  UPDATE sessions SET user_id = merchant_id;
  ALTER TABLE sessions ALTER COLUMN user_id SET NOT NULL, ALTER COLUMN merchant_id DROP NOT NULL;
  CREATE TABLE merchant_invites (
    id uuid PRIMARY KEY, merchant_id uuid NOT NULL REFERENCES merchants ON DELETE CASCADE,
    email text NOT NULL, role text NOT NULL CHECK (role IN ('owner','admin','viewer')),
    token_hash text NOT NULL UNIQUE, expires_at timestamptz NOT NULL,
    accepted_at timestamptz
  );
  CREATE TABLE audit_log (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    merchant_id uuid NOT NULL REFERENCES merchants, actor_kind text NOT NULL CHECK (actor_kind IN ('user','api_key')),
    actor_id uuid NOT NULL, ip inet, action text NOT NULL, target_id uuid NOT NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp()
  );
  CREATE INDEX audit_log_merchant ON audit_log (merchant_id, id DESC);
  CREATE FUNCTION audit_log_append_only() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'Audit log is append-only'; END;
  $$;
  CREATE TRIGGER audit_log_append_only BEFORE UPDATE OR DELETE OR TRUNCATE ON audit_log
    FOR EACH STATEMENT EXECUTE FUNCTION audit_log_append_only();
  `,
  `
  CREATE TABLE plans (
    id uuid PRIMARY KEY, merchant_id uuid NOT NULL REFERENCES merchants ON DELETE CASCADE,
    name text NOT NULL, amount_cents integer NOT NULL CHECK (amount_cents > 0),
    interval text NOT NULL CHECK (interval IN ('month','year')),
    trial_days integer NOT NULL CHECK (trial_days BETWEEN 0 AND 365),
    created_at timestamptz NOT NULL DEFAULT now(), UNIQUE (merchant_id, id)
  );
  CREATE INDEX plans_merchant_created ON plans (merchant_id, created_at DESC, id DESC);
  CREATE TABLE subscriptions (
    id uuid PRIMARY KEY, merchant_id uuid NOT NULL REFERENCES merchants ON DELETE CASCADE,
    plan_id uuid NOT NULL, customer_id uuid NOT NULL, status text NOT NULL CHECK (status IN ('active','past_due','canceled')),
    cancel_at_period_end boolean NOT NULL DEFAULT false, billing_anchor timestamptz NOT NULL,
    next_bill_at timestamptz, period_number integer NOT NULL DEFAULT 0, current_charge_id uuid,
    created_at timestamptz NOT NULL DEFAULT now(), UNIQUE (merchant_id, id),
    FOREIGN KEY (merchant_id, plan_id) REFERENCES plans (merchant_id, id),
    FOREIGN KEY (merchant_id, customer_id) REFERENCES customers (merchant_id, id),
    FOREIGN KEY (merchant_id, current_charge_id) REFERENCES charges (merchant_id, id)
  );
  CREATE INDEX subscriptions_due ON subscriptions (next_bill_at, id) WHERE next_bill_at IS NOT NULL;
  CREATE INDEX subscriptions_merchant_created ON subscriptions (merchant_id, created_at DESC, id DESC);
  CREATE INDEX subscriptions_current_charge ON subscriptions (merchant_id, current_charge_id) WHERE current_charge_id IS NOT NULL;
  CREATE TABLE subscription_periods (
    merchant_id uuid NOT NULL, subscription_id uuid NOT NULL, period_number integer NOT NULL,
    period_start timestamptz NOT NULL, charge_id uuid NOT NULL,
    PRIMARY KEY (merchant_id, subscription_id, period_number),
    FOREIGN KEY (merchant_id, subscription_id) REFERENCES subscriptions (merchant_id, id) ON DELETE CASCADE,
    FOREIGN KEY (merchant_id, charge_id) REFERENCES charges (merchant_id, id),
    UNIQUE (charge_id)
  );
  `,
  `
  CREATE TABLE user_totp (
    user_id uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    secret_ciphertext text NOT NULL,
    confirmed boolean NOT NULL DEFAULT false,
    last_step bigint,
    backups text[] NOT NULL DEFAULT '{}'
  );
  `,
  `
  CREATE TABLE email_outbox (
    id text PRIMARY KEY, merchant_id uuid NOT NULL REFERENCES merchants(id),
    message_ciphertext text NOT NULL, attempts integer NOT NULL DEFAULT 0,
    next_attempt_at timestamptz NOT NULL DEFAULT now(),
    expires_at timestamptz,
    sent_at timestamptz
  );
  CREATE INDEX email_outbox_due ON email_outbox (next_attempt_at)
    WHERE sent_at IS NULL AND attempts < 8;
  CREATE TABLE operation_counts (
    metric text NOT NULL, outcome text NOT NULL, value bigint NOT NULL DEFAULT 0,
    PRIMARY KEY (metric, outcome)
  );
  CREATE FUNCTION count_payment_operation() RETURNS trigger LANGUAGE plpgsql AS $count$
  DECLARE outcome_value text;
  BEGIN
    IF TG_TABLE_NAME = 'charges' THEN
      IF TG_OP = 'UPDATE' AND OLD.status = NEW.status THEN RETURN NEW; END IF;
      outcome_value := NEW.status;
    ELSE
      IF OLD.attempts = NEW.attempts THEN RETURN NEW; END IF;
      outcome_value := CASE WHEN NEW.delivered_at IS NOT NULL THEN 'delivered' ELSE 'failed' END;
    END IF;
    INSERT INTO operation_counts VALUES (TG_TABLE_NAME, outcome_value, 1)
      ON CONFLICT (metric, outcome) DO UPDATE SET value = operation_counts.value + 1;
    RETURN NEW;
  END;
  $count$;
  CREATE TRIGGER count_charge_status AFTER INSERT OR UPDATE OF status ON charges
    FOR EACH ROW EXECUTE FUNCTION count_payment_operation();
  CREATE TRIGGER count_webhook_attempts AFTER UPDATE OF attempts ON webhook_deliveries
    FOR EACH ROW EXECUTE FUNCTION count_payment_operation();
  `,
  `
  ALTER TABLE api_keys ADD COLUMN expires_at timestamptz, ADD COLUMN scopes text[],
    ADD CONSTRAINT api_keys_scopes CHECK (scopes IS NULL OR (cardinality(scopes) > 0
      AND scopes <@ ARRAY['read','charges:write','refunds:write','customers:write','billing:write']::text[]));
  `,
  `
  CREATE TABLE coupons (
    id uuid PRIMARY KEY, merchant_id uuid NOT NULL REFERENCES merchants ON DELETE CASCADE,
    code text NOT NULL, kind text NOT NULL CHECK (kind IN ('percent','fixed')),
    value integer NOT NULL CHECK (value > 0 AND (kind <> 'percent' OR value <= 100)),
    periods integer CHECK (periods > 0),
    max_redemptions integer CHECK (max_redemptions > 0),
    redeemed integer NOT NULL DEFAULT 0,
    expires_at timestamptz, archived_at timestamptz, created_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (merchant_id, code)
  );
  ALTER TABLE subscriptions ADD COLUMN coupon_code text, ADD COLUMN discount_kind text,
    ADD COLUMN discount_value integer, ADD COLUMN discount_periods integer,
    ADD COLUMN dunning_at timestamptz, ADD COLUMN dunning_started_at timestamptz,
    ADD COLUMN dunning_attempt integer NOT NULL DEFAULT 0;
  CREATE INDEX subscriptions_dunning_due ON subscriptions (dunning_at, id) WHERE dunning_at IS NOT NULL;
  ALTER TABLE charges DROP CONSTRAINT charges_amount_cents_check,
    ADD CONSTRAINT charges_amount_cents_check CHECK (amount_cents > 0 OR (amount_cents = 0 AND provider = 'sandbox' AND status = 'approved'));
  `,
  `
  ALTER TABLE email_outbox ADD COLUMN sending_at timestamptz;
  DROP INDEX email_outbox_due;
  CREATE INDEX email_outbox_due ON email_outbox (next_attempt_at)
    WHERE sent_at IS NULL AND sending_at IS NULL AND attempts < 8;
  `,
  `
  ALTER TABLE api_keys DROP CONSTRAINT api_keys_scopes,
    ADD CONSTRAINT api_keys_scopes CHECK (scopes IS NULL OR (cardinality(scopes) > 0
      AND scopes <@ ARRAY['read','charges:write','refunds:write','customers:write','billing:write','webhooks:read']::text[]));
  `,
  { version: 1000, sql: `
  CREATE TABLE invite_mail_quota (
    actor_id uuid NOT NULL,
    recipient_hash text NOT NULL,
    queued_at timestamptz NOT NULL DEFAULT clock_timestamp()
  );
  CREATE INDEX invite_mail_quota_actor ON invite_mail_quota (actor_id, queued_at);
  CREATE INDEX invite_mail_quota_recipient ON invite_mail_quota (recipient_hash, queued_at);
  CREATE INDEX invite_mail_quota_queued ON invite_mail_quota (queued_at);
  ` },
  { version: 1001, sql: `
  LOCK TABLE charges IN EXCLUSIVE MODE;
  ALTER TABLE api_keys DROP CONSTRAINT api_keys_scopes,
    ADD CONSTRAINT api_keys_scopes CHECK (scopes IS NULL OR (cardinality(scopes) > 0
      AND scopes <@ ARRAY['read','charges:write','refunds:write','customers:write','billing:write','webhooks:read','payouts:write']::text[]));
  CREATE TABLE sandbox_ledger_settings (
    singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
    fee_bps integer NOT NULL DEFAULT 0 CHECK (fee_bps BETWEEN 0 AND 10000),
    settle_seconds integer NOT NULL DEFAULT 86400 CHECK (settle_seconds BETWEEN 0 AND 2592000)
  );
  INSERT INTO sandbox_ledger_settings DEFAULT VALUES;
  CREATE TABLE balance_entries (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    merchant_id uuid NOT NULL REFERENCES merchants,
    kind text NOT NULL CHECK (kind IN ('capture','fee','refund','dispute','dispute_reversal','payout')),
    source_id uuid NOT NULL,
    charge_id uuid,
    amount_cents integer NOT NULL CHECK (
      (kind IN ('capture','dispute_reversal') AND amount_cents >= 0)
      OR (kind IN ('fee','refund','dispute','payout') AND amount_cents < 0)),
    counter_account text NOT NULL,
    counter_cents integer GENERATED ALWAYS AS (-amount_cents) STORED,
    available_at timestamptz NOT NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    UNIQUE (merchant_id, kind, source_id),
    FOREIGN KEY (merchant_id, charge_id) REFERENCES charges (merchant_id, id)
  );
  CREATE INDEX balance_entries_merchant ON balance_entries (merchant_id, id DESC);
  CREATE INDEX balance_entries_available ON balance_entries (merchant_id, available_at);
  CREATE TRIGGER balance_entries_append_only BEFORE UPDATE OR DELETE OR TRUNCATE ON balance_entries
    FOR EACH STATEMENT EXECUTE FUNCTION audit_log_append_only();
  CREATE TABLE payouts (
    id uuid PRIMARY KEY, merchant_id uuid NOT NULL REFERENCES merchants,
    amount_cents integer NOT NULL CHECK (amount_cents > 0),
    idempotency_key text NOT NULL, created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    UNIQUE (merchant_id, idempotency_key)
  );
  INSERT INTO balance_entries (merchant_id, kind, source_id, charge_id, amount_cents, counter_account, available_at, created_at)
    SELECT c.merchant_id, 'capture', c.id, c.id, c.amount_cents, 'sandbox_clearing',
      COALESCE(approval.at, c.updated_at), COALESCE(approval.at, c.updated_at)
    FROM charges c
    LEFT JOIN LATERAL (
      SELECT min(e.created_at) AS at FROM charge_events e
      WHERE e.merchant_id = c.merchant_id AND e.charge_id = c.id AND e.type IN ('approved','paid')
    ) approval ON true
    WHERE c.provider = 'sandbox' AND c.status IN ('approved','partially_refunded','refunded');
  INSERT INTO balance_entries (merchant_id, kind, source_id, charge_id, amount_cents, counter_account, available_at, created_at)
    SELECT r.merchant_id, 'refund', r.id, r.charge_id, -r.amount_cents, 'sandbox_clearing', r.created_at, r.created_at
    FROM refunds r JOIN charges c ON c.merchant_id = r.merchant_id AND c.id = r.charge_id
    WHERE c.provider = 'sandbox' AND r.status = 'approved';
  CREATE FUNCTION lock_sandbox_balance(merchant uuid) RETURNS void LANGUAGE sql AS $lock$
    SELECT pg_advisory_xact_lock(hashtextextended('sandbox-balance:' || merchant, 0));
  $lock$;
  CREATE FUNCTION post_sandbox_capture() RETURNS trigger LANGUAGE plpgsql AS $capture$
  DECLARE settled timestamptz; fee integer;
  BEGIN
    IF NEW.provider <> 'sandbox' OR NEW.status <> 'approved' THEN RETURN NEW; END IF;
    IF TG_OP = 'UPDATE' AND OLD.status = 'approved' THEN RETURN NEW; END IF;
    PERFORM lock_sandbox_balance(NEW.merchant_id);
    SELECT clock_timestamp() + make_interval(secs => settle_seconds),
      (NEW.amount_cents::bigint * fee_bps / 10000)::integer INTO settled, fee FROM sandbox_ledger_settings;
    INSERT INTO balance_entries (merchant_id, kind, source_id, charge_id, amount_cents, counter_account, available_at)
      VALUES (NEW.merchant_id, 'capture', NEW.id, NEW.id, NEW.amount_cents, 'sandbox_clearing', settled);
    IF fee > 0 THEN
      INSERT INTO balance_entries (merchant_id, kind, source_id, charge_id, amount_cents, counter_account, available_at)
        VALUES (NEW.merchant_id, 'fee', NEW.id, NEW.id, -fee, 'sandbox_revenue', settled);
    END IF;
    RETURN NEW;
  END;
  $capture$;
  CREATE TRIGGER sandbox_capture AFTER INSERT OR UPDATE OF status ON charges
    FOR EACH ROW EXECUTE FUNCTION post_sandbox_capture();
  CREATE FUNCTION post_sandbox_refund() RETURNS trigger LANGUAGE plpgsql AS $refund$
  DECLARE settled timestamptz;
  BEGIN
    IF NEW.status <> 'approved' THEN RETURN NEW; END IF;
    IF TG_OP = 'UPDATE' AND OLD.status = 'approved' THEN RETURN NEW; END IF;
    SELECT available_at INTO settled FROM balance_entries
      WHERE merchant_id = NEW.merchant_id AND kind = 'capture' AND source_id = NEW.charge_id;
    IF NOT FOUND THEN RETURN NEW; END IF;
    PERFORM lock_sandbox_balance(NEW.merchant_id);
    INSERT INTO balance_entries (merchant_id, kind, source_id, charge_id, amount_cents, counter_account, available_at)
      VALUES (NEW.merchant_id, 'refund', NEW.id, NEW.charge_id, -NEW.amount_cents, 'sandbox_clearing', settled);
    RETURN NEW;
  END;
  $refund$;
  CREATE TRIGGER sandbox_refund AFTER INSERT OR UPDATE OF status ON refunds
    FOR EACH ROW EXECUTE FUNCTION post_sandbox_refund();
  ` },
  { version: 1002, sql: `
  ALTER TABLE api_keys DROP CONSTRAINT api_keys_scopes,
    ADD CONSTRAINT api_keys_scopes CHECK (scopes IS NULL OR (cardinality(scopes) > 0
      AND scopes <@ ARRAY['read','charges:write','refunds:write','customers:write','billing:write','webhooks:read','payouts:write','disputes:write']::text[]));
  CREATE TABLE disputes (
    id uuid PRIMARY KEY, merchant_id uuid NOT NULL, charge_id uuid NOT NULL,
    amount_cents integer NOT NULL CHECK (amount_cents > 0),
    status text NOT NULL DEFAULT 'open' CHECK (status IN ('open','won','lost')),
    evidence text, evidence_at timestamptz, evidence_due_at timestamptz NOT NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(), resolved_at timestamptz,
    FOREIGN KEY (merchant_id, charge_id) REFERENCES charges (merchant_id, id),
    UNIQUE (merchant_id, charge_id)
  );
  CREATE INDEX disputes_merchant_created ON disputes (merchant_id, created_at DESC, id DESC);
  ` },
  { version: 1003, sql: `
  CREATE TABLE invoice_sequences (
    merchant_id uuid PRIMARY KEY REFERENCES merchants, last_number bigint NOT NULL CHECK (last_number > 0)
  );
  CREATE TABLE invoices (
    merchant_id uuid NOT NULL, charge_id uuid NOT NULL, number bigint NOT NULL CHECK (number > 0),
    amount_cents integer NOT NULL CHECK (amount_cents >= 0), issued_at timestamptz NOT NULL,
    PRIMARY KEY (merchant_id, charge_id), UNIQUE (merchant_id, number), UNIQUE (charge_id),
    FOREIGN KEY (merchant_id, charge_id) REFERENCES charges (merchant_id, id)
  );
  INSERT INTO invoices
    SELECT c.merchant_id, c.id, row_number() OVER (PARTITION BY c.merchant_id ORDER BY c.created_at, c.id),
      c.amount_cents, COALESCE(approval.at, c.updated_at)
    FROM charges c
    LEFT JOIN LATERAL (
      SELECT min(e.created_at) AS at FROM charge_events e
      WHERE e.merchant_id = c.merchant_id AND e.charge_id = c.id AND e.type IN ('approved','paid')
    ) approval ON true
    WHERE c.status IN ('approved','partially_refunded','refunded');
  INSERT INTO invoice_sequences SELECT merchant_id, max(number) FROM invoices GROUP BY merchant_id;
  CREATE FUNCTION issue_paid_invoice() RETURNS trigger LANGUAGE plpgsql AS $invoice$
  DECLARE next_number bigint;
  BEGIN
    IF NEW.status <> 'approved' THEN RETURN NEW; END IF;
    IF TG_OP = 'UPDATE' AND OLD.status = 'approved' THEN RETURN NEW; END IF;
    INSERT INTO invoice_sequences (merchant_id, last_number) VALUES (NEW.merchant_id, 1)
      ON CONFLICT (merchant_id) DO UPDATE SET last_number = invoice_sequences.last_number + 1
      RETURNING last_number INTO next_number;
    INSERT INTO invoices VALUES (NEW.merchant_id, NEW.id, next_number, NEW.amount_cents, clock_timestamp());
    RETURN NEW;
  END;
  $invoice$;
  CREATE TRIGGER issue_paid_invoice AFTER INSERT OR UPDATE OF status ON charges
    FOR EACH ROW EXECUTE FUNCTION issue_paid_invoice();
  ` },
  { version: 1004, sql: `
  CREATE TABLE merchant_branding (
    merchant_id uuid PRIMARY KEY REFERENCES merchants,
    display_name text NOT NULL, logo_url text, color text NOT NULL CHECK (color ~ '^#[0-9a-f]{6}$')
  );
  ` },
  { version: 1005, sql: `
  ALTER TABLE audit_log DROP CONSTRAINT audit_log_actor_kind_check,
    ADD CONSTRAINT audit_log_actor_kind_check CHECK (actor_kind IN ('user','api_key','system'));
  ` },
  { version: 1006, sql: `
  ALTER TABLE charges DROP CONSTRAINT charges_status_check,
    ADD CONSTRAINT charges_status_check CHECK (status IN ('processing','pending','approved','declined','unknown','partially_refunded','refunded','requires_review'));
  CREATE TABLE merchant_risk_rules (
    merchant_id uuid PRIMARY KEY REFERENCES merchants,
    rules jsonb NOT NULL
  );
  CREATE TABLE charge_risk_signals (
    merchant_id uuid NOT NULL REFERENCES merchants,
    charge_id uuid NOT NULL,
    dimension text NOT NULL CHECK (dimension IN ('email','ip','customer')),
    signal_hash text NOT NULL,
    created_at timestamptz NOT NULL,
    PRIMARY KEY (merchant_id, charge_id, dimension),
    FOREIGN KEY (merchant_id, charge_id) REFERENCES charges (merchant_id, id) ON DELETE CASCADE
  );
  CREATE INDEX charge_risk_velocity ON charge_risk_signals (merchant_id, dimension, signal_hash, created_at);
  ` },
  { version: 1007, sql: `
  ALTER TABLE api_keys DROP CONSTRAINT api_keys_scopes,
    ADD CONSTRAINT api_keys_scopes CHECK (scopes IS NULL OR (cardinality(scopes) > 0
      AND scopes <@ ARRAY['read','charges:write','refunds:write','customers:write','billing:write','webhooks:read','payouts:write','disputes:write','recipients:write']::text[]));
  ALTER TABLE charges ADD COLUMN split_fee_bps integer CHECK (split_fee_bps BETWEEN 0 AND 10000);
  CREATE TABLE recipients (
    merchant_id uuid NOT NULL REFERENCES merchants, id uuid NOT NULL, name text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (merchant_id, id)
  );
  CREATE TABLE charge_splits (
    merchant_id uuid NOT NULL, charge_id uuid NOT NULL, recipient_id uuid NOT NULL,
    amount_cents integer NOT NULL CHECK (amount_cents >= 0),
    PRIMARY KEY (merchant_id, charge_id, recipient_id),
    FOREIGN KEY (merchant_id, charge_id) REFERENCES charges (merchant_id, id),
    FOREIGN KEY (merchant_id, recipient_id) REFERENCES recipients (merchant_id, id)
  );
  CREATE TABLE recipient_entries (
    merchant_id uuid NOT NULL, charge_id uuid NOT NULL, recipient_id uuid NOT NULL,
    balance_entry_id bigint NOT NULL REFERENCES balance_entries,
    amount_cents integer NOT NULL CHECK (amount_cents <> 0), available_at timestamptz NOT NULL,
    PRIMARY KEY (merchant_id, recipient_id, balance_entry_id),
    FOREIGN KEY (merchant_id, charge_id, recipient_id) REFERENCES charge_splits (merchant_id, charge_id, recipient_id)
  );
  CREATE INDEX recipient_entries_charge ON recipient_entries (merchant_id, charge_id);
  CREATE TRIGGER recipient_entries_append_only BEFORE UPDATE OR DELETE OR TRUNCATE ON recipient_entries
    FOR EACH STATEMENT EXECUTE FUNCTION audit_log_append_only();
  ALTER TABLE balance_entries DROP CONSTRAINT balance_entries_kind_check,
    ADD CONSTRAINT balance_entries_kind_check CHECK (kind IN ('capture','fee','refund','dispute','dispute_reversal','payout','split','split_refund','split_dispute','split_dispute_reversal')),
    DROP CONSTRAINT balance_entries_check,
    ADD CONSTRAINT balance_entries_amount_cents_check CHECK (
      (kind IN ('capture','dispute_reversal') AND amount_cents >= 0)
      OR (kind IN ('split_refund','split_dispute') AND amount_cents > 0)
      OR (kind IN ('fee','refund','dispute','payout','split','split_dispute_reversal') AND amount_cents < 0));
  CREATE OR REPLACE FUNCTION post_sandbox_capture() RETURNS trigger LANGUAGE plpgsql AS $capture$
  DECLARE settled timestamptz; fee integer;
  BEGIN
    IF NEW.provider <> 'sandbox' OR NEW.status <> 'approved' THEN RETURN NEW; END IF;
    IF TG_OP = 'UPDATE' AND OLD.status = 'approved' THEN RETURN NEW; END IF;
    PERFORM lock_sandbox_balance(NEW.merchant_id);
    SELECT clock_timestamp() + make_interval(secs => settle_seconds),
      (NEW.amount_cents::bigint * COALESCE(NEW.split_fee_bps, fee_bps) / 10000)::integer INTO settled, fee FROM sandbox_ledger_settings;
    INSERT INTO balance_entries (merchant_id, kind, source_id, charge_id, amount_cents, counter_account, available_at)
      VALUES (NEW.merchant_id, 'capture', NEW.id, NEW.id, NEW.amount_cents, 'sandbox_clearing', settled);
    IF fee > 0 THEN
      INSERT INTO balance_entries (merchant_id, kind, source_id, charge_id, amount_cents, counter_account, available_at)
        VALUES (NEW.merchant_id, 'fee', NEW.id, NEW.id, -fee, 'sandbox_revenue', settled);
    END IF;
    RETURN NEW;
  END;
  $capture$;
  CREATE FUNCTION post_recipient_split() RETURNS trigger LANGUAGE plpgsql AS $split$
  DECLARE gross bigint; refunded bigint; moved integer; transfer_kind text;
  BEGIN
    IF NEW.kind NOT IN ('capture','refund','dispute','dispute_reversal') THEN RETURN NEW; END IF;
    IF NOT EXISTS (SELECT 1 FROM charge_splits WHERE merchant_id = NEW.merchant_id AND charge_id = NEW.charge_id) THEN RETURN NEW; END IF;
    SELECT amount_cents INTO gross FROM charges WHERE merchant_id = NEW.merchant_id AND id = NEW.charge_id;
    SELECT COALESCE(-sum(amount_cents), 0) INTO refunded FROM balance_entries
      WHERE merchant_id = NEW.merchant_id AND charge_id = NEW.charge_id AND kind = 'refund';
    transfer_kind := CASE NEW.kind WHEN 'capture' THEN 'split' ELSE 'split_' || NEW.kind END;
    WITH changes AS (
      SELECT s.recipient_id, CASE NEW.kind
        WHEN 'capture' THEN s.amount_cents
        WHEN 'refund' THEN (s.amount_cents * (refunded + NEW.amount_cents) / gross) - (s.amount_cents * refunded / gross)
        WHEN 'dispute' THEN (s.amount_cents * refunded / gross) - s.amount_cents
        WHEN 'dispute_reversal' THEN -prior.amount_cents END AS cents
      FROM charge_splits s
      LEFT JOIN balance_entries debit ON NEW.kind = 'dispute_reversal' AND debit.merchant_id = NEW.merchant_id
        AND debit.kind = 'dispute' AND debit.source_id = NEW.source_id
      LEFT JOIN recipient_entries prior ON prior.balance_entry_id = debit.id AND prior.merchant_id = s.merchant_id
        AND prior.recipient_id = s.recipient_id
      WHERE s.merchant_id = NEW.merchant_id AND s.charge_id = NEW.charge_id
    ), inserted AS (
      INSERT INTO recipient_entries SELECT NEW.merchant_id, NEW.charge_id, recipient_id, NEW.id, cents, NEW.available_at
      FROM changes WHERE cents <> 0 RETURNING amount_cents
    ) SELECT -sum(amount_cents) INTO moved FROM inserted;
    IF moved <> 0 THEN
      INSERT INTO balance_entries (merchant_id, kind, source_id, charge_id, amount_cents, counter_account, available_at)
        VALUES (NEW.merchant_id, transfer_kind, NEW.source_id, NEW.charge_id, moved, 'sandbox_recipients', NEW.available_at);
    END IF;
    RETURN NEW;
  END;
  $split$;
  CREATE INDEX balance_entries_charge_refunds ON balance_entries (merchant_id, charge_id) WHERE kind = 'refund';
  CREATE TRIGGER recipient_split AFTER INSERT ON balance_entries FOR EACH ROW EXECUTE FUNCTION post_recipient_split();
  ` },
  { version: 1008, sql: `
  ALTER TABLE charges DROP CONSTRAINT charges_method_check,
    DROP CONSTRAINT charges_status_check,
    ADD COLUMN boleto_expires_at timestamptz,
    ADD CONSTRAINT charges_method_check CHECK (method IN ('PIX','CARD','BOLETO')),
    ADD CONSTRAINT charges_status_check CHECK (status IN ('processing','pending','approved','declined','unknown','partially_refunded','refunded','requires_review','expired')),
    ADD CONSTRAINT charges_boleto_check CHECK ((method = 'BOLETO') = (boleto_expires_at IS NOT NULL) AND (method <> 'BOLETO' OR provider = 'sandbox'));
  CREATE INDEX charges_boleto_expiry ON charges (boleto_expires_at, id)
    WHERE boleto_expires_at IS NOT NULL AND status IN ('processing','pending','unknown','requires_review');
  ` },
  { version: 1009, sql: `
  ALTER TABLE subscriptions ADD COLUMN canceled_at timestamptz;
  UPDATE subscriptions SET canceled_at = '-infinity' WHERE status = 'canceled';
  CREATE INDEX balance_entries_revenue ON balance_entries (merchant_id, created_at) WHERE kind IN ('capture','refund');
  ` },
  { version: 1010, sql: `
  DROP INDEX balance_entries_merchant;
  CREATE INDEX balance_entries_merchant ON balance_entries (merchant_id, created_at DESC, id DESC);
  ` },
  { version: 1011, sql: `
  CREATE TABLE rate_limit_windows (
    scope text NOT NULL, subject text NOT NULL, expires_at timestamptz NOT NULL,
    hits integer NOT NULL CHECK (hits > 0),
    PRIMARY KEY (scope, subject, expires_at)
  );
  CREATE INDEX rate_limit_windows_expiry ON rate_limit_windows (expires_at);
  ` },
  { version: 1012, sql: `
  CREATE TABLE portal_links (
    id uuid PRIMARY KEY, merchant_id uuid NOT NULL, customer_id uuid NOT NULL,
    expires_at timestamptz NOT NULL, revoked_at timestamptz,
    FOREIGN KEY (merchant_id, customer_id) REFERENCES customers (merchant_id, id) ON DELETE CASCADE
  );
  CREATE INDEX portal_links_customer ON portal_links (merchant_id, customer_id, expires_at DESC, id DESC)
    WHERE revoked_at IS NULL;
  CREATE INDEX subscriptions_customer_created ON subscriptions (merchant_id, customer_id, created_at DESC, id DESC);
  ` },
  { version: 1013, sql: `
  CREATE TABLE merchant_reports (
    merchant_id uuid PRIMARY KEY REFERENCES merchants ON DELETE CASCADE,
    cadence text NOT NULL CHECK (cadence IN ('weekly','monthly')), next_at timestamptz NOT NULL
  );
  CREATE INDEX merchant_reports_due ON merchant_reports (next_at, merchant_id);
  ` },
  { version: 1014, sql: `
  ALTER TABLE subscriptions ADD COLUMN cancel_requested_at timestamptz;
  ` },
  { version: 1015, sql: `
  ALTER TABLE invite_mail_quota ADD COLUMN emailed boolean NOT NULL DEFAULT true;
  ` },
  { version: 1016, sql: `
  ALTER TABLE api_keys DROP CONSTRAINT api_keys_scopes,
    ADD CONSTRAINT api_keys_scopes CHECK (scopes IS NULL OR (cardinality(scopes) > 0
      AND scopes <@ ARRAY['read','charges:write','refunds:write','customers:write','billing:write','webhooks:read',
        'payouts:write','disputes:write','recipients:write','catalog:write']::text[]));
  CREATE TABLE catalog_products (
    id uuid PRIMARY KEY, merchant_id uuid NOT NULL REFERENCES merchants ON DELETE CASCADE,
    name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 120),
    description text NOT NULL CHECK (char_length(description) <= 1000),
    created_at timestamptz NOT NULL DEFAULT now(), archived_at timestamptz,
    UNIQUE (merchant_id, id)
  );
  CREATE INDEX catalog_products_merchant_created ON catalog_products (merchant_id, created_at DESC, id DESC);
  CREATE TABLE catalog_prices (
    id uuid PRIMARY KEY, merchant_id uuid NOT NULL, product_id uuid NOT NULL,
    amount_cents integer NOT NULL CHECK (amount_cents BETWEEN 1 AND 100000000),
    currency text NOT NULL CHECK (currency IN ('BRL', 'USD', 'EUR')),
    created_at timestamptz NOT NULL DEFAULT now(), archived_at timestamptz,
    FOREIGN KEY (merchant_id, product_id) REFERENCES catalog_products (merchant_id, id) ON DELETE CASCADE,
    UNIQUE (merchant_id, id)
  );
  CREATE INDEX catalog_prices_product_created ON catalog_prices (merchant_id, product_id, created_at DESC, id DESC);
  CREATE INDEX catalog_prices_merchant_created ON catalog_prices (merchant_id, created_at DESC, id DESC);
  CREATE TABLE catalog_requests (
    merchant_id uuid NOT NULL REFERENCES merchants ON DELETE CASCADE,
    resource text NOT NULL CHECK (resource IN ('catalog-products', 'catalog-prices')),
    request_key text NOT NULL, request_hash text NOT NULL,
    response jsonb NOT NULL,
    PRIMARY KEY (merchant_id, resource, request_key)
  );
  ` },
  { version: 1017, sql: `
  CREATE TABLE checkout_sessions (
    id uuid PRIMARY KEY, merchant_id uuid NOT NULL REFERENCES merchants ON DELETE CASCADE,
    charge_id uuid NOT NULL UNIQUE,
    request_key text NOT NULL, request_hash text NOT NULL,
    line_items jsonb NOT NULL, created_at timestamptz NOT NULL DEFAULT now(),
    FOREIGN KEY (merchant_id, charge_id) REFERENCES charges (merchant_id, id) ON DELETE CASCADE,
    UNIQUE (merchant_id, request_key)
  );
  CREATE INDEX checkout_sessions_merchant_created ON checkout_sessions (merchant_id, created_at DESC, id DESC);
  ` },
  { version: 1018, sql: `
  CREATE TABLE api_request_logs (
    id uuid PRIMARY KEY, merchant_id uuid NOT NULL REFERENCES merchants ON DELETE CASCADE,
    method text NOT NULL, route text NOT NULL, status integer NOT NULL,
    duration_ms integer NOT NULL CHECK (duration_ms >= 0),
    created_at timestamptz NOT NULL DEFAULT clock_timestamp()
  );
  CREATE INDEX api_request_logs_recent ON api_request_logs (merchant_id, created_at DESC, id DESC);
  CREATE INDEX api_request_logs_expiry ON api_request_logs (created_at);
  ` },
  { version: 1019, sql: `
  CREATE TABLE notification_preferences (
    merchant_id uuid NOT NULL, user_id uuid NOT NULL,
    payments boolean NOT NULL, billing boolean NOT NULL, catalog boolean NOT NULL,
    PRIMARY KEY (merchant_id, user_id),
    FOREIGN KEY (merchant_id, user_id) REFERENCES merchant_members ON DELETE CASCADE
  );
  CREATE TABLE notifications (
    merchant_id uuid NOT NULL, user_id uuid NOT NULL, id uuid NOT NULL,
    event_type text NOT NULL, target_id uuid NOT NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(), read_at timestamptz,
    PRIMARY KEY (merchant_id, user_id, id),
    FOREIGN KEY (merchant_id, user_id) REFERENCES merchant_members ON DELETE CASCADE
  );
  CREATE INDEX notifications_recent ON notifications (merchant_id, user_id, created_at DESC, id DESC);
  ` },
  { version: 1020, sql: `
  CREATE TABLE csv_schedules (
    merchant_id uuid NOT NULL REFERENCES merchants ON DELETE CASCADE, id uuid NOT NULL,
    request_key text NOT NULL, name text NOT NULL, method text CHECK (method IN ('PIX','CARD','BOLETO')),
    cadence text NOT NULL CHECK (cadence IN ('daily','weekly')),
    next_at timestamptz NOT NULL, disabled_at timestamptz,
    PRIMARY KEY (merchant_id, id), UNIQUE (merchant_id, request_key)
  );
  CREATE INDEX csv_schedules_due ON csv_schedules (next_at) WHERE disabled_at IS NULL;
  CREATE TABLE csv_exports (
    merchant_id uuid NOT NULL, schedule_id uuid NOT NULL, id uuid NOT NULL, scheduled_at timestamptz NOT NULL,
    row_count integer NOT NULL CHECK (row_count BETWEEN 0 AND 10000), truncated boolean NOT NULL, content text NOT NULL,
    PRIMARY KEY (merchant_id, id), UNIQUE (merchant_id, schedule_id, scheduled_at),
    FOREIGN KEY (merchant_id, schedule_id) REFERENCES csv_schedules ON DELETE CASCADE
  );
  CREATE INDEX csv_exports_recent ON csv_exports (merchant_id, scheduled_at DESC, id DESC);
  ` },
  { version: 1021, sql: `
  ALTER TABLE checkout_sessions
    ADD COLUMN currency text NOT NULL DEFAULT 'BRL' CHECK (currency IN ('BRL', 'USD', 'EUR')),
    ADD COLUMN brl_cents_per_unit integer NOT NULL DEFAULT 100 CHECK (brl_cents_per_unit > 0);
  ` },
  { version: 1022, sql: `
  CREATE TABLE saved_cards (
    merchant_id uuid NOT NULL, customer_id uuid NOT NULL, id uuid NOT NULL,
    fixture text NOT NULL CHECK (fixture IN ('visa', 'mastercard')),
    request_key text NOT NULL, created_at timestamptz NOT NULL DEFAULT now(), revoked_at timestamptz,
    PRIMARY KEY (merchant_id, id), UNIQUE (merchant_id, request_key),
    FOREIGN KEY (merchant_id, customer_id) REFERENCES customers (merchant_id, id)
  );
  CREATE INDEX saved_cards_customer ON saved_cards (merchant_id, customer_id, created_at DESC, id DESC);
  CREATE TABLE saved_card_charges (
    merchant_id uuid NOT NULL, card_id uuid NOT NULL, charge_id uuid NOT NULL,
    request_key text NOT NULL, PRIMARY KEY (merchant_id, request_key),
    FOREIGN KEY (merchant_id, card_id) REFERENCES saved_cards (merchant_id, id),
    FOREIGN KEY (merchant_id, charge_id) REFERENCES charges (merchant_id, id)
  );
  ` },
  { version: 1023, sql: `
  CREATE TABLE billing_quotes (
    merchant_id uuid NOT NULL, id uuid NOT NULL, customer_id uuid NOT NULL, request_key text NOT NULL,
    description text NOT NULL, amount_cents integer NOT NULL CHECK (amount_cents BETWEEN 1 AND 100000000),
    created_at timestamptz NOT NULL DEFAULT now(), charge_id uuid, credit_cents integer NOT NULL DEFAULT 0,
    PRIMARY KEY (merchant_id, id), UNIQUE (merchant_id, request_key), UNIQUE (merchant_id, charge_id),
    CHECK (credit_cents BETWEEN 0 AND amount_cents),
    FOREIGN KEY (merchant_id, customer_id) REFERENCES customers (merchant_id, id),
    FOREIGN KEY (merchant_id, charge_id) REFERENCES charges (merchant_id, id)
  );
  CREATE INDEX billing_quotes_recent ON billing_quotes (merchant_id, created_at DESC, id DESC);
  CREATE TABLE credit_notes (
    merchant_id uuid NOT NULL, id uuid NOT NULL, customer_id uuid NOT NULL, request_key text NOT NULL,
    description text NOT NULL, amount_cents integer NOT NULL CHECK (amount_cents BETWEEN 1 AND 100000000),
    remaining_cents integer NOT NULL CHECK (remaining_cents BETWEEN 0 AND amount_cents),
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (merchant_id, id), UNIQUE (merchant_id, request_key),
    FOREIGN KEY (merchant_id, customer_id) REFERENCES customers (merchant_id, id)
  );
  CREATE INDEX credit_notes_recent ON credit_notes (merchant_id, created_at DESC, id DESC);
  CREATE INDEX credit_notes_available ON credit_notes (merchant_id, customer_id, created_at, id) WHERE remaining_cents > 0;
  CREATE TABLE quote_credit_applications (
    merchant_id uuid NOT NULL, quote_id uuid NOT NULL, credit_note_id uuid NOT NULL,
    amount_cents integer NOT NULL CHECK (amount_cents > 0),
    PRIMARY KEY (merchant_id, quote_id, credit_note_id),
    FOREIGN KEY (merchant_id, quote_id) REFERENCES billing_quotes (merchant_id, id),
    FOREIGN KEY (merchant_id, credit_note_id) REFERENCES credit_notes (merchant_id, id)
  );
  ` },
  { version: 1024, sql: `
  CREATE FUNCTION restore_quote_credit(target_merchant uuid, target_charge uuid) RETURNS void
  LANGUAGE plpgsql AS $restore$
  DECLARE target_quote uuid; application record;
  BEGIN
    UPDATE billing_quotes SET credit_cents = 0
      WHERE merchant_id = target_merchant AND charge_id = target_charge AND credit_cents > 0
      RETURNING id INTO target_quote;
    IF NOT FOUND THEN RETURN; END IF;
    FOR application IN
      SELECT n.id, a.amount_cents FROM quote_credit_applications a
      JOIN credit_notes n ON n.merchant_id = a.merchant_id AND n.id = a.credit_note_id
      WHERE a.merchant_id = target_merchant AND a.quote_id = target_quote
      ORDER BY n.created_at, n.id FOR UPDATE OF n
    LOOP
      UPDATE credit_notes SET remaining_cents = remaining_cents + application.amount_cents
        WHERE merchant_id = target_merchant AND id = application.id;
    END LOOP;
  END
  $restore$;

  CREATE FUNCTION restore_declined_quote_credit() RETURNS trigger LANGUAGE plpgsql AS $decline$
  BEGIN
    PERFORM restore_quote_credit(NEW.merchant_id, NEW.id);
    RETURN NEW;
  END
  $decline$;
  CREATE TRIGGER restore_declined_quote_credit AFTER UPDATE OF status ON charges FOR EACH ROW
    WHEN (OLD.status IS DISTINCT FROM NEW.status AND NEW.status = 'declined')
    EXECUTE FUNCTION restore_declined_quote_credit();

  SELECT restore_quote_credit(q.merchant_id, q.charge_id) FROM billing_quotes q
    JOIN charges c ON c.merchant_id = q.merchant_id AND c.id = q.charge_id
    WHERE c.status = 'declined' AND q.credit_cents > 0;
  ` },
  { version: 1025, sql: `
  CREATE TABLE hosted_invoices (
    merchant_id uuid NOT NULL, charge_id uuid NOT NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(), due_at timestamptz NOT NULL,
    reminder_queued_at timestamptz,
    PRIMARY KEY (merchant_id, charge_id),
    FOREIGN KEY (merchant_id, charge_id) REFERENCES charges (merchant_id, id)
  );
  CREATE INDEX hosted_invoices_overdue ON hosted_invoices (due_at, merchant_id, charge_id) WHERE reminder_queued_at IS NULL;
  ` },
  { version: 1026, sql: `
  ALTER TABLE api_request_logs ADD COLUMN api_key_id uuid;
  CREATE INDEX api_request_logs_key_usage ON api_request_logs (merchant_id, api_key_id, created_at)
    WHERE api_key_id IS NOT NULL;
  ` },
  { version: 1027, sql: `
  ALTER TABLE webhook_endpoints ADD COLUMN event_types text[] NOT NULL DEFAULT '{}',
    ADD COLUMN previous_secret_ciphertext text, ADD COLUMN previous_secret_until timestamptz,
    ADD CHECK ((previous_secret_ciphertext IS NULL) = (previous_secret_until IS NULL));
  ` },
  { version: 1028, sql: `
  ALTER TABLE catalog_prices ADD COLUMN tax_rate jsonb;
  ALTER TABLE billing_quotes ADD COLUMN tax_rate jsonb;
  ALTER TABLE billing_quotes DROP CONSTRAINT billing_quotes_check,
    ADD CHECK (credit_cents BETWEEN 0 AND CASE WHEN tax_rate->>'mode' = 'exclusive'
      THEN round(amount_cents::numeric * (10000 + (tax_rate->>'basis_points')::int) / 10000)
      ELSE amount_cents END);
  CREATE TABLE charge_tax (
    merchant_id uuid NOT NULL, charge_id uuid NOT NULL,
    currency text NOT NULL CHECK (currency IN ('BRL', 'USD', 'EUR')),
    net_cents integer NOT NULL CHECK (net_cents >= 0),
    tax_cents integer NOT NULL CHECK (tax_cents >= 0),
    PRIMARY KEY (merchant_id, charge_id),
    FOREIGN KEY (merchant_id, charge_id) REFERENCES charges (merchant_id, id)
  );
  ` },
  { version: 1029, sql: `
  ALTER TABLE merchants ADD COLUMN settlement_currency text NOT NULL DEFAULT 'BRL'
    CHECK (settlement_currency IN ('BRL', 'USD', 'EUR'));
  ALTER TABLE balance_entries ADD COLUMN currency text NOT NULL DEFAULT 'BRL',
    ADD COLUMN settlement_cents integer;
  ALTER TABLE payouts ADD COLUMN currency text NOT NULL DEFAULT 'BRL';
  CREATE INDEX balance_entries_settlement_charge ON balance_entries (merchant_id, charge_id);

  CREATE FUNCTION sandbox_settlement_amount(brl bigint, currency text) RETURNS bigint
  LANGUAGE sql IMMUTABLE STRICT AS $fx$
    SELECT round(brl::numeric * 100 / CASE currency WHEN 'USD' THEN 500 WHEN 'EUR' THEN 550 ELSE 100 END)::bigint;
  $fx$;
  CREATE FUNCTION set_balance_entry_settlement() RETURNS trigger LANGUAGE plpgsql AS $settlement$
  DECLARE prior bigint;
  BEGIN
    PERFORM lock_sandbox_balance(NEW.merchant_id);
    SELECT settlement_currency INTO NEW.currency FROM merchants WHERE id = NEW.merchant_id;
    IF NEW.currency = 'BRL' OR NEW.charge_id IS NULL THEN
      NEW.settlement_cents := sandbox_settlement_amount(NEW.amount_cents, NEW.currency);
    ELSE
      SELECT COALESCE(sum(amount_cents), 0) INTO prior FROM balance_entries
        WHERE merchant_id = NEW.merchant_id AND charge_id = NEW.charge_id;
      NEW.settlement_cents := sandbox_settlement_amount(prior + NEW.amount_cents, NEW.currency)
        - sandbox_settlement_amount(prior, NEW.currency);
    END IF;
    RETURN NEW;
  END;
  $settlement$;
  CREATE TRIGGER balance_entry_settlement BEFORE INSERT ON balance_entries
    FOR EACH ROW EXECUTE FUNCTION set_balance_entry_settlement();
  ` },
  { version: 1030, sql: `
  ALTER TABLE charges ADD COLUMN credit_cents integer NOT NULL DEFAULT 0 CHECK (credit_cents >= 0);
  ALTER TABLE subscriptions ADD COLUMN apply_credit boolean NOT NULL DEFAULT false;
  CREATE TABLE charge_credit_applications (
    merchant_id uuid NOT NULL, charge_id uuid NOT NULL, credit_note_id uuid NOT NULL,
    amount_cents integer NOT NULL CHECK (amount_cents > 0), released_at timestamptz,
    PRIMARY KEY (merchant_id, charge_id, credit_note_id),
    FOREIGN KEY (merchant_id, charge_id) REFERENCES charges (merchant_id, id),
    FOREIGN KEY (merchant_id, credit_note_id) REFERENCES credit_notes (merchant_id, id)
  );
  CREATE FUNCTION restore_charge_credits() RETURNS trigger LANGUAGE plpgsql AS $credits$
  DECLARE note record;
  BEGIN
    FOR note IN
      SELECT a.credit_note_id, a.amount_cents
      FROM charge_credit_applications a JOIN credit_notes n
        ON n.merchant_id = a.merchant_id AND n.id = a.credit_note_id
      WHERE a.merchant_id = NEW.merchant_id AND a.charge_id = NEW.id AND a.released_at IS NULL
      ORDER BY n.created_at, n.id FOR UPDATE OF n
    LOOP
      UPDATE credit_notes SET remaining_cents = remaining_cents + note.amount_cents
        WHERE merchant_id = NEW.merchant_id AND id = note.credit_note_id;
      UPDATE charge_credit_applications SET released_at = clock_timestamp()
        WHERE merchant_id = NEW.merchant_id AND charge_id = NEW.id AND credit_note_id = note.credit_note_id;
    END LOOP;
    RETURN NEW;
  END;
  $credits$;
  CREATE TRIGGER restore_charge_credits AFTER UPDATE OF status ON charges FOR EACH ROW
    WHEN (NEW.status IN ('declined', 'expired') AND OLD.status IS DISTINCT FROM NEW.status AND NEW.credit_cents > 0)
    EXECUTE FUNCTION restore_charge_credits();
  ` },
  { version: 1031, sql: `
  ALTER TABLE coupons ADD UNIQUE (merchant_id, id);
  CREATE TABLE promotion_codes (
    id uuid PRIMARY KEY, merchant_id uuid NOT NULL, coupon_id uuid NOT NULL, code text NOT NULL,
    per_customer_limit integer NOT NULL CHECK (per_customer_limit > 0), request_key text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(), archived_at timestamptz,
    FOREIGN KEY (merchant_id, coupon_id) REFERENCES coupons (merchant_id, id),
    UNIQUE (merchant_id, id), UNIQUE (merchant_id, code), UNIQUE (merchant_id, request_key)
  );
  CREATE TABLE promotion_redemptions (
    merchant_id uuid NOT NULL, promotion_id uuid NOT NULL, customer_id uuid NOT NULL, charge_id uuid NOT NULL,
    released_at timestamptz, PRIMARY KEY (merchant_id, charge_id),
    FOREIGN KEY (merchant_id, promotion_id) REFERENCES promotion_codes (merchant_id, id),
    FOREIGN KEY (merchant_id, charge_id) REFERENCES charges (merchant_id, id),
    FOREIGN KEY (merchant_id, customer_id) REFERENCES customers (merchant_id, id)
  );
  CREATE INDEX promotion_redemptions_by_customer ON promotion_redemptions (merchant_id, promotion_id, customer_id)
    WHERE released_at IS NULL;
  ALTER TABLE checkout_sessions ADD COLUMN promotion_code text, ADD COLUMN discount_cents integer NOT NULL DEFAULT 0;
  CREATE FUNCTION release_promotion_redemption() RETURNS trigger LANGUAGE plpgsql AS $promotion$
  BEGIN
    WITH released AS (
      UPDATE promotion_redemptions SET released_at = now()
      WHERE merchant_id = NEW.merchant_id AND charge_id = NEW.id AND released_at IS NULL RETURNING merchant_id, promotion_id
    )
    UPDATE coupons c SET redeemed = redeemed - 1 FROM released r JOIN promotion_codes p
      ON p.merchant_id = r.merchant_id AND p.id = r.promotion_id WHERE c.merchant_id = p.merchant_id AND c.id = p.coupon_id;
    RETURN NEW;
  END;
  $promotion$;
  CREATE TRIGGER release_promotion_redemption AFTER UPDATE OF status ON charges FOR EACH ROW
    WHEN (NEW.status IN ('declined', 'expired') AND OLD.status IS DISTINCT FROM NEW.status)
    EXECUTE FUNCTION release_promotion_redemption();
  ` },
  { version: 1032, sql: `
  ALTER TABLE plans ADD COLUMN billing_mode text NOT NULL DEFAULT 'fixed' CHECK (billing_mode IN ('fixed','metered'));
  ALTER TABLE subscription_periods ADD COLUMN period_end timestamptz, ADD COLUMN usage_quantity integer;
  CREATE TABLE subscription_usage (
    id uuid PRIMARY KEY, merchant_id uuid NOT NULL, subscription_id uuid NOT NULL,
    period_number integer NOT NULL CHECK (period_number >= 0), quantity integer NOT NULL CHECK (quantity > 0),
    request_key text NOT NULL, recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    FOREIGN KEY (merchant_id, subscription_id) REFERENCES subscriptions (merchant_id, id) ON DELETE CASCADE,
    UNIQUE (merchant_id, subscription_id, request_key)
  );
  CREATE INDEX subscription_usage_period ON subscription_usage (merchant_id, subscription_id, period_number, recorded_at DESC, id DESC);
  CREATE TABLE metered_invoice_details (
    merchant_id uuid NOT NULL, charge_id uuid NOT NULL, quantity integer NOT NULL CHECK (quantity >= 0),
    unit_amount_cents integer NOT NULL CHECK (unit_amount_cents > 0),
    period_start timestamptz NOT NULL, period_end timestamptz NOT NULL CHECK (period_end > period_start),
    PRIMARY KEY (merchant_id, charge_id),
    FOREIGN KEY (merchant_id, charge_id) REFERENCES charges (merchant_id, id)
  );
  ` },
  { version: 1033, sql: `
  CREATE TABLE catalog_payment_links (
    id uuid PRIMARY KEY, merchant_id uuid NOT NULL REFERENCES merchants,
    name text NOT NULL, method text NOT NULL CHECK (method IN ('CARD','PIX')),
    line_items jsonb NOT NULL, inventory_limit integer NOT NULL CHECK (inventory_limit > 0),
    remaining integer NOT NULL CHECK (remaining >= 0 AND remaining <= inventory_limit),
    request_key text NOT NULL, request_hash text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(), archived_at timestamptz,
    UNIQUE (merchant_id, id), UNIQUE (merchant_id, request_key)
  );
  CREATE INDEX catalog_payment_links_merchant_created ON catalog_payment_links (merchant_id, created_at DESC, id DESC);
  CREATE TABLE catalog_link_reservations (
    merchant_id uuid NOT NULL, link_id uuid NOT NULL, charge_id uuid NOT NULL,
    request_key uuid NOT NULL, expires_at timestamptz NOT NULL DEFAULT clock_timestamp() + interval '30 minutes', released_at timestamptz,
    PRIMARY KEY (merchant_id, charge_id), UNIQUE (merchant_id, link_id, request_key),
    FOREIGN KEY (merchant_id, link_id) REFERENCES catalog_payment_links (merchant_id, id),
    FOREIGN KEY (merchant_id, charge_id) REFERENCES charges (merchant_id, id)
  );
  CREATE INDEX catalog_link_reservations_expiry ON catalog_link_reservations (expires_at, charge_id) WHERE released_at IS NULL;
  CREATE FUNCTION restore_catalog_link_inventory() RETURNS trigger LANGUAGE plpgsql AS $inventory$
  BEGIN
    WITH released AS (
      UPDATE catalog_link_reservations SET released_at = clock_timestamp()
      WHERE merchant_id = NEW.merchant_id AND charge_id = NEW.id AND released_at IS NULL RETURNING merchant_id, link_id
    )
    UPDATE catalog_payment_links l SET remaining = remaining + 1 FROM released r
    WHERE l.merchant_id = r.merchant_id AND l.id = r.link_id;
    RETURN NEW;
  END;
  $inventory$;
  CREATE TRIGGER restore_catalog_link_inventory AFTER UPDATE OF status ON charges FOR EACH ROW
    WHEN (NEW.status IN ('declined', 'expired') AND OLD.status IS DISTINCT FROM NEW.status)
    EXECUTE FUNCTION restore_catalog_link_inventory();
  ` },
  { version: 1034, sql: `
  CREATE TABLE subscription_plan_changes (
    merchant_id uuid NOT NULL, id uuid NOT NULL, subscription_id uuid NOT NULL,
    period_number integer NOT NULL CHECK (period_number > 0),
    source_plan_id uuid NOT NULL, target_plan_id uuid NOT NULL CHECK (source_plan_id <> target_plan_id),
    request_key text NOT NULL, preview_token text NOT NULL,
    period_start timestamptz NOT NULL, period_end timestamptz NOT NULL,
    effective_at timestamptz NOT NULL CHECK (effective_at >= period_start AND effective_at < period_end),
    adjustment_cents integer NOT NULL, charge_id uuid, credit_note_id uuid,
    CHECK ((adjustment_cents > 0) = (charge_id IS NOT NULL)),
    CHECK ((adjustment_cents < 0) = (credit_note_id IS NOT NULL)),
    PRIMARY KEY (merchant_id, id),
    UNIQUE (merchant_id, subscription_id, request_key),
    UNIQUE (merchant_id, subscription_id, period_number),
    FOREIGN KEY (merchant_id, subscription_id) REFERENCES subscriptions (merchant_id, id),
    FOREIGN KEY (merchant_id, source_plan_id) REFERENCES plans (merchant_id, id),
    FOREIGN KEY (merchant_id, target_plan_id) REFERENCES plans (merchant_id, id),
    FOREIGN KEY (merchant_id, charge_id) REFERENCES charges (merchant_id, id),
    FOREIGN KEY (merchant_id, credit_note_id) REFERENCES credit_notes (merchant_id, id)
  );
  ` },
  { version: 1035, sql: `
  CREATE TABLE sandbox_test_clocks (
    merchant_id uuid PRIMARY KEY REFERENCES merchants(id),
    frozen_at timestamptz NOT NULL
  );
  CREATE FUNCTION sandbox_billing_now(merchant uuid) RETURNS timestamptz
  LANGUAGE sql STABLE STRICT AS $clock$
    SELECT COALESCE((SELECT frozen_at FROM sandbox_test_clocks WHERE merchant_id = merchant), transaction_timestamp());
  $clock$;
  ` },
  { version: 1036, sql: `
  CREATE TABLE custom_team_roles (
    merchant_id uuid NOT NULL REFERENCES merchants ON DELETE CASCADE,
    id uuid NOT NULL, name text NOT NULL,
    permissions text[] NOT NULL CHECK (cardinality(permissions) > 0
      AND permissions <@ ARRAY['customers:create','catalog:edit','plans:create','subscriptions:manage']::text[]),
    PRIMARY KEY (merchant_id, id)
  );
  CREATE UNIQUE INDEX custom_team_role_name ON custom_team_roles (merchant_id, lower(name));
  ALTER TABLE merchant_members ADD COLUMN custom_role_id uuid,
    ADD CHECK (custom_role_id IS NULL OR role = 'viewer'),
    ADD FOREIGN KEY (merchant_id, custom_role_id) REFERENCES custom_team_roles (merchant_id, id);
  ` },
  { version: 1037, sql: `
  ALTER TABLE customers ADD COLUMN anonymized_at timestamptz;
  ` },
  { version: 1038, sql: `
  CREATE TABLE sandbox_bank_accounts (
    merchant_id uuid NOT NULL REFERENCES merchants,
    id uuid NOT NULL,
    fixture text NOT NULL CHECK (fixture IN ('checking', 'savings')),
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (merchant_id, id), UNIQUE (merchant_id, fixture)
  );
  CREATE TABLE sandbox_payout_schedules (
    merchant_id uuid PRIMARY KEY REFERENCES merchants,
    bank_account_id uuid,
    cadence text NOT NULL CHECK (cadence IN ('manual', 'daily', 'weekly')),
    minimum_balance_cents integer NOT NULL CHECK (minimum_balance_cents BETWEEN 0 AND 100000000),
    next_at timestamptz,
    CHECK ((cadence = 'manual') = (next_at IS NULL)),
    CHECK (cadence = 'manual' OR bank_account_id IS NOT NULL),
    FOREIGN KEY (merchant_id, bank_account_id) REFERENCES sandbox_bank_accounts (merchant_id, id)
  );
  CREATE INDEX sandbox_payout_schedules_due ON sandbox_payout_schedules (next_at, merchant_id) WHERE next_at IS NOT NULL;
  ALTER TABLE payouts ADD COLUMN bank_account_id uuid, ADD FOREIGN KEY (merchant_id, bank_account_id)
    REFERENCES sandbox_bank_accounts (merchant_id, id);
  ` },
  { version: 1039, sql: `
  CREATE TABLE sandbox_onboarding (
    merchant_id uuid PRIMARY KEY REFERENCES merchants ON DELETE CASCADE,
    completed_steps text[] NOT NULL CHECK (completed_steps <@ ARRAY['business_profile', 'test_identity', 'sandbox_terms']::text[]),
    verified_at timestamptz,
    CHECK (verified_at IS NULL OR completed_steps @> ARRAY['business_profile', 'test_identity', 'sandbox_terms']::text[])
  );
  CREATE INDEX payouts_merchant_created ON payouts (merchant_id, created_at);
  ` },
  { version: 1040, sql: `
  UPDATE subscription_periods p SET period_end =
    ((s.billing_anchor AT TIME ZONE 'UTC') + (p.period_number + 1) * ('1 ' || plan.interval)::interval) AT TIME ZONE 'UTC'
  FROM subscriptions s JOIN plans plan ON plan.merchant_id = s.merchant_id AND plan.id = s.plan_id
  WHERE s.merchant_id = p.merchant_id AND s.id = p.subscription_id AND p.period_end IS NULL;
  ` },
  { version: 1041, sql: `
  CREATE TABLE dashboard_saved_views (
    merchant_id uuid NOT NULL, user_id uuid NOT NULL, id uuid NOT NULL,
    screen text NOT NULL CHECK (screen IN ('charges', 'customers')),
    name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 64),
    filters jsonb NOT NULL CHECK (jsonb_typeof(filters) = 'object'),
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (merchant_id, user_id, id),
    UNIQUE (merchant_id, user_id, screen, name),
    FOREIGN KEY (merchant_id, user_id) REFERENCES merchant_members ON DELETE CASCADE
  );
  ` },
  { version: 1042, sql: `
  ALTER TABLE charges ADD COLUMN checkout_challenge text,
    ADD CHECK (checkout_challenge IS NULL OR
      (provider = 'sandbox' AND method = 'CARD' AND checkout_challenge IN ('pending', 'succeeded', 'failed', 'abandoned')));
  ` },
  { version: 1043, sql: `
  CREATE TABLE checkout_recovery (
    charge_id uuid PRIMARY KEY,
    merchant_id uuid NOT NULL, customer_id uuid NOT NULL,
    opted_in_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    FOREIGN KEY (merchant_id, charge_id) REFERENCES charges (merchant_id, id) ON DELETE CASCADE,
    FOREIGN KEY (merchant_id, customer_id) REFERENCES customers (merchant_id, id) ON DELETE CASCADE
  );
  CREATE INDEX checkout_recovery_limit ON checkout_recovery (merchant_id, customer_id, opted_in_at DESC);
  CREATE TABLE checkout_recovery_unsubscribes (
    merchant_id uuid NOT NULL, customer_id uuid NOT NULL,
    PRIMARY KEY (merchant_id, customer_id),
    FOREIGN KEY (merchant_id, customer_id) REFERENCES customers (merchant_id, id) ON DELETE CASCADE
  );
  ALTER TABLE email_outbox ADD COLUMN checkout_recovery_id uuid REFERENCES checkout_recovery ON DELETE CASCADE;
  ` },
  { version: 1044, sql: `
  ALTER TABLE api_keys ADD COLUMN ip_allowlist cidr[] NOT NULL DEFAULT '{}',
    ADD CHECK (cardinality(ip_allowlist) <= 20 AND array_position(ip_allowlist, NULL) IS NULL);
  ` },
  { version: 1045, sql: `
  CREATE TABLE webhook_test_requests (
    merchant_id uuid NOT NULL REFERENCES merchants ON DELETE CASCADE,
    request_key text NOT NULL, endpoint_id uuid NOT NULL REFERENCES webhook_endpoints ON DELETE CASCADE,
    event_type text NOT NULL, result jsonb NOT NULL, created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (merchant_id, request_key)
  );
  CREATE INDEX webhook_test_requests_recent ON webhook_test_requests (merchant_id, created_at DESC);
  ` },
  { version: 1046, sql: `
  ALTER TABLE saved_cards ADD COLUMN replaces_id uuid,
    ADD UNIQUE (merchant_id, replaces_id),
    ADD FOREIGN KEY (merchant_id, replaces_id) REFERENCES saved_cards (merchant_id, id);
  CREATE TABLE customer_billing_details (
    merchant_id uuid NOT NULL, customer_id uuid NOT NULL, billing_name text NOT NULL, billing_address text NOT NULL,
    PRIMARY KEY (merchant_id, customer_id),
    FOREIGN KEY (merchant_id, customer_id) REFERENCES customers (merchant_id, id) ON DELETE CASCADE,
    CHECK (char_length(billing_name) BETWEEN 1 AND 120 AND char_length(billing_address) BETWEEN 1 AND 500)
  );
  ` },
  { version: 1047, sql: `
  ALTER TABLE merchants ADD COLUMN refund_approval_threshold_cents integer
    CHECK (refund_approval_threshold_cents BETWEEN 1 AND 100000000);
  ALTER TABLE refunds DROP CONSTRAINT refunds_status_check,
    ADD CHECK (status IN ('pending','approved','failed','awaiting_approval','rejected')),
    ADD COLUMN reason text CHECK (reason IN ('duplicate','requested_by_customer','service_issue','other')),
    ADD COLUMN requested_by uuid,
    ADD COLUMN decided_by uuid,
    ADD CHECK (status NOT IN ('awaiting_approval','rejected') OR requested_by IS NOT NULL),
    ADD CHECK (decided_by IS NULL OR decided_by <> requested_by);
  ` },
  { version: 1048, sql: `
  ALTER TABLE subscriptions ADD COLUMN paused_at timestamptz, ADD COLUMN resume_at timestamptz,
    ADD CHECK (resume_at IS NULL OR (paused_at IS NOT NULL AND resume_at > paused_at)),
    ADD CHECK (paused_at IS NULL OR (status = 'active' AND next_bill_at IS NOT NULL AND NOT cancel_at_period_end));
  CREATE INDEX subscriptions_resume_due ON subscriptions (resume_at) WHERE resume_at IS NOT NULL;
  CREATE TABLE subscription_pause_requests (
    merchant_id uuid NOT NULL, subscription_id uuid NOT NULL, request_key text NOT NULL,
    fingerprint text NOT NULL, response jsonb NOT NULL,
    PRIMARY KEY (merchant_id, subscription_id, request_key),
    FOREIGN KEY (merchant_id, subscription_id) REFERENCES subscriptions (merchant_id, id) ON DELETE CASCADE
  );
  ` },
  { version: 1049, sql: `
  ALTER TABLE customers ADD COLUMN tax_id text CHECK (tax_id ~ '^([0-9]{11}|[0-9A-Z]{12}[0-9]{2})$'),
    ADD CHECK (anonymized_at IS NULL OR tax_id IS NULL);
  ` },
  { version: 1050, sql: `
  ALTER TABLE charges ADD COLUMN tags text[] NOT NULL DEFAULT '{}',
    ADD CHECK (cardinality(tags) <= 20 AND array_position(tags, NULL) IS NULL);
  CREATE TABLE charge_refund_batches (
    merchant_id uuid NOT NULL REFERENCES merchants ON DELETE CASCADE, id uuid NOT NULL,
    request_key text NOT NULL, fingerprint text NOT NULL, result jsonb,
    PRIMARY KEY (merchant_id, id), UNIQUE (merchant_id, request_key)
  );
  ` },
  { version: 1051, sql: `
  ALTER TABLE charges ADD COLUMN metadata jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(metadata) = 'object');
  ALTER TABLE customers ADD COLUMN tags text[] NOT NULL DEFAULT '{}',
    ADD COLUMN metadata jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(metadata) = 'object'),
    ADD CHECK (cardinality(tags) <= 20 AND array_position(tags, NULL) IS NULL),
    ADD CHECK (anonymized_at IS NULL OR (tags = '{}' AND metadata = '{}'));
  CREATE INDEX charges_tags_gin ON charges USING gin (tags) WHERE kind = 'charge';
  CREATE INDEX customers_tags_gin ON customers USING gin (tags);
  ` },
  { version: 1052, sql: `
  ALTER TABLE plans ADD COLUMN trial_reminder_days integer CHECK (trial_reminder_days BETWEEN 1 AND trial_days);
  UPDATE plans SET trial_reminder_days = LEAST(3, trial_days) WHERE trial_days > 0;
  ALTER TABLE subscriptions ADD COLUMN trial_ends_at timestamptz;
  UPDATE subscriptions s SET trial_ends_at = s.billing_anchor
    FROM plans p WHERE (p.merchant_id, p.id) = (s.merchant_id, s.plan_id)
      AND p.trial_days > 0 AND s.period_number = 0;
  CREATE INDEX subscriptions_trial_end ON subscriptions (trial_ends_at, id)
    WHERE trial_ends_at IS NOT NULL AND period_number = 0 AND NOT cancel_at_period_end;
  ALTER TABLE email_outbox ADD COLUMN trial_subscription_id uuid,
    ADD FOREIGN KEY (merchant_id, trial_subscription_id) REFERENCES subscriptions (merchant_id, id) ON DELETE CASCADE;
  ` },
  { version: 1053, sql: `
  CREATE TABLE merchant_dunning (
    merchant_id uuid PRIMARY KEY REFERENCES merchants ON DELETE CASCADE,
    retry_hours integer[] NOT NULL CHECK (cardinality(retry_hours) <= 10 AND array_position(retry_hours, NULL) IS NULL
      AND 1 <= ALL(retry_hours) AND 720 >= ALL(retry_hours)),
    grace_hours integer NOT NULL CHECK (grace_hours BETWEEN 1 AND 720)
  );
  ALTER TABLE subscriptions ADD COLUMN dunning_intervals integer[];
  UPDATE subscriptions SET dunning_intervals = ARRAY[24, 48, 48, 48] WHERE dunning_at IS NOT NULL;
  ` },
  { version: 1054, sql: `
  CREATE TABLE merchant_billing_emails (
    merchant_id uuid NOT NULL REFERENCES merchants ON DELETE CASCADE,
    kind text NOT NULL CHECK (kind IN ('receipt', 'invoice')),
    subject text NOT NULL CHECK (char_length(subject) BETWEEN 1 AND 160),
    intro text NOT NULL CHECK (char_length(intro) <= 1500),
    footer text NOT NULL CHECK (char_length(footer) <= 1000),
    PRIMARY KEY (merchant_id, kind)
  );
  ` },
  { version: 1055, sql: `
  ALTER TABLE webhook_endpoints
    ADD COLUMN failure_limit integer NOT NULL DEFAULT 10 CHECK (failure_limit BETWEEN 1 AND 100),
    ADD COLUMN consecutive_failures integer NOT NULL DEFAULT 0 CHECK (consecutive_failures >= 0),
    ADD COLUMN auto_disabled boolean NOT NULL DEFAULT false CHECK (NOT auto_disabled OR disabled_at IS NOT NULL);
  ` },
];
