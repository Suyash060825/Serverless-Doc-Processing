import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, UpdateCommand, BatchWriteCommand } from '@aws-sdk/lib-dynamodb';
import { logger }          from '../shared/logger';
import { requireEnv }      from '../shared/env';
import { StateConflictError, serializeError } from '../shared/errors';

const REGION            = requireEnv('REGION');
const TABLE_NAME        = requireEnv('TABLE_NAME');
const ENTITY_INDEX_TABLE = requireEnv('ENTITY_INDEX_TABLE');

// DynamoDB BatchWrite limit: 25 items per call
const DYNAMO_BATCH_SIZE = 25;

const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({ region: REGION }));

interface Entity   { text: string; type: string; score: number }
interface Table    { rows: string[][] }
interface ExtractResult {
  rawText: string; pageCount: number; wordCount: number;
  tables: Table[]; jobId: string; language: string;
}
interface AnalyseResult {
  entities: Entity[]; keyPhrases: string[]; sentiment: string;
  language: string; entityCount: number;
}
interface TagInput {
  documentId: string; userId: string; s3Key: string; filename: string;
  extractResult: ExtractResult; analyseResult: AnalyseResult;
}
interface TagResult {
  documentId: string; processedAt: string; tagCount: number; category: string;
}

/**
 * Tag Lambda — State 3
 *
 * Merges Textract + Comprehend results into one enriched DynamoDB record.
 * Uses a conditional write (status = PROCESSING) for idempotency.
 *
 * Production fixes applied:
 *   - Single ExpressionAttributeNames object (fixed silent duplicate-key overwrite bug)
 *   - ConditionExpression value ':processing' in ExpressionAttributeValues (not Names)
 *   - ConditionalCheckFailedException caught and handled gracefully (idempotent retry)
 *   - Structured JSON logging
 *   - Top-level try/catch with typed error
 */
export const handler = async (input: TagInput): Promise<TagResult> => {
  const { documentId, userId, filename, extractResult, analyseResult } = input;
  const start = Date.now();

  try {
    logger.info('Tag: starting', { documentId, entityCount: analyseResult.entityCount });

    const processedAt = new Date().toISOString();

    const rawTags = [
      ...analyseResult.entities.map(e => `${e.type}:${e.text}`),
      ...analyseResult.keyPhrases.map(p => p.toLowerCase().trim()),
      `SENTIMENT:${analyseResult.sentiment}`,
      `LANG:${analyseResult.language}`,
    ];
    const uniqueTags = [...new Set(rawTags)].slice(0, 100);

    const entitiesByType: Record<string, string[]> = {};
    for (const e of analyseResult.entities) {
      if (!entitiesByType[e.type]) entitiesByType[e.type] = [];
      if (!entitiesByType[e.type].includes(e.text)) entitiesByType[e.type].push(e.text);
    }

    const category = categoriseDocument(filename, analyseResult.entities, analyseResult.keyPhrases);

    try {
      // FIX: One ExpressionAttributeNames object only — no duplicate '#status' key.
      // FIX: ConditionExpression value goes in ExpressionAttributeValues.
      await ddb.send(new UpdateCommand({
        TableName: TABLE_NAME,
        Key:       { documentId, userId },
        UpdateExpression: `
          SET #status        = :processed,
              updatedAt      = :now,
              processedAt    = :processedAt,
              pageCount      = :pageCount,
              wordCount      = :wordCount,
              tableCount     = :tableCount,
              textractJobId  = :jobId,
              entities       = :entities,
              entitiesByType = :entitiesByType,
              keyPhrases     = :keyPhrases,
              sentiment      = :sentiment,
              #lang          = :language,
              tags           = :tags,
              category       = :category
        `,
        ExpressionAttributeNames: {
          '#status': 'status',
          '#lang':   'language',
        },
        ExpressionAttributeValues: {
          ':processed':     'PROCESSED',
          ':processing':    'PROCESSING',
          ':now':           processedAt,
          ':processedAt':   processedAt,
          ':pageCount':     extractResult.pageCount,
          ':wordCount':     extractResult.wordCount,
          ':tableCount':    extractResult.tables.length,
          ':jobId':         extractResult.jobId,
          ':entities':      analyseResult.entities,
          ':entitiesByType': entitiesByType,
          ':keyPhrases':    analyseResult.keyPhrases,
          ':sentiment':     analyseResult.sentiment,
          ':language':      analyseResult.language,
          ':tags':          uniqueTags,
          ':category':      category,
        },
        ConditionExpression: '#status = :processing',
      }));
    } catch (err: unknown) {
      if ((err as { name?: string }).name === 'ConditionalCheckFailedException') {
        // Document is already PROCESSED (e.g. Step Functions retry after transient error).
        // This is safe to ignore — the data was already written correctly.
        logger.warn('Tag: skipping — document already PROCESSED', { documentId });
        throw new StateConflictError(`Document ${documentId} is not in PROCESSING state — skipping tag`);
      }
      throw err;
    }

    // ── Write entity index rows ──────────────────────────────────────────────
    // One item per entity. Written in parallel batches of 25 (DynamoDB limit).
    // Each item: { entityKey: "TYPE#value", documentId, userId, createdAt, score, ttl }
    // TTL = 90 days — auto-expires if document is deleted.
    await writeEntityIndex(documentId, userId, analyseResult.entities, processedAt);

    logger.info('Tag: complete', {
      documentId, category, tagCount: uniqueTags.length,
      entityIndexCount: analyseResult.entities.length,
      durationMs: Date.now() - start,
    });

    return { documentId, processedAt, tagCount: uniqueTags.length, category };

  } catch (err) {
    if (!(err instanceof StateConflictError)) {
      logger.error('Tag: failed', { documentId, ...serializeError(err), durationMs: Date.now() - start });
    }
    throw err;
  }
};

// ── Entity index writer ──────────────────────────────────────────────────────

async function writeEntityIndex(
  documentId: string,
  userId:     string,
  entities:   Entity[],
  createdAt:  string,
): Promise<void> {
  if (entities.length === 0) return;

  const ttl = Math.floor(Date.now() / 1000) + 90 * 24 * 3600; // 90-day TTL

  const writeRequests = entities.map(e => ({
    PutRequest: {
      Item: {
        entityKey:   `${e.type}#${e.text}`,   // Overloaded composite key
        documentId,
        userId,
        entityType:  e.type,
        entityValue: e.text,
        score:       e.score,
        createdAt,
        ttl,
      },
    },
  }));

  // BatchWrite in chunks of 25
  for (let i = 0; i < writeRequests.length; i += DYNAMO_BATCH_SIZE) {
    const chunk = writeRequests.slice(i, i + DYNAMO_BATCH_SIZE);
    const result = await ddb.send(new BatchWriteCommand({
      RequestItems: { [ENTITY_INDEX_TABLE]: chunk },
    }));

    // Handle unprocessed items (throttling) with simple retry
    let unprocessed = result.UnprocessedItems?.[ENTITY_INDEX_TABLE];
    let retries = 0;
    while (unprocessed && unprocessed.length > 0 && retries < 3) {
      await new Promise(r => setTimeout(r, 200 * Math.pow(2, retries)));
      const retry = await ddb.send(new BatchWriteCommand({
        RequestItems: { [ENTITY_INDEX_TABLE]: unprocessed },
      }));
      unprocessed = retry.UnprocessedItems?.[ENTITY_INDEX_TABLE];
      retries++;
    }
  }
}

function categoriseDocument(filename: string, entities: Entity[], keyPhrases: string[]): string {
  const name    = filename.toLowerCase();
  const phrases = keyPhrases.map(p => p.toLowerCase()).join(' ');
  if (name.includes('invoice')  || phrases.includes('invoice')  || phrases.includes('payment due'))  return 'INVOICE';
  if (name.includes('contract') || phrases.includes('agreement')|| phrases.includes('terms and conditions')) return 'CONTRACT';
  if (name.includes('resume')   || name.includes('cv')          || phrases.includes('work experience'))      return 'RESUME';
  if (name.includes('report')   || phrases.includes('quarterly')|| phrases.includes('annual report'))        return 'REPORT';
  if (phrases.includes('receipt')|| phrases.includes('total amount')) return 'RECEIPT';
  return 'GENERAL';
}
