import { MigrationInterface, QueryRunner } from 'typeorm';

// ADR-48: one row per FCM registration token; a token belongs to its latest signed-in User.
export class AddPushDevices1700000000025 implements MigrationInterface {
  async up(q: QueryRunner): Promise<void> {
    await q.query(`
      CREATE TABLE push_devices (
        token varchar(4096) PRIMARY KEY,
        "userId" uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        app varchar(10) NOT NULL CHECK (app IN ('customer','driver')),
        "createdAt" timestamptz NOT NULL DEFAULT now(),
        "updatedAt" timestamptz NOT NULL DEFAULT now()
      );
      CREATE INDEX idx_push_devices_user ON push_devices ("userId", app);
    `);
  }

  async down(q: QueryRunner): Promise<void> {
    await q.query(`DROP TABLE push_devices`);
  }
}
