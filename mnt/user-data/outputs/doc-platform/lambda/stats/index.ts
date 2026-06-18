import { APIGatewayProxyEvent, APIGatewayProxyResult } from 'aws-lambda';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import {
  DynamoDBDocumentClient,
  QueryCommand,
  ScanCommand,
} from '@aws-sdk/lib-dynamodb';
import { logger }     from '../shared/logger';
import { requireEnv } from '../shared/env';
import { serializeError } from '../shared/errors';

const REGION         = requireEnv('REGION');
const METADATA_TABLE = requireEnv('METADATA_TABLE');

const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({ region: REGION }));

const STATUSES = ['PENDING', 'QUEUED', 'PROCESSING', 'PROCESSED', 'FAILED'] as const;
const CATEGORIES = ['INVOICE', 'CONTRACT', 'RESUME', 'REPORT', 'RECEIPT', 'GENERAL'] as const;

/**
 * Stats Lambda — GET /documents/stats
 *
 * Returns platform analytics for the authenticated user:
 *
 *   {
 *     summary: {
 *       total: 47,
 *       byStatus:   { PROCESSED: 43, PENDING: 2, FAILED: 2 },
 *       byCategory: { INVOICE: 20, CONTRACT: 15, ... },
 *       bySentiment:{ POSITIVE: 12, NEGATIVE: 3, NEUTRAL: 28 }
 *     },
 *     processing: {
 *       avgProcessingTimeMs: 8432,
 *       p95ProcessingTimeMs: 14200,
 *       successRate: 91.5         // percentage
 *     },
 *     content: {
 *       totalPages:    312,
 *       totalWords:    84021,
 *       avgPagesPerDoc: 7.2,
 *       topEntities: [
 *         { type: "PERSON", value: "John Smith", count: 8 },
 *         ...
 *       ]
 *     },
 *     recentActivity: [
 *       { date: "2024-03-15", count: 5 },
 *       ...   // last 7 days
 *     ]
 *   }
 *
 * Implementation: queries GSI-2 UserDateIndex for all user documents,
 * then computes stats in-memory. Efficient at typical user scale (< 1000 docs).
 * For enterprise scale, use DynamoDB Streams → Lambda → pre-aggregated stats table.
 */
export const handler = async (
  event: APIGatewayProxyEvent,
): Promise<APIGatewayProxyResult> => {
  const start = Date.now();

  try {
    const userId = event.requestContext.authorizer?.claims?.sub;
    if (!userId) return errorResponse(401, 'Unauthorized');

    // Fetch all documents for this user (processed + failed — exclude PENDING/QUEUED for stats)
    const documents = await fetchAllUserDocuments(userId);

    if (documents.length === 0) {
      return okResponse(emptyStats());
    }

    // ── Compute stats in-memory ───────────────────────────────────────────────
    const byStatus:    Record<string, number> = {};
    const byCategory:  Record<string, number> = {};
    const bySentiment: Record<string, number> = {};
    const entityCounts: Record<string, number> = {}; // "TYPE#value" → count

    let totalPages    = 0;
    let totalWords    = 0;
    let processedDocs = 0;
    let failedDocs    = 0;
    const processingTimes: number[] = [];
    const activityByDate: Record<string, number> = {};

    // Last 7 days for activity
    const now = new Date();
    for (let d = 0; d < 7; d++) {
      const date = new Date(now);
      date.setDate(date.getDate() - d);
      activityByDate[date.toISOString().slice(0, 10)] = 0;
    }

    for (const doc of documents) {
      const status    = (doc['status']   as string) ?? 'UNKNOWN';
      const category  = (doc['category'] as string) ?? 'GENERAL';
      const sentiment = (doc['sentiment'] as string) ?? 'NEUTRAL';
      const createdAt = (doc['createdAt'] as string) ?? '';

      // Status counts
      byStatus[status]    = (byStatus[status]    ?? 0) + 1;
      byCategory[category] = (byCategory[category] ?? 0) + 1;

      if (status === 'PROCESSED') {
        processedDocs++;
        bySentiment[sentiment] = (bySentiment[sentiment] ?? 0) + 1;

        // Content metrics
        totalPages += (doc['pageCount'] as number) ?? 0;
        totalWords += (doc['wordCount'] as number) ?? 0;

        // Processing time (createdAt → processedAt)
        const processedAt = doc['processedAt'] as string | undefined;
        if (processedAt && createdAt) {
          const ms = new Date(processedAt).getTime() - new Date(createdAt).getTime();
          if (ms > 0) processingTimes.push(ms);
        }

        // Entity frequency
        const entitiesByType = doc['entitiesByType'] as Record<string, string[]> | undefined;
        if (entitiesByType) {
          for (const [type, values] of Object.entries(entitiesByType)) {
            for (const value of values) {
              const key = `${type}#${value}`;
              entityCounts[key] = (entityCounts[key] ?? 0) + 1;
            }
          }
        }
      }

      if (status === 'FAILED') failedDocs++;

      // Recent activity
      const dateKey = createdAt.slice(0, 10);
      if (dateKey in activityByDate) {
        activityByDate[dateKey] = (activityByDate[dateKey] ?? 0) + 1;
      }
    }

    // Processing time percentiles
    processingTimes.sort((a, b) => a - b);
    const avgProcessingTimeMs = processingTimes.length
      ? Math.round(processingTimes.reduce((s, t) => s + t, 0) / processingTimes.length)
      : 0;
    const p95Index = Math.floor(processingTimes.length * 0.95);
    const p95ProcessingTimeMs = processingTimes[p95Index] ?? 0;

    // Top entities (top 10 by frequency)
    const topEntities = Object.entries(entityCounts)
      .sort(([, a], [, b]) => b - a)
      .slice(0, 10)
      .map(([key, count]) => {
        const [type, ...valueParts] = key.split('#');
        return { type, value: valueParts.join('#'), count };
      });

    // Success rate
    const attempted = processedDocs + failedDocs;
    const successRate = attempted > 0
      ? parseFloat(((processedDocs / attempted) * 100).toFixed(1))
      : 100;

    // Recent activity sorted newest first
    const recentActivity = Object.entries(activityByDate)
      .sort(([a], [b]) => b.localeCompare(a))
      .map(([date, count]) => ({ date, count }));

    const stats = {
      summary: {
        total:       documents.length,
        byStatus,
        byCategory,
        bySentiment,
      },
      processing: {
        avgProcessingTimeMs,
        p95ProcessingTimeMs,
        successRate,
        totalProcessed: processedDocs,
        totalFailed:    failedDocs,
      },
      content: {
        totalPages,
        totalWords,
        avgPagesPerDoc: processedDocs > 0
          ? parseFloat((totalPages / processedDocs).toFixed(1))
          : 0,
        avgWordsPerDoc: processedDocs > 0
          ? Math.round(totalWords / processedDocs)
          : 0,
        topEntities,
      },
      recentActivity,
      generatedAt: new Date().toISOString(),
    };

    logger.info('Stats: computed', {
      userId,
      totalDocs: documents.length,
      durationMs: Date.now() - start,
    });

    return okResponse(stats);

  } catch (err) {
    logger.error('Stats: unhandled error', { ...serializeError(err), durationMs: Date.now() - start });
    return errorResponse(500, 'Internal server error');
  }
};

// ── Helpers ───────────────────────────────────────────────────────────────────

async function fetchAllUserDocuments(userId: string): Promise<Record<string, unknown>[]> {
  const documents: Record<string, unknown>[] = [];
  let lastKey: Record<string, unknown> | undefined;

  do {
    const result = await ddb.send(new QueryCommand({
      TableName:                 METADATA_TABLE,
      IndexName:                 'UserDateIndex',
      KeyConditionExpression:    'userId = :uid',
      ExpressionAttributeValues: { ':uid': userId },
      // Project only fields needed for stats — reduce read cost
      ProjectionExpression: [
        'documentId', '#status', 'category', 'sentiment',
        'createdAt', 'processedAt', 'pageCount', 'wordCount', 'entitiesByType',
      ].join(', '),
      ExpressionAttributeNames: { '#status': 'status' },
      ScanIndexForward: false,
      ExclusiveStartKey: lastKey,
    }));

    documents.push(...((result.Items ?? []) as Record<string, unknown>[]));
    lastKey = result.LastEvaluatedKey as Record<string, unknown> | undefined;

    // Safety cap: don't process more than 10,000 docs in one Lambda invocation
    if (documents.length >= 10_000) break;

  } while (lastKey);

  return documents;
}

function emptyStats() {
  return {
    summary:    { total: 0, byStatus: {}, byCategory: {}, bySentiment: {} },
    processing: { avgProcessingTimeMs: 0, p95ProcessingTimeMs: 0, successRate: 100, totalProcessed: 0, totalFailed: 0 },
    content:    { totalPages: 0, totalWords: 0, avgPagesPerDoc: 0, avgWordsPerDoc: 0, topEntities: [] },
    recentActivity: [],
    generatedAt: new Date().toISOString(),
  };
}

function okResponse(data: unknown): APIGatewayProxyResult {
  return { statusCode: 200, headers: corsHeaders(), body: JSON.stringify(data) };
}

function errorResponse(code: number, msg: string): APIGatewayProxyResult {
  return { statusCode: code, headers: corsHeaders(), body: JSON.stringify({ error: msg }) };
}

function corsHeaders(): Record<string, string> {
  return {
    'Content-Type':                 'application/json',
    'Access-Control-Allow-Origin':  '*',
    'Access-Control-Allow-Headers': 'Content-Type,Authorization',
    'X-Content-Type-Options':       'nosniff',
  };
}
