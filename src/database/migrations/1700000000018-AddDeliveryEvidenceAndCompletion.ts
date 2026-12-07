import { MigrationInterface, QueryRunner } from 'typeorm';

const receiptBranch = `WHEN 'receipt' THEN n = 0 OR (n = 2 AND count(*) FILTER (WHERE "entryType" = 'COD_COLLECTED') = 1 AND count(*) FILTER (WHERE "entryType" = 'COD_PAYABLE') = 1 AND min(amount) = max(amount))
          WHEN 'completion' THEN n <= 3 AND coalesce(bool_and("entryType" IN ('DELIVERY_FEE_CHARGED','DRIVER_EARNING','PLATFORM_DELIVERY_REVENUE') AND "replacesEntryId" IS NULL), true) AND coalesce(sum(amount) FILTER (WHERE "entryType" = 'DELIVERY_FEE_CHARGED'),0) = coalesce(sum(amount) FILTER (WHERE "entryType" IN ('DRIVER_EARNING','PLATFORM_DELIVERY_REVENUE')),0)
          `;
const snapshotGuard = `IF NEW."eligibleFeeComponents"->>'recognitionPolicy' = 'completed' THEN
          IF EXISTS (SELECT 1 FROM ledger_events WHERE kind = 'priced' AND "sourceId" = NEW."deliveryId") THEN RAISE EXCEPTION 'Completion policy cannot recognize at assignment' USING ERRCODE = '23514'; END IF;
          RETURN NEW;
        END IF;
        `;

export class AddDeliveryEvidenceAndCompletion1700000000018 implements MigrationInterface {
  async up(q: QueryRunner): Promise<void> {
    // Extend CHECKs without rewriting immutable operational or financial history.
    for (const [table, constraint, column] of [
      ['deliveries', 'chk_delivery_status', 'status'],
      [
        'delivery_status_history',
        'chk_delivery_history_from_status',
        'fromStatus',
      ],
      ['delivery_status_history', 'chk_delivery_history_to_status', 'toStatus'],
    ])
      await q.query(
        `ALTER TABLE ${table} DROP CONSTRAINT ${constraint}, ADD CONSTRAINT ${constraint} CHECK ("${column}" IS NULL OR "${column}" IN ('CREATED','ASSIGNED','ACCEPTED','PICKED_UP','IN_TRANSIT','ARRIVED','DELIVERED','COMPLETED','FAILED','RESCHEDULED','RETURNED','CANCELLED'))`,
      );
    await q.query(`DROP INDEX pidx_deliveries_active; DROP INDEX pidx_deliveries_business_active;
      CREATE INDEX pidx_deliveries_active ON deliveries (status,"createdAt",id) WHERE status NOT IN ('DELIVERED','COMPLETED','CANCELLED','RETURNED');
      CREATE INDEX pidx_deliveries_business_active ON deliveries ("businessId","createdAt",id) WHERE "businessId" IS NOT NULL AND status NOT IN ('DELIVERED','COMPLETED','CANCELLED','RETURNED')`);
    await q.query(`
      CREATE TABLE delivery_payments (
        id uuid PRIMARY KEY, "deliveryId" uuid NOT NULL REFERENCES deliveries(id) ON DELETE RESTRICT,
        "driverId" uuid NOT NULL REFERENCES driver_profiles(id) ON DELETE RESTRICT,
        "actorUserId" uuid NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
        method varchar(10) NOT NULL DEFAULT 'cash' CHECK (method = 'cash'),
        amount bigint NOT NULL CHECK (amount > 0), "principalAmount" bigint NOT NULL CHECK ("principalAmount" >= 0),
        "feeAmount" bigint NOT NULL CHECK ("feeAmount" >= 0), currency varchar(3) NOT NULL CHECK (currency = 'USD'),
        "payloadHash" varchar(64) NOT NULL CHECK ("payloadHash" ~ '^[0-9a-f]{64}$'),
        "occurredAt" timestamptz NOT NULL DEFAULT clock_timestamp(),
        CHECK (amount::numeric = "principalAmount"::numeric + "feeAmount"::numeric)
      );
      CREATE INDEX idx_delivery_payments_page ON delivery_payments ("deliveryId", "occurredAt" DESC, id DESC);
      CREATE TABLE delivery_attempts (
        id uuid PRIMARY KEY DEFAULT uuid_generate_v4(), "deliveryId" uuid NOT NULL REFERENCES deliveries(id) ON DELETE RESTRICT,
        "driverId" uuid NOT NULL REFERENCES driver_profiles(id) ON DELETE RESTRICT,
        "actorUserId" uuid NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
        "transitionVersion" integer NOT NULL, "reasonCode" varchar(40) NOT NULL CHECK ("reasonCode" IN ('not_answered','wrong_address','reschedule_requested','refused','damaged','other')),
        note varchar(1000), "occurredAt" timestamptz NOT NULL DEFAULT clock_timestamp(), UNIQUE ("deliveryId", "transitionVersion")
      );
      CREATE INDEX idx_delivery_attempts_page ON delivery_attempts ("deliveryId", "occurredAt" DESC, id DESC);
      CREATE TABLE pod_uploads (
        id uuid PRIMARY KEY, "deliveryId" uuid NOT NULL REFERENCES deliveries(id) ON DELETE RESTRICT,
        "driverId" uuid NOT NULL REFERENCES driver_profiles(id) ON DELETE RESTRICT,
        "objectKey" varchar(255) NOT NULL UNIQUE, "contentType" varchar(30) NOT NULL CHECK ("contentType" IN ('image/jpeg','image/png')),
        "expiresAt" timestamptz NOT NULL, "createdAt" timestamptz NOT NULL DEFAULT clock_timestamp(), UNIQUE (id,"deliveryId","driverId")
      );
      CREATE INDEX idx_pod_uploads_delivery ON pod_uploads ("deliveryId", "createdAt" DESC);
      CREATE TABLE proofs_of_delivery (
        id uuid PRIMARY KEY DEFAULT uuid_generate_v4(), "deliveryId" uuid NOT NULL UNIQUE REFERENCES deliveries(id) ON DELETE RESTRICT,
        "driverId" uuid NOT NULL REFERENCES driver_profiles(id) ON DELETE RESTRICT,
        "uploadId" uuid NOT NULL UNIQUE REFERENCES pod_uploads(id) ON DELETE RESTRICT,
        "objectKey" varchar(255) NOT NULL, "objectVersion" varchar(1024) NOT NULL,
        sha256 varchar(64) NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
        "contentType" varchar(30) NOT NULL CHECK ("contentType" IN ('image/jpeg','image/png')),
        "sizeBytes" integer NOT NULL CHECK ("sizeBytes" BETWEEN 1 AND 5242880),
        "capturedAt" timestamptz NOT NULL DEFAULT clock_timestamp(), FOREIGN KEY ("uploadId","deliveryId","driverId") REFERENCES pod_uploads(id,"deliveryId","driverId") ON DELETE RESTRICT
      );
      ALTER TABLE ledger_events DROP CONSTRAINT ledger_events_kind_check,
        ADD CONSTRAINT ledger_events_kind_check CHECK (kind IN ('priced','collection','completion','receipt','charge','reversal','reassignment','adjustment','settlement','refund'));
      DROP INDEX uq_ledger_delivery_source;
      CREATE UNIQUE INDEX uq_ledger_delivery_source ON ledger_entries ("deliveryId", "entryType")
        WHERE "entryType" IN ('DELIVERY_FEE_CHARGED','PLATFORM_DELIVERY_REVENUE') OR ("entryType" = 'DRIVER_EARNING' AND "replacesEntryId" IS NULL);
      CREATE UNIQUE INDEX uq_ledger_receipt_source ON ledger_entries ("referenceType", "referenceId", "entryType") WHERE "entryType" IN ('COD_COLLECTED','COD_PAYABLE');
    `);
    for (const table of [
      'delivery_payments',
      'delivery_attempts',
      'pod_uploads',
      'proofs_of_delivery',
    ]) {
      await q.query(`CREATE TRIGGER trg_${table}_immutable BEFORE UPDATE OR DELETE ON ${table} FOR EACH ROW EXECUTE FUNCTION protect_ledger_history();
        CREATE TRIGGER trg_${table}_no_truncate BEFORE TRUNCATE ON ${table} FOR EACH STATEMENT EXECUTE FUNCTION protect_ledger_history()`);
    }
    const [entry] = await q.query(
      "SELECT pg_get_functiondef('validate_ledger_entry()'::regprocedure) definition",
    );
    await q.query(
      entry.definition
        .replaceAll(
          "('priced','collection')",
          "('priced','collection','completion')",
        )
        .replace(
          "WHEN ev.kind = 'charge'",
          "WHEN ev.kind = 'receipt' THEN 'payment' WHEN ev.kind = 'charge'",
        ),
    );
    const [group] = await q.query(
      "SELECT pg_get_functiondef('validate_ledger_event_complete()'::regprocedure) definition",
    );
    await q.query(
      group.definition.replace(
        "WHEN 'charge' THEN",
        receiptBranch + "WHEN 'charge' THEN",
      ),
    );
    const [snapshot] = await q.query(
      "SELECT pg_get_functiondef('validate_snapshot_postings()'::regprocedure) definition",
    );
    await q.query(
      snapshot.definition.replace('BEGIN\n', 'BEGIN\n        ' + snapshotGuard),
    );
    await q.query(`
      CREATE FUNCTION validate_d02_evidence() RETURNS trigger AS $$
      DECLARE d deliveries%ROWTYPE; p delivery_payments%ROWTYPE; snap delivery_financial_snapshots%ROWTYPE;
        ev ledger_events%ROWTYPE; total numeric; principal numeric; actual numeric; previous numeric;
      BEGIN
        IF TG_TABLE_NAME = 'deliveries' THEN
          SELECT * INTO STRICT d FROM deliveries WHERE id = NEW.id;
          IF d."feeBreakdown"->>'recognitionPolicy' IS DISTINCT FROM 'completed' THEN RETURN NULL; END IF;
          IF d.status IN ('DELIVERED','COMPLETED') AND (d."deliveredAt" IS NULL OR NOT EXISTS (SELECT 1 FROM proofs_of_delivery WHERE "deliveryId" = d.id)) THEN
            RAISE EXCEPTION 'Physical delivery requires stored POD' USING ERRCODE = '23514'; END IF;
          IF d.status = 'COMPLETED' THEN
            SELECT coalesce(sum(amount),0) INTO total FROM delivery_payments WHERE "deliveryId" = d.id;
            IF total <> d."collectableAmount" OR NOT EXISTS (SELECT 1 FROM ledger_events WHERE kind = 'completion' AND "sourceId" = d.id) THEN
              RAISE EXCEPTION 'Completion requires full handover cash and recognition' USING ERRCODE = '23514'; END IF;
          END IF;
        ELSIF TG_TABLE_NAME = 'delivery_payments' THEN
          SELECT * INTO STRICT d FROM deliveries WHERE id = NEW."deliveryId" FOR UPDATE;
          SELECT coalesce(sum(amount),0), coalesce(sum("principalAmount"),0) INTO total, principal FROM delivery_payments WHERE "deliveryId" = d.id;
          SELECT * INTO STRICT ev FROM ledger_events WHERE kind = 'receipt' AND "sourceId" = NEW.id;
          SELECT coalesce(sum(amount) FILTER (WHERE "entryType" = 'COD_PAYABLE'),0) INTO actual FROM ledger_entries WHERE "eventId" = ev.id;
          IF total > d."collectableAmount" OR principal > d."codAmount" OR actual <> NEW."principalAmount" THEN
            RAISE EXCEPTION 'Receipt cash or principal does not reconcile' USING ERRCODE = '23514'; END IF;
        ELSIF TG_TABLE_NAME = 'ledger_events' THEN
          ev := NEW;
          IF ev.kind = 'priced' AND EXISTS (SELECT 1 FROM deliveries WHERE id = ev."sourceId" AND "feeBreakdown"->>'recognitionPolicy' = 'completed') THEN
            RAISE EXCEPTION 'New delivery recognizes only on completion' USING ERRCODE = '23514'; END IF;
          IF ev.kind = 'receipt' THEN
            SELECT * INTO STRICT p FROM delivery_payments WHERE id = ev."sourceId";
            SELECT * INTO STRICT d FROM deliveries WHERE id = p."deliveryId";
            IF EXISTS (SELECT 1 FROM ledger_entries e WHERE e."eventId" = ev.id AND
              (e."deliveryId" IS DISTINCT FROM d.id OR (e."entryType" = 'COD_COLLECTED' AND (e."driverId" IS DISTINCT FROM p."driverId" OR e.amount <> p."principalAmount")) OR
              (e."entryType" = 'COD_PAYABLE' AND (e.amount <> p."principalAmount" OR
                (e."beneficiaryUserId",e."beneficiaryBusinessId") IS DISTINCT FROM
                (CASE WHEN d."businessId" IS NULL THEN d."createdByUserId" ELSE NULL END,d."businessId"))))) THEN
              RAISE EXCEPTION 'Receipt source or beneficiary mismatch' USING ERRCODE = '23514'; END IF;
          ELSIF ev.kind = 'completion' THEN
            SELECT * INTO STRICT d FROM deliveries WHERE id = ev."sourceId";
            SELECT * INTO STRICT snap FROM delivery_financial_snapshots WHERE "deliveryId" = d.id;
            IF d.status <> 'COMPLETED' OR d."feeBreakdown"->>'recognitionPolicy' IS DISTINCT FROM 'completed' OR
              snap."customerDeliveryFee" <> (SELECT coalesce(sum(amount),0) FROM ledger_entries WHERE "eventId" = ev.id AND "entryType" = 'DELIVERY_FEE_CHARGED') OR
              snap."driverEarnings" <> (SELECT coalesce(sum(amount),0) FROM ledger_entries WHERE "eventId" = ev.id AND "entryType" = 'DRIVER_EARNING') OR
              snap."platformDeliveryRevenue" <> (SELECT coalesce(sum(amount),0) FROM ledger_entries WHERE "eventId" = ev.id AND "entryType" = 'PLATFORM_DELIVERY_REVENUE') OR
              EXISTS (SELECT 1 FROM ledger_entries WHERE "eventId" = ev.id AND "entryType" = 'DRIVER_EARNING' AND "driverId" IS DISTINCT FROM d."driverId") THEN
              RAISE EXCEPTION 'Completion terms or driver mismatch' USING ERRCODE = '23514'; END IF;
          END IF;
        END IF;
        RETURN NULL;
      END; $$ LANGUAGE plpgsql;
      CREATE CONSTRAINT TRIGGER trg_d02_delivery AFTER INSERT OR UPDATE ON deliveries DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION validate_d02_evidence();
      CREATE CONSTRAINT TRIGGER trg_d02_payment AFTER INSERT ON delivery_payments DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION validate_d02_evidence();
      CREATE CONSTRAINT TRIGGER trg_d02_event AFTER INSERT ON ledger_events DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION validate_d02_evidence();
      CREATE FUNCTION validate_d02_receipt() RETURNS trigger AS $$
      DECLARE d deliveries%ROWTYPE; paid numeric; principal numeric;
      BEGIN
        SELECT * INTO STRICT d FROM deliveries WHERE id = NEW."deliveryId" FOR UPDATE;
        SELECT coalesce(sum(amount),0), coalesce(sum("principalAmount"),0) INTO paid,principal FROM delivery_payments WHERE "deliveryId" = d.id;
        IF d."feeBreakdown"->>'recognitionPolicy' IS DISTINCT FROM 'completed' OR d."driverId" IS DISTINCT FROM NEW."driverId" OR d.status IN ('CREATED','CANCELLED','RETURNED','COMPLETED') OR
           paid + NEW.amount > d."collectableAmount" OR NEW."principalAmount" <> least(NEW.amount::numeric, d."codAmount"::numeric - principal) THEN
          RAISE EXCEPTION 'Invalid receipt ownership, state or principal allocation' USING ERRCODE = '23514'; END IF;
        RETURN NEW;
      END; $$ LANGUAGE plpgsql;
      CREATE TRIGGER trg_validate_d02_receipt BEFORE INSERT ON delivery_payments FOR EACH ROW EXECUTE FUNCTION validate_d02_receipt();
    `);
  }

  async down(q: QueryRunner): Promise<void> {
    const [row] = await q.query(
      `SELECT EXISTS (SELECT 1 FROM deliveries WHERE "feeBreakdown"->>'recognitionPolicy' = 'completed') OR EXISTS (SELECT 1 FROM delivery_payments) OR EXISTS (SELECT 1 FROM proofs_of_delivery) OR EXISTS (SELECT 1 FROM delivery_attempts) OR EXISTS (SELECT 1 FROM pod_uploads) used`,
    );
    if (row.used)
      throw new Error(
        'Cannot downgrade D02 policy/evidence history; preserve immutable records',
      );
    await q.query(`DROP INDEX pidx_deliveries_active; DROP INDEX pidx_deliveries_business_active;
      CREATE INDEX pidx_deliveries_active ON deliveries (status,"createdAt",id) WHERE status NOT IN ('DELIVERED','CANCELLED','RETURNED');
      CREATE INDEX pidx_deliveries_business_active ON deliveries ("businessId","createdAt",id) WHERE "businessId" IS NOT NULL AND status NOT IN ('DELIVERED','CANCELLED','RETURNED')`);
    await q.query(`DROP TRIGGER trg_d02_delivery ON deliveries; DROP TRIGGER trg_d02_event ON ledger_events;
      DROP TABLE proofs_of_delivery, pod_uploads, delivery_attempts, delivery_payments;
      DROP FUNCTION validate_d02_evidence(); DROP FUNCTION validate_d02_receipt();
      ALTER TABLE ledger_events DROP CONSTRAINT ledger_events_kind_check,
      ADD CONSTRAINT ledger_events_kind_check CHECK (kind IN ('priced','collection','charge','reversal','reassignment','adjustment','settlement','refund'));
      DROP INDEX uq_ledger_receipt_source; DROP INDEX uq_ledger_delivery_source;
      CREATE UNIQUE INDEX uq_ledger_delivery_source ON ledger_entries ("deliveryId", "entryType")
        WHERE "entryType" IN ('COD_COLLECTED','COD_PAYABLE','DELIVERY_FEE_CHARGED','PLATFORM_DELIVERY_REVENUE') OR ("entryType" = 'DRIVER_EARNING' AND "replacesEntryId" IS NULL)`);
    for (const name of [
      'validate_ledger_entry',
      'validate_ledger_event_complete',
      'validate_snapshot_postings',
    ]) {
      const [row] = await q.query(
        `SELECT pg_get_functiondef('${name}()'::regprocedure) definition`,
      );
      await q.query(
        row.definition
          .replaceAll(
            "('priced','collection','completion')",
            "('priced','collection')",
          )
          .replace("WHEN ev.kind = 'receipt' THEN 'payment' ", '')
          .replace(receiptBranch, '')
          .replace(snapshotGuard, ''),
      );
    }
    for (const [table, constraint, column] of [
      ['deliveries', 'chk_delivery_status', 'status'],
      [
        'delivery_status_history',
        'chk_delivery_history_from_status',
        'fromStatus',
      ],
      ['delivery_status_history', 'chk_delivery_history_to_status', 'toStatus'],
    ])
      await q.query(
        `ALTER TABLE ${table} DROP CONSTRAINT ${constraint}, ADD CONSTRAINT ${constraint} CHECK ("${column}" IS NULL OR "${column}" IN ('CREATED','ASSIGNED','ACCEPTED','PICKED_UP','IN_TRANSIT','ARRIVED','DELIVERED','FAILED','RESCHEDULED','RETURNED','CANCELLED'))`,
      );
  }
}
