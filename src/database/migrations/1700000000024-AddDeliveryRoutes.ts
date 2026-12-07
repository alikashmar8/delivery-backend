import { MigrationInterface, QueryRunner } from 'typeorm';

// ADR-46: pickup and drop-off are immutable, so one computed route serves the delivery.
export class AddDeliveryRoutes1700000000024 implements MigrationInterface {
  async up(q: QueryRunner): Promise<void> {
    await q.query(`
      CREATE TABLE delivery_routes (
        "deliveryId" uuid PRIMARY KEY REFERENCES deliveries(id) ON DELETE CASCADE,
        "encodedPolyline" text NOT NULL,
        "distanceMeters" integer NOT NULL CHECK ("distanceMeters" >= 0),
        "durationSeconds" integer NOT NULL CHECK ("durationSeconds" >= 0),
        "createdAt" timestamptz NOT NULL DEFAULT now()
      )
    `);
  }

  async down(q: QueryRunner): Promise<void> {
    await q.query(`DROP TABLE delivery_routes`);
  }
}
