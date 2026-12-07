import type { MigrationInterface, QueryRunner } from 'typeorm';

export class AddTrackingSms1700000000022 implements MigrationInterface {
  async up(q: QueryRunner): Promise<void> {
    await q.query(`
      CREATE TABLE delivery_tracking_sms (
        "deliveryId" uuid PRIMARY KEY REFERENCES deliveries(id) ON DELETE RESTRICT,
        "phoneHash" varchar(64) NOT NULL,
        "consentRecordedBy" uuid NOT NULL REFERENCES users(id),
        "consentReference" varchar(80) NOT NULL,
        "consentRecordedAt" timestamptz NOT NULL DEFAULT clock_timestamp(),
        "optedOutAt" timestamptz,
        status text NOT NULL DEFAULT 'ready' CHECK (status IN (
          'ready','pending','sending','submitted','failed','unknown','suppressed')),
        "linkHash" varchar(64) UNIQUE,
        "trackingVersion" integer,
        "encryptedToken" bytea,
        "attempts" integer NOT NULL DEFAULT 0 CHECK ("attempts" BETWEEN 0 AND 3),
        "availableAt" timestamptz,
        "sendUntil" timestamptz,
        "messageSid" varchar(34),
        CHECK ((status IN ('pending','sending')) = ("encryptedToken" IS NOT NULL)),
        CHECK ((status IN ('pending','sending')) = ("availableAt" IS NOT NULL)),
        CHECK ((status = 'submitted') = ("messageSid" IS NOT NULL))
      );
      CREATE INDEX idx_delivery_tracking_sms_pending ON delivery_tracking_sms ("availableAt", "deliveryId")
        WHERE status IN ('pending','sending');
      CREATE INDEX idx_delivery_tracking_sms_opt_out ON delivery_tracking_sms ("phoneHash")
        WHERE "optedOutAt" IS NOT NULL;
    `);
  }

  async down(q: QueryRunner): Promise<void> {
    await q.query(`DO $$ BEGIN
      IF EXISTS (SELECT 1 FROM delivery_tracking_sms) THEN
        RAISE EXCEPTION 'Tracking SMS consent or send history exists';
      END IF;
    END $$`);
    await q.query('DROP TABLE delivery_tracking_sms');
  }
}
