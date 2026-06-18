import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, QueryCommand, GetCommand } from '@aws-sdk/lib-dynamodb';
import { logger }     from '../shared/logger';
import { requireEnv } from '../shared/env';
import { serializeError } from '../shared/errors';

const REGION     = requireEnv('REGION');
const TABLE_NAME = requireEnv('TABLE_NAME');

const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({ region: REGION }));

const VALID_STATUSES = new Set(['PENDING', 'QUEUED', 'PROCESSING', 'PROCESSED', 'FAILED']);
const MAX_PAGE_SIZE  = 100;
const DEFAULT_LIMIT  = 20;

/**
 * List/Get Documents Lambda
 *
 * GET /documents             → paginated list via UserDateIndex GSI
 * GET /documents/{documentId} → single item fetch
 *
 * Production fixes applied:
 *   - Status filter validated against allowlist (prevents DynamoDB scan with arbitrary filter)
 *   - nextToken validated before decode (avoids unhandled JSON.parse exceptions)
 *   - userId ownership check on single-document fetch (prevents IDOR)
 *   - Raw errors never leaked to client
 *   - Structured JSON logging
 */
export const handler = async (event: APIGatewayProxyEvent): Promise<APIGatewayProxyResult> => {
  const start = Date.now();

  try {
    const userId     = event.requestContext.authorizer?.claims?.sub;
    const documentId = event.pathParameters?.documentId;

    if (!userId) return errorResponse(401, 'Unauthorized');

    const result = documentId
      ? await getDocument(userId, documentId)
      : await listDocuments(userId, event.queryStringParameters ?? {});

    logger.info('ListDocuments: complete', { userId, documentId, durationMs: Date.now() - start });
    return result;

  } catch (err) {
    logger.error('ListDocuments: unhandled error', { ...serializeError(err), durationMs: Date.now() - start });
    return errorResponse(500, 'Internal server error');
  }
};

async function getDocument(userId: string, documentId: string): Promise<APIGatewayProxyResult> {
  const result = await ddb.send(new GetCommand({
    TableName: TABLE_NAME,
    Key:       { documentId, userId },
  }));

  if (!result.Item) return errorResponse(404, 'Document not found');

  // IDOR check: the DynamoDB key includes userId, so a different user's
  // documentId simply won't match. Belt-and-suspenders explicit check.
  if (result.Item['userId'] !== userId) {
    logger.warn('ListDocuments: IDOR attempt blocked', { userId, documentId });
    return errorResponse(403, 'Forbidden');
  }

  return okResponse(result.Item);
}

async function listDocuments(
  userId: string,
  params: Record<string, string | undefined>,
): Promise<APIGatewayProxyResult> {
  // Validate status filter against allowlist — prevents injection via filter expression
  const status = params['status'];
  if (status && !VALID_STATUSES.has(status)) {
    return errorResponse(400, `Invalid status. Must be one of: ${[...VALID_STATUSES].join(', ')}`);
  }

  // Parse and cap limit
  const rawLimit = parseInt(params['limit'] ?? String(DEFAULT_LIMIT), 10);
  const limit    = isNaN(rawLimit) ? DEFAULT_LIMIT : Math.min(Math.max(1, rawLimit), MAX_PAGE_SIZE);

  // Decode pagination token safely
  let exclusiveStartKey: Record<string, unknown> | undefined;
  const nextToken = params['nextToken'];
  if (nextToken) {
    try {
      exclusiveStartKey = JSON.parse(Buffer.from(nextToken, 'base64url').toString('utf-8'));
    } catch {
      return errorResponse(400, 'Invalid nextToken');
    }
  }

  const result = await ddb.send(new QueryCommand({
    TableName:              TABLE_NAME,
    IndexName:              'UserDateIndex',
    KeyConditionExpression: 'userId = :uid',
    FilterExpression:       status ? '#status = :status' : undefined,
    ExpressionAttributeValues: {
      ':uid': userId,
      ...(status ? { ':status': status } : {}),
    },
    ExpressionAttributeNames: status ? { '#status': 'status' } : undefined,
    ScanIndexForward:       false, // Newest first
    Limit:                  limit,
    ExclusiveStartKey:      exclusiveStartKey,
  }));

  // base64url encoding for URL-safe pagination cursors
  const responseNextToken = result.LastEvaluatedKey
    ? Buffer.from(JSON.stringify(result.LastEvaluatedKey)).toString('base64url')
    : null;

  return okResponse({
    documents: result.Items ?? [],
    count:     result.Count ?? 0,
    nextToken: responseNextToken,
  });
}

function okResponse(data: unknown): APIGatewayProxyResult {
  return { statusCode: 200, headers: corsHeaders(), body: JSON.stringify(data) };
}

function errorResponse(code: number, message: string): APIGatewayProxyResult {
  return { statusCode: code, headers: corsHeaders(), body: JSON.stringify({ error: message }) };
}

function corsHeaders(): Record<string, string> {
  return {
    'Content-Type':                 'application/json',
    'Access-Control-Allow-Origin':  '*',
    'Access-Control-Allow-Headers': 'Content-Type,Authorization',
    'X-Content-Type-Options':       'nosniff',
  };
}
