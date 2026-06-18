import * as cdk from 'aws-cdk-lib';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as kms from 'aws-cdk-lib/aws-kms';
import * as s3n from 'aws-cdk-lib/aws-s3-notifications';
import { Construct } from 'constructs';

export class StorageStack extends cdk.Stack {
  public readonly documentBucket:   s3.Bucket;
  public readonly accessLogBucket:  s3.Bucket;
  public readonly documentQueue:    sqs.Queue;
  public readonly deadLetterQueue:  sqs.Queue;
  public readonly metadataTable:    dynamodb.Table;
  public readonly entityIndexTable: dynamodb.Table;
  public readonly encryptionKey:    kms.Key;

  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    // ── 1. KMS CMK ────────────────────────────────────────────────────────────
    this.encryptionKey = new kms.Key(this, 'DocPlatformKey', {
      alias:             'alias/doc-platform',
      description:       'CMK for DocPlatform — S3, SQS, DynamoDB',
      enableKeyRotation: true,
      removalPolicy:     cdk.RemovalPolicy.RETAIN, // FIX: RETAIN so destroy doesn't orphan encrypted data
    });

    // ── 2. S3 Server Access Log Bucket ────────────────────────────────────────
    // FIX ADDED: production S3 buckets must have server access logging enabled
    // for compliance (SOC 2, PCI-DSS, HIPAA all require request-level audit logs).
    // Access log bucket intentionally uses S3-managed encryption (simpler for logs).
    this.accessLogBucket = new s3.Bucket(this, 'AccessLogBucket', {
      bucketName:        `doc-platform-access-logs-${this.account}-${this.region}`,
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      enforceSSL:        true,
      encryption:        s3.BucketEncryption.S3_MANAGED,
      lifecycleRules: [{
        id:         'expire-logs',
        enabled:    true,
        expiration: cdk.Duration.days(90),
      }],
      removalPolicy: cdk.RemovalPolicy.RETAIN,
    });

    // ── 3. Dead Letter Queue ──────────────────────────────────────────────────
    this.deadLetterQueue = new sqs.Queue(this, 'DocumentDLQ', {
      queueName:           'doc-platform-dlq',
      encryptionMasterKey: this.encryptionKey,
      retentionPeriod:     cdk.Duration.days(14),
      visibilityTimeout:   cdk.Duration.seconds(30),
    });

    // ── 4. Main Processing Queue ──────────────────────────────────────────────
    // visibilityTimeout >= 6× Lambda timeout (30 s × 6 = 3 min minimum).
    // Set to 5 min to accommodate Textract async polling in Week 2.
    this.documentQueue = new sqs.Queue(this, 'DocumentQueue', {
      queueName:           'doc-platform-queue',
      encryptionMasterKey: this.encryptionKey,
      visibilityTimeout:   cdk.Duration.minutes(5),
      retentionPeriod:     cdk.Duration.days(4),
      deadLetterQueue: {
        queue:           this.deadLetterQueue,
        maxReceiveCount: 3,
      },
    });

    // ── 5. Document Bucket ────────────────────────────────────────────────────
    this.documentBucket = new s3.Bucket(this, 'DocumentBucket', {
      bucketName:        `doc-platform-documents-${this.account}-${this.region}`,
      versioned:         true,
      encryption:        s3.BucketEncryption.KMS,
      encryptionKey:     this.encryptionKey,
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      enforceSSL:        true,
      removalPolicy:     cdk.RemovalPolicy.RETAIN,
      autoDeleteObjects: false,

      // FIX ADDED: server access logging to dedicated log bucket
      serverAccessLogsBucket: this.accessLogBucket,
      serverAccessLogsPrefix: 'document-bucket/',

      lifecycleRules: [
        {
          id:      'cost-tiering',
          enabled: true,
          transitions: [
            { storageClass: s3.StorageClass.INFREQUENT_ACCESS,         transitionAfter: cdk.Duration.days(30) },
            { storageClass: s3.StorageClass.GLACIER_INSTANT_RETRIEVAL, transitionAfter: cdk.Duration.days(90) },
          ],
          noncurrentVersionExpiration: cdk.Duration.days(30),
        },
      ],

      cors: [{
        allowedMethods: [s3.HttpMethods.PUT, s3.HttpMethods.POST],
        allowedOrigins: ['*'],
        allowedHeaders: ['*'],
        maxAge:         3000,
      }],
    });

    const sqsDest = new s3n.SqsDestination(this.documentQueue);
    for (const suffix of ['.pdf', '.png', '.jpg', '.jpeg', '.tiff']) {
      this.documentBucket.addEventNotification(s3.EventType.OBJECT_CREATED, sqsDest, { suffix });
    }

    // ── 6. DynamoDB Metadata Table ────────────────────────────────────────────
    this.metadataTable = new dynamodb.Table(this, 'MetadataTable', {
      tableName:    'doc-platform-metadata',
      partitionKey: { name: 'documentId', type: dynamodb.AttributeType.STRING },
      sortKey:      { name: 'userId',     type: dynamodb.AttributeType.STRING },
      billingMode:  dynamodb.BillingMode.PAY_PER_REQUEST,
      encryption:   dynamodb.TableEncryption.CUSTOMER_MANAGED,
      encryptionKey: this.encryptionKey,
      stream:       dynamodb.StreamViewType.NEW_AND_OLD_IMAGES,
      pointInTimeRecovery: true,
      // FIX ADDED: deletion protection prevents accidental cdk destroy from wiping data
      deletionProtection: true,
      removalPolicy: cdk.RemovalPolicy.RETAIN,
    });

    this.metadataTable.addGlobalSecondaryIndex({
      indexName:      'StatusIndex',
      partitionKey:   { name: 'status',    type: dynamodb.AttributeType.STRING },
      sortKey:        { name: 'createdAt', type: dynamodb.AttributeType.STRING },
      projectionType: dynamodb.ProjectionType.ALL,
    });

    this.metadataTable.addGlobalSecondaryIndex({
      indexName:      'UserDateIndex',
      partitionKey:   { name: 'userId',    type: dynamodb.AttributeType.STRING },
      sortKey:        { name: 'createdAt', type: dynamodb.AttributeType.STRING },
      projectionType: dynamodb.ProjectionType.ALL,
    });

    // GSI-3 — CategoryDateIndex
    this.metadataTable.addGlobalSecondaryIndex({
      indexName:      'CategoryDateIndex',
      partitionKey:   { name: 'category',  type: dynamodb.AttributeType.STRING },
      sortKey:        { name: 'createdAt', type: dynamodb.AttributeType.STRING },
      projectionType: dynamodb.ProjectionType.INCLUDE,
      nonKeyAttributes: ['documentId', 'userId', 'filename', 'status', 'pageCount'],
    });

    // ── 7. Entity Index Table ─────────────────────────────────────────────────
    // One item per detected entity per document. Separate from the metadata table
    // to avoid the 400 KB per-item limit on documents with many entities.
    //
    // PK: entityKey = "TYPE#value" (e.g. "PERSON#John Smith")
    // SK: documentId
    // GSI-4 EntitySearchIndex: PK=entityKey, SK=createdAt
    this.entityIndexTable = new dynamodb.Table(this, 'EntityIndexTable', {
      tableName:    'doc-platform-entity-index',
      partitionKey: { name: 'entityKey',  type: dynamodb.AttributeType.STRING },
      sortKey:      { name: 'documentId', type: dynamodb.AttributeType.STRING },
      billingMode:  dynamodb.BillingMode.PAY_PER_REQUEST,
      encryption:   dynamodb.TableEncryption.CUSTOMER_MANAGED,
      encryptionKey: this.encryptionKey,
      timeToLiveAttribute: 'ttl',
      pointInTimeRecovery: true,
      deletionProtection:  true,
      removalPolicy: cdk.RemovalPolicy.RETAIN,
    });

    this.entityIndexTable.addGlobalSecondaryIndex({
      indexName:        'EntitySearchIndex',
      partitionKey:     { name: 'entityKey',  type: dynamodb.AttributeType.STRING },
      sortKey:          { name: 'createdAt',  type: dynamodb.AttributeType.STRING },
      projectionType:   dynamodb.ProjectionType.INCLUDE,
      nonKeyAttributes: ['documentId', 'userId', 'entityType', 'entityValue', 'score'],
    });

    // ── 8. Outputs ────────────────────────────────────────────────────────────
    new cdk.CfnOutput(this, 'BucketName',       { value: this.documentBucket.bucketName,   exportName: 'DocPlatform-BucketName' });
    new cdk.CfnOutput(this, 'QueueUrl',         { value: this.documentQueue.queueUrl,      exportName: 'DocPlatform-QueueUrl' });
    new cdk.CfnOutput(this, 'DLQUrl',           { value: this.deadLetterQueue.queueUrl,    exportName: 'DocPlatform-DLQUrl' });
    new cdk.CfnOutput(this, 'MetadataTable',    { value: this.metadataTable.tableName,     exportName: 'DocPlatform-MetadataTable' });
    new cdk.CfnOutput(this, 'EntityIndexTable', { value: this.entityIndexTable.tableName,  exportName: 'DocPlatform-EntityIndexTable' });
    new cdk.CfnOutput(this, 'KmsKeyArn',        { value: this.encryptionKey.keyArn,        exportName: 'DocPlatform-KmsKeyArn' });
    new cdk.CfnOutput(this, 'AccessLogBucket',  { value: this.accessLogBucket.bucketName });
  }
}
