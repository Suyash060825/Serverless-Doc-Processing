import {
  SQSEvent,
  SQSRecord,
  SQSBatchResponse,
  SQSBatchItemFailure,
} from 'aws-lambda';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, UpdateCommand, GetCommand } from '@aws-sdk/lib-dynamodb';
import { SFNClient, StartExecutionCommand, ExecutionAlreadyExists } from '@aws-sdk/client-sfn';

// Clients initialised once — reused across warm Lambda invocations
const ddb = DynamoDBDocumentClient.from(new DynamoDBClient({ region: process.env.REGION }));
const sfn = new SFNClient({ region: process.env.REGION });

const TABLE_NAME        = process.env.TABLE_NAME!;
const STATE_MACHINE_ARN = process.env.STATE_MACHINE_ARN!;

interface S3EventRecord {
  s3: {
    bucket: { name: string };
    object: { key: string; size: number; eTag: string };
  };
  eventTime: string;
  eventName: string;
}

/**
 * Ingest Lambda — SQS consumer
 *
 * Triggered by: S3 ObjectCreated → SQS → this Lambda
 *
 * Flow:
 *   1. Parse S3 event from SQS message body
 *   2. Update DynamoDB: PENDING → QUEUED (conditional — idempotent)
 *   3. Start Step Functions execution (name = doc-{id} — idempotent)
 *
 * Idempotency:
 *   S3 can rarely deliver the same ObjectCreated event twice.
 *   Both the DynamoDB update (ConditionExpression) and the SFN StartExecution
 *   (execution name uniqueness) are idempotent — duplicate events are safely ignored.
 *
 * FIX: ConditionalCheckFailedException is now caught explicitly and treated as
 *   a non-error (document already moved past PENDING by a prior event).
 *   Previously this exception propagated, causing 3 SQS retries → DLQ for a
 *   harmless duplicate — burning DLQ capacity and triggering false alerts.
 */
export const handler = async (event: SQSEvent): Promise<SQSBatchResponse> => {
  const batchItemFailures: SQSBatchItemFailure[] = [];

  for (const record of event.Records) {
    try {
      await processRecord(record);
    } catch (err) {
      console.error(JSON.stringify({
        msg:       'Ingest: unrecoverable error',
        messageId: record.messageId,
        error:     String(err),
      }));
      batchItemFailures.push({ itemIdentifier: record.messageId });
    }
  }

  return { batchItemFailures };
};

async function processRecord(record: SQSRecord): Promise<void> {
  const sqsBody       = JSON.parse(record.body) as { Records?: S3EventRecord[] };
  const s3Records     = sqsBody.Records ?? [];

  for (const s3Record of s3Records) {
    if (!s3Record.eventName?.startsWith('ObjectCreated')) {
      console.log(JSON.stringify({ msg: 'Ingest: skipping non-ObjectCreated', event: s3Record.eventName }));
      continue;
    }

    const s3Key    = decodeURIComponent(s3Record.s3.object.key.replace(/\+/g, ' '));
    const fileSize = s3Record.s3.object.size;
    const eTag     = s3Record.s3.object.eTag;

    // Key format: uploads/{userId}/{documentId}/{filename}
    const keyParts = s3Key.split('/');
    if (keyParts.length < 4 || keyParts[0] !== 'uploads') {
      console.warn(JSON.stringify({ msg: 'Ingest: unexpected S3 key format — skipping', s3Key }));
      continue;
    }

    const userId     = keyParts[1];
    const documentId = keyParts[2];

    console.log(JSON.stringify({ msg: 'Ingest: processing', documentId, fileSize }));

    // Step 1: Update DynamoDB PENDING → QUEUED
    // FIX: ConditionalCheckFailedException (duplicate S3 event, status already QUEUED+)
    // is not a real error — log and continue rather than failing the message.
    try {
      await ddb.send(new UpdateCommand({
        TableName: TABLE_NAME,
        Key:       { documentId, userId },
        UpdateExpression: `
          SET #status           = :queued,
              updatedAt         = :now,
              uploadedAt        = :eventTime,
              confirmedFileSize = :fileSize,
              s3ETag            = :eTag
        `,
        ConditionExpression:      '#status = :pending',
        ExpressionAttributeNames: { '#status': 'status' },
        ExpressionAttributeValues: {
          ':queued':    'QUEUED',
          ':pending':   'PENDING',
          ':now':       new Date().toISOString(),
          ':eventTime': s3Record.eventTime,
          ':fileSize':  fileSize,
          ':eTag':      eTag,
        },
      }));
    } catch (err: unknown) {
      if ((err as { name?: string }).name === 'ConditionalCheckFailedException') {
        // Duplicate S3 event — document already progressed past PENDING.
        // This is expected and harmless; do not re-queue or fail.
        console.log(JSON.stringify({
          msg: 'Ingest: duplicate S3 event — document already past PENDING, skipping',
          documentId,
        }));
        continue;
      }
      throw err; // Real error — propagate so SQS retries the message
    }

    // Step 2: Fetch full record for pipeline context
    const result = await ddb.send(new GetCommand({
      TableName: TABLE_NAME,
      Key:       { documentId, userId },
    }));

    if (!result.Item) {
      // Should not happen (we just wrote it), but guard defensively
      console.error(JSON.stringify({ msg: 'Ingest: DynamoDB record missing after update', documentId }));
      throw new Error(`DynamoDB record not found: documentId=${documentId}`);
    }

    // Step 3: Start Step Functions execution
    // Execution name = 'doc-{documentId}' is unique per document — if S3
    // fires a second event, StartExecution throws ExecutionAlreadyExists
    // which we catch and safely ignore (idempotent).
    if (STATE_MACHINE_ARN) {
      try {
        await sfn.send(new StartExecutionCommand({
          stateMachineArn: STATE_MACHINE_ARN,
          name:            `doc-${documentId}`,
          input: JSON.stringify({
            documentId,
            userId,
            s3Key,
            bucketName:  result.Item['bucketName'],
            filename:    result.Item['filename'],
            contentType: result.Item['contentType'],
            fileSize,
          }),
        }));

        console.log(JSON.stringify({ msg: 'Ingest: Step Functions started', documentId }));

      } catch (err: unknown) {
        // ExecutionAlreadyExists = idempotent duplicate — not an error
        if (err instanceof ExecutionAlreadyExists) {
          console.log(JSON.stringify({
            msg: 'Ingest: Step Functions execution already exists — skipping',
            documentId,
          }));
        } else {
          throw err;
        }
      }
    } else {
      console.warn(JSON.stringify({ msg: 'Ingest: STATE_MACHINE_ARN not set — skipping SFN trigger', documentId }));
    }
  }
}
