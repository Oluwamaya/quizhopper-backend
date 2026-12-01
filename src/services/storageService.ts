import { v2 as cloudinary } from 'cloudinary';
import { env } from '../config/env';

const cloudName = (env.CLOUDINARY_CLOUD_NAME || '').trim();
const apiKey = (env.CLOUDINARY_API_KEY || '').trim();
const apiSecret = (env.CLOUDINARY_API_SECRET || '').trim();

const isConfigured = Boolean(cloudName && apiKey && apiSecret);

if (isConfigured) {
  cloudinary.config({
    cloud_name: cloudName,
    api_key: apiKey,
    api_secret: apiSecret,
    secure: true
  });
} else {
  console.warn('WARNING: Cloudinary storage is not configured — file uploads will return 503 until CLOUDINARY_* env vars are set.');
}

export const isStorageConfigured = (): boolean => isConfigured;

export type StorageResourceType = 'image' | 'raw';

const streamBufferToCloudinary = (
  publicId: string,
  buffer: Buffer,
  resourceType: StorageResourceType
): Promise<string> =>
  new Promise((resolve, reject) => {
    const uploadStream = cloudinary.uploader.upload_stream(
      {
        public_id: publicId,
        resource_type: resourceType,
        overwrite: true,
        timeout: 45000
      },
      (err, result) => {
        if (err || !result?.secure_url) {
          return reject(err || new Error('Upload completed without a delivery URL'));
        }
        return resolve(result.secure_url);
      }
    );

    uploadStream.on('error', reject);
    uploadStream.end(buffer);
  });

// Uploads a binary buffer directly to Cloudinary via `upload_stream` (no
// double-base64 data URI inflation). Images use Cloudinary's `image` pipeline
// with a safe `raw` fallback if an unusual image encoding fails decoding;
// documents (PDF, DOC, DOCX) always use `raw` with their file extension kept
// in `publicId` so download links retain the right filename/extension.
export const uploadToStorage = async (
  publicId: string,
  buffer: Buffer,
  _contentType: string,
  resourceType: StorageResourceType = 'image',
  rawFallbackPublicId?: string
): Promise<string> => {
  if (!isConfigured) {
    throw new Error('Cloudinary storage is not configured');
  }

  try {
    return await streamBufferToCloudinary(publicId, buffer, resourceType);
  } catch (err: any) {
    // If Cloudinary's image decoder rejects an exotic image format (e.g. CMYK / HEIC-renamed .jpg),
    // retry cleanly as a raw file rather than failing with a 500 error.
    if (resourceType === 'image' && rawFallbackPublicId && err?.http_code === 400) {
      return await streamBufferToCloudinary(rawFallbackPublicId, buffer, 'raw');
    }
    throw err;
  }
};
