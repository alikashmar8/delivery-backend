import { MigrationInterface, QueryRunner } from 'typeorm';

const legacyCollectable = `"collectableAmount" = CASE WHEN "paymentMethod" = 'cod'
  THEN "codAmount"::numeric + "deliveryFee"::numeric ELSE "codAmount"::numeric END`;
const collectable = `CASE WHEN "feeBreakdown" ? 'feePayer' THEN (
    "feeBreakdown"->>'recognitionPolicy' = 'completed' AND CASE "feeBreakdown"->>'feePayer'
      WHEN 'sender' THEN "collectableAmount" = "codAmount"
      WHEN 'recipient' THEN "paymentMethod" = 'cod' AND "collectableAmount" = "codAmount"::numeric + "deliveryFee"::numeric
      ELSE false END
  ) IS TRUE ELSE ${legacyCollectable} END`;

const legacyGroupFee = `coalesce(sum(amount) FILTER (WHERE "entryType" = 'DELIVERY_FEE_CHARGED'),0)`;
const groupFee = `CASE WHEN (SELECT "feeBreakdown"->>'feePayer' FROM deliveries WHERE id = ev."sourceId") = 'recipient'
            THEN (SELECT "deliveryFee" FROM deliveries WHERE id = ev."sourceId") ELSE ${legacyGroupFee} END`;
const legacyCompletionFee = `snap."customerDeliveryFee" <> (SELECT coalesce(sum(amount),0) FROM ledger_entries WHERE "eventId" = ev.id AND "entryType" = 'DELIVERY_FEE_CHARGED')`;
const completionFee = `snap."eligibleFeeComponents"->>'feePayer' IS DISTINCT FROM d."feeBreakdown"->>'feePayer' OR
              (CASE WHEN snap."eligibleFeeComponents"->>'feePayer' = 'recipient' THEN 0 ELSE snap."customerDeliveryFee" END) <> (SELECT coalesce(sum(amount),0) FROM ledger_entries WHERE "eventId" = ev.id AND "entryType" = 'DELIVERY_FEE_CHARGED')`;

export class AddConfigurableFeePayer1700000000020 implements MigrationInterface {
  async up(q: QueryRunner): Promise<void> {
    await q.query(`ALTER TABLE businesses ADD CONSTRAINT chk_business_default_fee_payer CHECK (
      NOT ("settlementConfig" ? 'defaultFeePayer') OR ("settlementConfig"->>'defaultFeePayer' IN ('sender','recipient')) IS TRUE
    )`);
    await this.replaceCollectable(q, collectable);
    await this.updateFunction(
      q,
      'validate_ledger_event_complete',
      `AND ${legacyGroupFee} =`,
      `AND ${groupFee} =`,
    );
    await this.updateFunction(
      q,
      'validate_d02_evidence',
      legacyCompletionFee,
      completionFee,
    );
  }

  async down(q: QueryRunner): Promise<void> {
    const [row] = await q.query(`SELECT
      EXISTS (SELECT 1 FROM deliveries WHERE "feeBreakdown" ? 'feePayer') OR
      EXISTS (SELECT 1 FROM businesses WHERE "settlementConfig" ? 'defaultFeePayer') AS configured`);
    if (row.configured)
      throw new Error(
        'Cannot remove the fee-payer policy after it has been used',
      );
    await this.updateFunction(
      q,
      'validate_d02_evidence',
      completionFee,
      legacyCompletionFee,
    );
    await this.updateFunction(
      q,
      'validate_ledger_event_complete',
      `AND ${groupFee} =`,
      `AND ${legacyGroupFee} =`,
    );
    await this.replaceCollectable(q, legacyCollectable);
    await q.query(
      'ALTER TABLE businesses DROP CONSTRAINT chk_business_default_fee_payer',
    );
  }

  private async replaceCollectable(q: QueryRunner, rule: string) {
    await q.query(`ALTER TABLE deliveries DROP CONSTRAINT chk_delivery_collectable,
      ADD CONSTRAINT chk_delivery_collectable CHECK (${rule})`);
  }

  private async updateFunction(
    q: QueryRunner,
    name: string,
    before: string,
    after: string,
  ) {
    const [row] = await q.query(
      'SELECT pg_get_functiondef($1::regprocedure) AS definition',
      [`${name}()`],
    );
    if (!row.definition.includes(before))
      throw new Error(`Unexpected definition for ${name}`);
    await q.query(row.definition.replace(before, after));
  }
}
