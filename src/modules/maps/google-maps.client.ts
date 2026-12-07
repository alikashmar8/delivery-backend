import {
  BadGatewayException,
  Injectable,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

export type Point = { latitude: number; longitude: number };
export type PlaceSuggestion = {
  placeId: string;
  primaryText: string;
  secondaryText: string;
};
export type PlaceLocation = Point & { formattedAddress: string; city: string };

type Component = { longText?: string; long_name?: string; types?: string[] };
const city = (components: Component[] = []) => {
  const match = [
    'locality',
    'administrative_area_level_2',
    'administrative_area_level_1',
  ]
    .map((type) => components.find((c) => c.types?.includes(type)))
    .find(Boolean);
  return match?.longText ?? match?.long_name ?? '';
};

// ADR-46: the server key never leaves the backend. Requests carry text or coordinates
// only, never user, delivery or driver identifiers (ADR-42).
@Injectable()
export class GoogleMapsClient {
  private readonly logger = new Logger(GoogleMapsClient.name);
  private readonly key?: string;
  // Tests point every Google host at one local fake server.
  private readonly base?: string;

  constructor(config: ConfigService) {
    this.key =
      config.get<string>('GOOGLE_MAPS_SERVER_API_KEY')?.trim() || undefined;
    this.base = config.get<string>('GOOGLE_MAPS_BASE_URL')?.trim() || undefined;
  }

  private url(host: string, path: string) {
    return `${this.base ?? `https://${host}`}${path}`;
  }

  private async call<T>(
    url: string,
    init: { method?: string; body?: unknown; fieldMask?: string } = {},
  ): Promise<T> {
    if (!this.key)
      throw new ServiceUnavailableException('Maps are not configured');
    let response: Response;
    try {
      response = await fetch(url, {
        method: init.method ?? 'GET',
        headers: {
          'Content-Type': 'application/json',
          'X-Goog-Api-Key': this.key,
          ...(init.fieldMask ? { 'X-Goog-FieldMask': init.fieldMask } : {}),
        },
        ...(init.body ? { body: JSON.stringify(init.body) } : {}),
        signal: AbortSignal.timeout(8_000),
      });
    } catch {
      throw new ServiceUnavailableException('Maps service unavailable');
    }
    if (!response.ok) {
      // Status only: provider bodies can echo request content.
      this.logger.warn(`Google Maps request failed with ${response.status}`);
      throw new BadGatewayException('Maps service rejected the request');
    }
    return (await response.json()) as T;
  }

  async autocomplete(
    input: string,
    sessionToken: string,
    languageCode: string,
    near?: Point,
  ): Promise<PlaceSuggestion[]> {
    const body = await this.call<{
      suggestions?: {
        placePrediction?: {
          placeId: string;
          structuredFormat?: {
            mainText?: { text: string };
            secondaryText?: { text: string };
          };
          text?: { text: string };
        };
      }[];
    }>(this.url('places.googleapis.com', '/v1/places:autocomplete'), {
      method: 'POST',
      body: {
        input,
        sessionToken,
        languageCode,
        includedRegionCodes: ['lb'],
        ...(near
          ? { locationBias: { circle: { center: near, radius: 20_000 } } }
          : {}),
      },
    });
    return (body.suggestions ?? []).flatMap(({ placePrediction: p }) =>
      p
        ? [
            {
              placeId: p.placeId,
              primaryText:
                p.structuredFormat?.mainText?.text ?? p.text?.text ?? '',
              secondaryText: p.structuredFormat?.secondaryText?.text ?? '',
            },
          ]
        : [],
    );
  }

  async place(placeId: string, sessionToken: string, languageCode: string) {
    const query = new URLSearchParams({ sessionToken, languageCode });
    const body = await this.call<{
      location?: Point;
      formattedAddress?: string;
      addressComponents?: Component[];
    }>(
      this.url(
        'places.googleapis.com',
        `/v1/places/${encodeURIComponent(placeId)}?${query}`,
      ),
      { fieldMask: 'location,formattedAddress,addressComponents' },
    );
    if (!body.location) throw new BadGatewayException('Place has no location');
    return {
      latitude: body.location.latitude,
      longitude: body.location.longitude,
      formattedAddress: body.formattedAddress ?? '',
      city: city(body.addressComponents),
    } satisfies PlaceLocation;
  }

  async reverse(point: Point, languageCode: string): Promise<PlaceLocation> {
    const query = new URLSearchParams({
      latlng: `${point.latitude},${point.longitude}`,
      language: languageCode,
      key: this.key ?? '',
    });
    const body = await this.call<{
      status: string;
      results?: {
        formatted_address: string;
        address_components: Component[];
      }[];
    }>(this.url('maps.googleapis.com', `/maps/api/geocode/json?${query}`));
    if (body.status !== 'OK' && body.status !== 'ZERO_RESULTS')
      throw new BadGatewayException('Maps service rejected the request');
    const [first] = body.results ?? [];
    return {
      ...point,
      formattedAddress: first?.formatted_address ?? '',
      city: city(first?.address_components),
    };
  }

  async route(origin: Point, destination: Point) {
    const request = (travelMode: 'TWO_WHEELER' | 'DRIVE') =>
      this.call<{
        routes?: {
          distanceMeters?: number;
          duration?: string;
          polyline?: { encodedPolyline?: string };
        }[];
      }>(this.url('routes.googleapis.com', '/directions/v2:computeRoutes'), {
        method: 'POST',
        fieldMask:
          'routes.distanceMeters,routes.duration,routes.polyline.encodedPolyline',
        body: {
          origin: { location: { latLng: origin } },
          destination: { location: { latLng: destination } },
          travelMode,
        },
      });
    // Two-wheeler routing is not offered everywhere; fall back to driving.
    let [route] = (await request('TWO_WHEELER')).routes ?? [];
    if (!route?.polyline?.encodedPolyline)
      [route] = (await request('DRIVE')).routes ?? [];
    if (!route?.polyline?.encodedPolyline)
      throw new BadGatewayException('No route between these points');
    return {
      encodedPolyline: route.polyline.encodedPolyline,
      distanceMeters: route.distanceMeters ?? 0,
      durationSeconds: Number.parseInt(route.duration ?? '0', 10) || 0,
    };
  }
}
