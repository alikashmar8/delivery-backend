import { MigrationInterface, QueryRunner } from 'typeorm';

export class AddRecipientTracking1700000000019 implements MigrationInterface {
  async up(q: QueryRunner): Promise<void> {
    await q.query(`
      CREATE TABLE delivery_tracking_links (
        "deliveryId" uuid PRIMARY KEY REFERENCES deliveries(id) ON DELETE RESTRICT,
        "tokenHash" varchar(64) NOT NULL UNIQUE CHECK ("tokenHash" ~ '^[0-9a-f]{64}$'),
        "expiresAt" timestamptz NOT NULL, version integer NOT NULL CHECK (version > 0),
        revoked boolean NOT NULL DEFAULT false
      );
      CREATE TABLE delivery_recipient_access (
        "deliveryId" uuid PRIMARY KEY REFERENCES delivery_tracking_links("deliveryId") ON DELETE RESTRICT,
        "userId" uuid NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
        "linkedAt" timestamptz NOT NULL DEFAULT clock_timestamp()
      );
      CREATE INDEX idx_recipient_access_user ON delivery_recipient_access ("userId", "deliveryId");
      CREATE TABLE tracking_access_logs (
        id uuid PRIMARY KEY DEFAULT uuid_generate_v4(),
        fingerprint varchar(64) NOT NULL CHECK (fingerprint ~ '^[0-9a-f]{64}$'),
        outcome varchar(20) NOT NULL CHECK (outcome IN ('allowed','denied','rate_limited')),
        "occurredAt" timestamptz NOT NULL DEFAULT clock_timestamp()
      );
      CREATE INDEX idx_tracking_access_logs_time ON tracking_access_logs ("occurredAt", id);
      CREATE TRIGGER trg_tracking_access_logs_immutable BEFORE UPDATE OR DELETE ON tracking_access_logs
        FOR EACH ROW EXECUTE FUNCTION prevent_update_delete();
    `);
  }

  async down(q: QueryRunner): Promise<void> {
    // Never delete an established access audit to make a downgrade succeed.
    await q.query(`DO $$ BEGIN
      IF EXISTS (SELECT 1 FROM tracking_access_logs) OR EXISTS (SELECT 1 FROM delivery_tracking_links)
      THEN RAISE EXCEPTION 'Tracking history exists; downgrade requires reviewed retention'; END IF;
    END $$`);
    await q.query(
      'DROP TABLE delivery_recipient_access; DROP TABLE delivery_tracking_links; DROP TABLE tracking_access_logs',
    );
  }
}
