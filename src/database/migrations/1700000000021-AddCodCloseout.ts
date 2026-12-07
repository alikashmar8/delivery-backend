import { MigrationInterface, QueryRunner } from 'typeorm';

export class AddCodCloseout1700000000021 implements MigrationInterface {
  async up(q: QueryRunner): Promise<void> {
    await q.query(`
      CREATE TABLE cod_hand_ins (
        id uuid PRIMARY KEY, "receiptId" uuid NOT NULL REFERENCES delivery_payments(id),
        amount bigint NOT NULL CHECK (amount > 0), reference varchar(120) NOT NULL,
        "actorUserId" uuid NOT NULL REFERENCES users(id), "occurredAt" timestamptz NOT NULL,
        UNIQUE ("receiptId", reference)
      );
      CREATE TABLE cod_fee_payments (
        id uuid PRIMARY KEY, "deliveryId" uuid NOT NULL REFERENCES deliveries(id),
        amount bigint NOT NULL CHECK (amount > 0), reference varchar(120) NOT NULL UNIQUE,
        "actorUserId" uuid NOT NULL REFERENCES users(id), "occurredAt" timestamptz NOT NULL
      );
      CREATE TABLE cod_legacy_reviews (
        id uuid PRIMARY KEY, "deliveryId" uuid NOT NULL UNIQUE REFERENCES deliveries(id),
        reference varchar(120) NOT NULL, "actorUserId" uuid NOT NULL REFERENCES users(id),
        "senderPaid" bigint NOT NULL CHECK ("senderPaid" >= 0),
        "driverPaid" bigint NOT NULL CHECK ("driverPaid" >= 0),
        "senderPaidAt" timestamptz, "driverPaidAt" timestamptz,
        "occurredAt" timestamptz NOT NULL,
        CHECK (("senderPaid" > 0) = ("senderPaidAt" IS NOT NULL)),
        CHECK (("driverPaid" > 0) = ("driverPaidAt" IS NOT NULL))
      );
      CREATE TABLE cod_discrepancies (
        id uuid PRIMARY KEY, "receiptId" uuid NOT NULL REFERENCES delivery_payments(id),
        kind varchar(10) NOT NULL CHECK (kind IN ('shortage','overage')),
        amount bigint NOT NULL CHECK (amount > 0), reference varchar(120) NOT NULL,
        "actorUserId" uuid NOT NULL REFERENCES users(id), "occurredAt" timestamptz NOT NULL,
        "resolvedAt" timestamptz, "resolutionReference" varchar(120),
        CHECK (("resolvedAt" IS NULL) = ("resolutionReference" IS NULL))
      );
      CREATE UNIQUE INDEX uq_cod_open_discrepancy ON cod_discrepancies ("receiptId") WHERE "resolvedAt" IS NULL;
      CREATE TABLE cod_payouts (
        id uuid PRIMARY KEY, "beneficiaryType" varchar(10) NOT NULL CHECK ("beneficiaryType" IN ('user','business','driver')),
        "beneficiaryId" uuid NOT NULL, amount bigint NOT NULL CHECK (amount >= 0),
        status varchar(10) NOT NULL CHECK (status IN ('reserved','paid','void')),
        "actorUserId" uuid NOT NULL REFERENCES users(id), "occurredAt" timestamptz NOT NULL,
        "resolvedAt" timestamptz, reference varchar(120),
        CHECK ((status = 'reserved') = ("resolvedAt" IS NULL)),
        CHECK ((reference IS NULL) = (status = 'reserved' OR amount = 0)),
        CHECK (amount > 0 OR (status = 'paid' AND "beneficiaryType" <> 'driver'))
      );
      CREATE UNIQUE INDEX uq_cod_active_payout ON cod_payouts ("beneficiaryType", "beneficiaryId") WHERE status = 'reserved';
      CREATE UNIQUE INDEX uq_cod_paid_reference ON cod_payouts (reference) WHERE status = 'paid' AND amount > 0;
      CREATE TABLE cod_payout_lines (
        "payoutId" uuid NOT NULL REFERENCES cod_payouts(id), "deliveryId" uuid NOT NULL REFERENCES deliveries(id),
        amount bigint NOT NULL CHECK (amount <> 0), PRIMARY KEY ("payoutId", "deliveryId")
      );
      CREATE INDEX idx_cod_payout_lines_delivery ON cod_payout_lines ("deliveryId");
      CREATE INDEX idx_cod_discrepancy_receipt ON cod_discrepancies ("receiptId");
      CREATE INDEX idx_cod_payments_occurred ON delivery_payments ("occurredAt");
      CREATE INDEX idx_cod_hand_ins_occurred ON cod_hand_ins ("occurredAt");
      CREATE INDEX idx_cod_fee_payments_occurred ON cod_fee_payments ("occurredAt");

      CREATE VIEW cod_receipt_balances AS
        SELECT p.id, p."deliveryId", p."driverId", p."occurredAt", p.amount,
          p."principalAmount", p."feeAmount", p.amount - coalesce(h.amount,0) AS remaining,
          x.id AS "discrepancyId"
        FROM delivery_payments p
        LEFT JOIN LATERAL (SELECT sum(amount) amount FROM cod_hand_ins WHERE "receiptId" = p.id) h ON true
        LEFT JOIN cod_discrepancies x ON x."receiptId" = p.id AND x."resolvedAt" IS NULL;

      CREATE VIEW cod_closeout_deliveries AS
        SELECT d.id, d."trackingCode", d.status, d."createdAt",
          CASE WHEN d."businessId" IS NULL THEN 'user' ELSE 'business' END AS "senderType",
          coalesce(d."businessId", d."createdByUserId") AS "senderId",
          d."driverId", coalesce(r.cash,0) AS cash,
          coalesce(r.remaining,0) AS "cashRemaining", coalesce(r.disputed,false) AS disputed,
          coalesce(l.principal,0) AS principal, coalesce(l.fee,0) AS fee, coalesce(l.earning,0) AS earning,
          coalesce(f.amount,0) AS "feePaid", coalesce(s."senderPaid",0) AS "priorSenderPaid",
          coalesce(s."driverPaid",0) AS "priorDriverPaid",
          coalesce(a."senderClaimed",0) AS "senderClaimed", coalesce(a."senderApplied",0) AS "senderApplied",
          coalesce(a."driverClaimed",0) AS "driverClaimed", coalesce(a."driverApplied",0) AS "driverApplied",
          (d."feeBreakdown"->>'feePayer' IS NOT NULL OR s.id IS NOT NULL) AS reviewed
        FROM deliveries d
        LEFT JOIN cod_legacy_reviews s ON s."deliveryId" = d.id
        LEFT JOIN LATERAL (SELECT sum(amount) cash, sum(remaining) remaining,
          bool_or("discrepancyId" IS NOT NULL) disputed FROM cod_receipt_balances WHERE "deliveryId" = d.id) r ON true
        LEFT JOIN LATERAL (
          SELECT sum(CASE WHEN e."entryType" = 'COD_PAYABLE' THEN e.amount WHEN v."entryType" = 'COD_PAYABLE' THEN -e.amount ELSE 0 END) principal,
            sum(CASE WHEN e."entryType" = 'DELIVERY_FEE_CHARGED' THEN e.amount WHEN v."entryType" = 'DELIVERY_FEE_CHARGED' THEN -e.amount ELSE 0 END) fee,
            sum(CASE WHEN e."entryType" = 'DRIVER_EARNING' THEN e.amount WHEN v."entryType" = 'DRIVER_EARNING' THEN -e.amount ELSE 0 END) earning
          FROM ledger_entries e LEFT JOIN ledger_entries v ON v.id = e."reversesEntryId" WHERE e."deliveryId" = d.id
        ) l ON true
        LEFT JOIN LATERAL (SELECT sum(amount) amount FROM cod_fee_payments WHERE "deliveryId" = d.id) f ON true
        LEFT JOIN LATERAL (
          SELECT sum(line.amount) FILTER (WHERE p."beneficiaryType" <> 'driver') AS "senderClaimed",
            sum(line.amount) FILTER (WHERE p."beneficiaryType" <> 'driver' AND p.status = 'paid') AS "senderApplied",
            sum(line.amount) FILTER (WHERE p."beneficiaryType" = 'driver') AS "driverClaimed",
            sum(line.amount) FILTER (WHERE p."beneficiaryType" = 'driver' AND p.status = 'paid') AS "driverApplied"
          FROM cod_payout_lines line JOIN cod_payouts p ON p.id = line."payoutId"
          WHERE line."deliveryId" = d.id AND p.status <> 'void'
        ) a ON true
        WHERE d.status = 'COMPLETED' OR r.cash > 0 OR (d.status = 'DELIVERED' AND d."feeBreakdown"->>'recognitionPolicy' IS DISTINCT FROM 'completed');

      CREATE FUNCTION validate_cod_hand_in() RETURNS trigger AS $$
      DECLARE expected bigint; receivedAt timestamptz;
      BEGIN
        SELECT amount,"occurredAt" INTO STRICT expected,receivedAt FROM delivery_payments WHERE id = NEW."receiptId" FOR UPDATE;
        IF NEW."occurredAt" < receivedAt OR
           NEW.amount + (SELECT coalesce(sum(amount),0) FROM cod_hand_ins WHERE "receiptId" = NEW."receiptId") > expected THEN
          RAISE EXCEPTION 'Hand-in date or amount contradicts the receipt' USING ERRCODE = '23514';
        END IF;
        RETURN NEW;
      END; $$ LANGUAGE plpgsql;
      CREATE TRIGGER trg_cod_hand_in BEFORE INSERT ON cod_hand_ins FOR EACH ROW EXECUTE FUNCTION validate_cod_hand_in();
      CREATE FUNCTION validate_cod_closeout_transition() RETURNS trigger AS $$
      BEGIN
        IF OLD."resolvedAt" IS NOT NULL OR NEW."resolvedAt" IS NULL OR
           (to_jsonb(OLD) - ARRAY['status','resolvedAt','reference','resolutionReference']) IS DISTINCT FROM
           (to_jsonb(NEW) - ARRAY['status','resolvedAt','reference','resolutionReference']) OR
           (TG_TABLE_NAME = 'cod_discrepancies' AND to_jsonb(OLD)->'reference' IS DISTINCT FROM to_jsonb(NEW)->'reference') THEN
          RAISE EXCEPTION 'Cash closeout history is immutable' USING ERRCODE = '23514';
        END IF;
        RETURN NEW;
      END; $$ LANGUAGE plpgsql;
      CREATE TRIGGER trg_cod_payout_transition BEFORE UPDATE ON cod_payouts FOR EACH ROW EXECUTE FUNCTION validate_cod_closeout_transition();
      CREATE TRIGGER trg_cod_discrepancy_transition BEFORE UPDATE ON cod_discrepancies FOR EACH ROW EXECUTE FUNCTION validate_cod_closeout_transition();

      CREATE FUNCTION validate_cod_payout_lines() RETURNS trigger AS $$
      DECLARE payout cod_payouts%ROWTYPE; delivery cod_closeout_deliveries%ROWTYPE; due numeric;
      BEGIN
        PERFORM pg_advisory_xact_lock(hashtextextended('cod-closeout', 0));
        IF TG_TABLE_NAME = 'cod_payouts' THEN
          SELECT * INTO STRICT payout FROM cod_payouts WHERE id=NEW.id;
        ELSE
          SELECT * INTO STRICT payout FROM cod_payouts WHERE id=NEW."payoutId";
          SELECT * INTO STRICT delivery FROM cod_closeout_deliveries WHERE id=NEW."deliveryId";
          IF delivery.status <> 'COMPLETED' OR NOT delivery.reviewed OR delivery."cashRemaining" <> 0 OR delivery.disputed THEN
            RAISE EXCEPTION 'Payout sources must be cleared' USING ERRCODE = '23514';
          END IF;
          IF payout."beneficiaryType" = 'driver' THEN
            IF payout."beneficiaryId" IS DISTINCT FROM delivery."driverId" OR NEW.amount <= 0 OR
              delivery."driverClaimed" > delivery.earning - delivery."priorDriverPaid" OR
              delivery.principal - delivery.fee + delivery."feePaid" - least(delivery."senderApplied",0) < 0 THEN
              RAISE EXCEPTION 'Payout exceeds driver entitlement or scope' USING ERRCODE = '23514';
            END IF;
          ELSE
            due := delivery.principal - delivery.fee + delivery."feePaid" - delivery."priorSenderPaid";
            IF (payout."beneficiaryType", payout."beneficiaryId") IS DISTINCT FROM (delivery."senderType", delivery."senderId") OR
              (NEW.amount > 0 AND (due <= 0 OR delivery."senderClaimed" > due)) OR
              (NEW.amount < 0 AND (due >= 0 OR delivery."senderClaimed" < due)) THEN
              RAISE EXCEPTION 'Payout exceeds sender entitlement or scope' USING ERRCODE = '23514';
            END IF;
          END IF;
        END IF;
        IF NOT EXISTS (SELECT 1 FROM cod_payout_lines WHERE "payoutId"=payout.id) OR
           payout.amount <> (SELECT sum(amount) FROM cod_payout_lines WHERE "payoutId"=payout.id) THEN
          RAISE EXCEPTION 'Payout amount differs from source claims' USING ERRCODE = '23514';
        END IF;
        RETURN NULL;
      END; $$ LANGUAGE plpgsql;
      CREATE CONSTRAINT TRIGGER trg_cod_payout_totals AFTER INSERT ON cod_payouts DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION validate_cod_payout_lines();
      CREATE CONSTRAINT TRIGGER trg_cod_payout_source AFTER INSERT ON cod_payout_lines DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION validate_cod_payout_lines();
    `);
    for (const table of [
      'cod_hand_ins',
      'cod_fee_payments',
      'cod_legacy_reviews',
      'cod_discrepancies',
      'cod_payouts',
      'cod_payout_lines',
    ]) {
      const events =
        table === 'cod_discrepancies' || table === 'cod_payouts'
          ? 'DELETE'
          : 'UPDATE OR DELETE';
      await q.query(`CREATE TRIGGER trg_${table}_immutable BEFORE ${events} ON ${table} FOR EACH ROW EXECUTE FUNCTION protect_ledger_history();
        CREATE TRIGGER trg_${table}_no_truncate BEFORE TRUNCATE ON ${table} FOR EACH STATEMENT EXECUTE FUNCTION protect_ledger_history()`);
    }
  }

  async down(q: QueryRunner): Promise<void> {
    const [row] =
      await q.query(`SELECT EXISTS (SELECT 1 FROM cod_hand_ins) OR EXISTS (SELECT 1 FROM cod_fee_payments)
      OR EXISTS (SELECT 1 FROM cod_legacy_reviews) OR EXISTS (SELECT 1 FROM cod_discrepancies) OR EXISTS (SELECT 1 FROM cod_payouts) AS used`);
    if (row.used)
      throw new Error('Cannot remove recorded COD closeout history');
    await q.query(`DROP VIEW cod_closeout_deliveries, cod_receipt_balances;
      DROP TABLE cod_payout_lines, cod_payouts, cod_discrepancies, cod_legacy_reviews, cod_fee_payments, cod_hand_ins;
      DROP FUNCTION validate_cod_hand_in(), validate_cod_closeout_transition(), validate_cod_payout_lines();
      DROP INDEX idx_cod_payments_occurred;`);
  }
}
