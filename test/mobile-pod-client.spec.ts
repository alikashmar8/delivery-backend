import { beforeAll, describe, expect, it, vi } from 'vitest';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';

const mobile = resolve(process.cwd(), '../delivery-mobile');
const mobileRequire = createRequire(resolve(mobile, 'package.json'));
const cameraPermission = vi.fn();
const camera = vi.fn();
const apiRequest = vi.fn();
const storageFetch = vi.fn();
let client: {
  captureProofPhoto: () => Promise<Blob | null>;
  uploadProofPhoto: (
    deliveryId: string,
    version: number,
    uploadId: string,
    file: Blob,
    signal?: AbortSignal,
  ) => Promise<{ uploadId: string; expiresAt: string }>;
};
class NativeFile extends Blob {
  name = 'pod.jpg';
  exists = true;
  constructor(uri: string) {
    super(['photo'], {
      type: uri.includes('unsupported') ? 'image/heic' : 'image/jpeg',
    });
  }
}

beforeAll(async () => {
  vi.doMock(mobileRequire.resolve('expo-file-system'), () => ({
    File: NativeFile,
  }));
  vi.doMock(mobileRequire.resolve('expo-image-picker'), () => ({
    requestCameraPermissionsAsync: cameraPermission,
    launchCameraAsync: camera,
  }));
  vi.doMock(mobileRequire.resolve('expo/fetch'), () => ({
    fetch: storageFetch,
  }));
  vi.doMock(resolve(mobile, 'src/api/index.ts'), () => ({
    apiClient: { request: apiRequest },
  }));
  const modulePath = resolve(mobile, 'src/api/proof-of-delivery.ts');
  client = await import(modulePath);
});

describe('mobile POD client behavior (platform boundaries mocked, not native acceptance)', () => {
  it('requires permission, respects cancellation and rejects unsupported photos', async () => {
    cameraPermission.mockResolvedValueOnce({ granted: false });
    await expect(client.captureProofPhoto()).rejects.toThrow('camera access');
    expect(camera).not.toHaveBeenCalled();
    cameraPermission.mockResolvedValue({ granted: true });
    camera.mockResolvedValueOnce({ canceled: true });
    expect(await client.captureProofPhoto()).toBeNull();
    camera.mockResolvedValueOnce({
      canceled: false,
      assets: [{ uri: 'unsupported.heic' }],
    });
    await expect(client.captureProofPhoto()).rejects.toThrow('JPEG or PNG');
  });
  it('uploads the file with signed form fields and no API bearer, preserving the upload identity', async () => {
    const file = new NativeFile('photo.jpg');
    apiRequest.mockResolvedValue({
      uploadId: 'upload-id',
      expiresAt: '2026-11-24T15:05:00Z',
      url: 'https://storage.example.test',
      fields: { key: 'private-key', policy: 'signed-policy' },
    });
    storageFetch.mockResolvedValue({ ok: true });
    const { signal } = new AbortController();
    expect(
      await client.uploadProofPhoto(
        'delivery-id',
        4,
        'upload-id',
        file,
        signal,
      ),
    ).toEqual({ uploadId: 'upload-id', expiresAt: '2026-11-24T15:05:00Z' });
    expect(apiRequest).toHaveBeenCalledWith(
      '/deliveries/delivery-id/pod-uploads',
      {
        method: 'POST',
        signal,
        json: {
          uploadId: 'upload-id',
          expectedVersion: 4,
          contentType: 'image/jpeg',
        },
      },
    );
    const [url, options] = storageFetch.mock.calls[0] as [
      string,
      {
        method: string;
        body: FormData;
        headers?: unknown;
        signal: AbortSignal;
      },
    ];
    expect(url).toBe('https://storage.example.test');
    expect(options.headers).toBeUndefined();
    expect(options.signal).toBe(signal);
    expect(options.body.get('policy')).toBe('signed-policy');
    expect(options.body.get('file')).toBeInstanceOf(Blob);
    storageFetch.mockResolvedValueOnce({ ok: false });
    await expect(
      client.uploadProofPhoto('delivery-id', 4, 'upload-id', file),
    ).rejects.toThrow('could not be uploaded');
  });
});
