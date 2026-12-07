import {
  HttpException,
  HttpStatus,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { DataSource } from 'typeorm';
import { GoogleMapsClient, type Point } from './google-maps.client';

// shortcut: per-process window, fine for one API instance; move to Redis when scaled out.
const windowMs = 60_000;
const perUserLimit = 60;

@Injectable()
export class MapsService {
  private readonly usage = new Map<string, { start: number; count: number }>();

  constructor(
    private readonly source: DataSource,
    readonly google: GoogleMapsClient,
  ) {}

  /** Bounds paid Google lookups per signed-in user. */
  limit(userId: string) {
    const now = Date.now();
    const entry = this.usage.get(userId);
    if (!entry || now - entry.start >= windowMs) {
      if (this.usage.size > 10_000) this.usage.clear();
      this.usage.set(userId, { start: now, count: 1 });
      return;
    }
    if (++entry.count > perUserLimit)
      throw new HttpException(
        'Too many map lookups',
        HttpStatus.TOO_MANY_REQUESTS,
      );
  }

  /**
   * Senders, active business members, the assigned active driver and staff may see the
   * route. A linked recipient sees status only (ADR-38/42), so it is not offered here.
   */
  async route(deliveryId: string, userId: string) {
    const [row] = await this.source.query(
      `SELECT r."encodedPolyline", r."distanceMeters", r."durationSeconds",
          p.latitude AS "pickupLatitude", p.longitude AS "pickupLongitude",
          rc.latitude AS "dropLatitude", rc.longitude AS "dropLongitude"
        FROM deliveries d
        JOIN delivery_addresses p ON p."deliveryId" = d.id AND p.kind = 'pickup'
        JOIN recipients rc ON rc."deliveryId" = d.id
        LEFT JOIN delivery_routes r ON r."deliveryId" = d.id
        WHERE d.id = $1 AND (
          (d."businessId" IS NULL AND d."createdByUserId" = $2)
          OR EXISTS (SELECT 1 FROM business_members m WHERE m."businessId" = d."businessId"
            AND m."userId" = $2 AND m.status = 'active' AND m."deletedAt" IS NULL)
          OR EXISTS (SELECT 1 FROM driver_profiles dp WHERE dp.id = d."driverId"
            AND dp."userId" = $2 AND dp.active)
          OR EXISTS (SELECT 1 FROM admin_role_assignments a WHERE a."userId" = $2 AND a.active))`,
      [deliveryId, userId],
    );
    if (!row)
      throw new NotFoundException('Delivery not found or access denied');
    if (row.encodedPolyline)
      return {
        encodedPolyline: row.encodedPolyline,
        distanceMeters: row.distanceMeters,
        durationSeconds: row.durationSeconds,
      };
    this.limit(userId);
    const point = (lat: string, lng: string): Point => ({
      latitude: Number(lat),
      longitude: Number(lng),
    });
    const route = await this.google.route(
      point(row.pickupLatitude, row.pickupLongitude),
      point(row.dropLatitude, row.dropLongitude),
    );
    await this.source.query(
      `INSERT INTO delivery_routes ("deliveryId", "encodedPolyline", "distanceMeters", "durationSeconds")
        VALUES ($1, $2, $3, $4) ON CONFLICT ("deliveryId") DO NOTHING`,
      [
        deliveryId,
        route.encodedPolyline,
        route.distanceMeters,
        route.durationSeconds,
      ],
    );
    return route;
  }
}
