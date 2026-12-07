import { MigrationInterface, QueryRunner } from 'typeorm';

// B01: one recurring charge per driver, type and Beirut period (ADR-23, ADR-47).
export class AddDriverCharges1700000000023 implements MigrationInterface {
  async up(q: QueryRunner): Promise<void> {
    await q.query(`
      CREATE TABLE driver_charges (
        id uuid PRIMARY KEY,
        "driverId" uuid NOT NULL REFERENCES driver_profiles(id) ON DELETE RESTRICT,
        "planAssignmentId" uuid NOT NULL REFERENCES driver_plan_assignments(id) ON DELETE RESTRICT,
        "chargeType" varchar(10) NOT NULL CHECK ("chargeType" IN ('daily','monthly')),
        "periodStart" date NOT NULL,
        amount bigint NOT NULL CHECK (amount > 0),
        currency varchar(3) NOT NULL DEFAULT 'USD' CHECK (currency = 'USD'),
        status varchar(10) NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','paid','waived')),
        version integer NOT NULL DEFAULT 1,
        "resolvedById" uuid REFERENCES users(id) ON DELETE RESTRICT,
        "resolvedAt" timestamptz,
        reference varchar(120),
        "createdAt" timestamptz NOT NULL DEFAULT now(),
        CHECK ("chargeType" <> 'monthly' OR extract(day FROM "periodStart") = 1),
        CHECK ((status = 'pending') = ("resolvedAt" IS NULL)),
        CHECK ((status = 'pending') = ("resolvedById" IS NULL)),
        CHECK ((status = 'pending') = (reference IS NULL)),
        UNIQUE ("driverId", "chargeType", "periodStart")
      );
      CREATE UNIQUE INDEX uq_driver_charge_paid_reference ON driver_charges (reference) WHERE status = 'paid';
      CREATE INDEX idx_driver_charges_status ON driver_charges (status, "periodStart" DESC);
      CREATE INDEX idx_driver_charges_resolved ON driver_charges ("resolvedAt") WHERE status = 'paid';
    `);
  }

  async down(q: QueryRunner): Promise<void> {
    await q.query(`DROP TABLE driver_charges`);
  }
}
