import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { S3Client, PutObjectCommand } from '@aws-sdk/client-s3';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, PutCommand } from '@aws-sdk/lib-dynamodb';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { randomUUID } from 'crypto';
import { logger }     from '../shared/logger';
import { requireEnv, optionalEnv } from '../shared/env';
import { ValidationError, serializeError } from '../shared/errors';

const REGION       = requireEnv('REGION');
const BUCKET_NAME  = requireEnv('BUCKET_NAME');
const TABLE_NAME   = requireEnv('TABLE_NAME');
const UPLOAD_EXPIRY = parseInt(optionalEnv('UPLOAD_EXPIRY', '900'), 10);

const s3  = new S3Client({ region: REGION });
const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({ region: REGION }));

const ALLOWED_CONTENT_TYPES = new Set([
  'application/pdf', 'image/png', 'image/jpeg', 'image/tiff',
]);
const MAX_FILE_SIZE_BYTES = 50 * 1024 * 1024; // 50 MB

interface UploadRequest {
  filename:    string;
  contentType: string;
  fileSize?:   number;
}

/**
 * Presigned URL Lambda
 *
 * POST /documents/upload-url → { documentId, uploadUrl, expiresAt }
 *
 * Production fixes applied:
 *   - requireEnv() fails fast at cold start (no silent undefined at runtime)
 *   - ValidationError thrown for bad input (not generic 400 strings)
 *   - Raw error never leaked to API client — serializeError strips stack traces
 *   - Structured JSON logging throughout
 *   - Top-level try/catch with safe error response
 */
export const handler = async (event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> => {
  const start = Date.now();

  try {
    const userId = event.requestContext.authorizer?.claims?.sub;
    if (!userId) return errorResponse(401, 'Unauthorized');

    if (!event.body) return errorResponse(400, 'Request body required');

    let body: UploadRequest;
    try {
      body = JSON.parse(event.body);
    } catch {
      return errorResponse(400, 'Invalid JSON body');
    }

    const { filename, contentType, fileSize } = body;

    if (!filename || typeof filename !== 'string' || filename.trim().length === 0) {
      throw new ValidationError('filename is required and must be a non-empty string');
    }
    if (!contentType || !ALLOWED_CONTENT_TYPES.has(contentType)) {
      throw new ValidationError(
        `contentType must be one of: ${[...ALLOWED_CONTENT_TYPES].join(', ')}`,
      );
    }
    if (fileSize !== undefined && fileSize > MAX_FILE_SIZE_BYTES) {
      throw new ValidationError(`File size exceeds ${MAX_FILE_SIZE_BYTES / 1024 / 1024} MB limit`);
    }

    const safeFilename = filename.replace(/[^a-zA-Z0-9._\-\s]/g, '_').slice(0, 200).trim();
    const documentId   = randomUUID();
    const timestamp    = new Date().toISOString();
    const s3Key        = `uploads/${userId}/${documentId}/${safeFilename}`;

    const uploadUrl = await getSignedUrl(
      s3,
      new PutObjectCommand({
        Bucket:      BUCKET_NAME,
        Key:         s3Key,
        ContentType: contentType,
        Metadata: {
          'document-id':       documentId,
          'user-id':           userId,
          'original-filename': safeFilename,
        },
      }),
      { expiresIn: UPLOAD_EXPIRY },
    );

    // Write PENDING record before returning URL.
    // If the upload never happens, PENDING records can be cleaned up by a TTL attribute.
    await ddb.send(new PutCommand({
      TableName: TABLE_NAME,
      Item: {
        documentId,
        userId,
        status:           'PENDING',
        filename:         safeFilename,
        originalFilename: filename,
        contentType,
        s3Key,
        bucketName:       BUCKET_NAME,
        createdAt:        timestamp,
        updatedAt:        timestamp,
        fileSize:         fileSize ?? null,
        processingStages: [],
      },
      ConditionExpression: 'attribute_not_exists(documentId)',
    }));

    logger.info('PresignedUrl: generated', {
      documentId, userId, s3Key, contentType, durationMs: Date.now() - start,
    });

    return {
      statusCode: 200,
      headers:    corsHeaders(),
      body: JSON.stringify({
        documentId,
        uploadUrl,
        s3Key,
        expiresIn: UPLOAD_EXPIRY,
        expiresAt: new Date(Date.now() + UPLOAD_EXPIRY * 1000).toISOString(),
      }),
    };

  } catch (err) {
    if (err instanceof ValidationError) {
      return errorResponse(400, err.message);
    }
    // Never leak internal error detail to the client
    logger.error('PresignedUrl: unhandled error', { ...serializeError(err), durationMs: Date.now() - start });
    return errorResponse(500, 'Internal server error');
  }
};

function errorResponse(statusCode: number, message: string): APIGatewayProxyResult {
  return { statusCode, headers: corsHeaders(), body: JSON.stringify({ error: message }) };
}

function corsHeaders(): Record<string, string> {
  return {
    'Content-Type':                 'application/json',
    'Access-Control-Allow-Origin':  '*',
    'Access-Control-Allow-Headers': 'Content-Type,Authorization',
    'X-Content-Type-Options':       'nosniff',
  };
}
