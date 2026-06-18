import * as cdk from 'aws-cdk-lib';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as lambdaNode from 'aws-cdk-lib/aws-lambda-nodejs';
import * as lambdaEventSources from 'aws-cdk-lib/aws-lambda-event-sources';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as apigateway from 'aws-cdk-lib/aws-apigateway';
import * as cognito from 'aws-cdk-lib/aws-cognito';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as path from 'path';
import { Construct } from 'constructs';

interface SearchStackProps extends cdk.StackProps {
  metadataTable:    dynamodb.Table;
  entityIndexTable: dynamodb.Table;
  api:              apigateway.RestApi;
  userPool:         cognito.UserPool;
}

/**
 * SearchStack — Week 3
 *
 * Adds:
 *   1. DynamoDB Streams Lambda (CDC processor) — keeps entity index in sync
 *      with the metadata table. Handles INSERT/MODIFY/REMOVE events.
 *
 *   2. Stats Lambda — GET /documents/stats
 *      Computes per-user analytics: docs by status/category/sentiment,
 *      processing time percentiles, top entities, 7-day activity.
 *
 * The search Lambda (lambda/search/index.ts) and its API route are wired
 * in ApiStack. This stack handles the background processing side.
 */
export class SearchStack extends cdk.Stack {
  public readonly streamsLambda: lambda.Function;
  public readonly statsLambda:   lambda.Function;

  constructor(scope: Construct, id: string, props: SearchStackProps) {
    super(scope, id, props);

    const bundling: lambdaNode.BundlingOptions = {
      minify:          true,
      sourceMap:       true,
      sourcesContent:  false,
      target:          'node20',
      externalModules: ['@aws-sdk/*'],
    };

    const fnDefaults = {
      runtime:      lambda.Runtime.NODEJS_20_X,
      tracing:      lambda.Tracing.ACTIVE,
      logRetention: logs.RetentionDays.ONE_WEEK,
      bundling,
    };

    // ── 1. DynamoDB Streams Lambda ────────────────────────────────────────────
    // Triggered by every change to the metadata table.
    // Handles MODIFY (status → PROCESSED/FAILED) and REMOVE (document deleted).
    //
    // batchSize: 10 — process up to 10 stream records per invocation.
    //   Each record is one DynamoDB item change — batching reduces Lambda invocations.
    //
    // bisectBatchOnError: true — if batch of 10 has one bad record, Lambda splits
    //   into batches of 5, retries each half. Isolates bad records quickly.
    //
    // startingPosition: TRIM_HORIZON — process all unread stream records on deploy.
    //   For a fresh deployment this is safe. For large existing tables, use LATEST.
    //
    // maxRecordAge: 1 hour — discard records older than 1 hour (prevents processing
    //   backlog from a long Lambda outage causing a thundering herd on recovery).
    //
    // retryAttempts: 2 — after 2 failures the record is discarded (not re-queued forever).
    //   Streams errors are logged, so we can diagnose without blocking the stream.
    this.streamsLambda = new lambdaNode.NodejsFunction(this, 'StreamsFn', {
      ...fnDefaults,
      functionName: 'doc-platform-streams',
      entry:        path.join(__dirname, '../../lambda/streams/index.ts'),
      handler:      'handler',
      timeout:      cdk.Duration.minutes(2),
      memorySize:   512,
      description:  'CDC processor: keeps entity index in sync with metadata table',
      environment: {
        METADATA_TABLE:     props.metadataTable.tableName,
        ENTITY_INDEX_TABLE: props.entityIndexTable.tableName,
        REGION:             this.region,
        LOG_LEVEL:          'INFO',
      },
    });

    props.metadataTable.grantStreamRead(this.streamsLambda);
    props.metadataTable.grantReadData(this.streamsLambda);
    props.entityIndexTable.grantReadWriteData(this.streamsLambda);

    this.streamsLambda.addEventSource(
      new lambdaEventSources.DynamoEventSource(props.metadataTable, {
        startingPosition:  lambda.StartingPosition.TRIM_HORIZON,
        batchSize:         10,
        bisectBatchOnError: true,
        retryAttempts:     2,
        maxRecordAge:      cdk.Duration.hours(1),
        // parallelizationFactor: 1 — process one shard at a time to avoid
        // race conditions when writing entity index for the same document
        parallelizationFactor: 1,
      }),
    );

    // ── 2. Stats Lambda ───────────────────────────────────────────────────────
    this.statsLambda = new lambdaNode.NodejsFunction(this, 'StatsFn', {
      ...fnDefaults,
      functionName: 'doc-platform-stats',
      entry:        path.join(__dirname, '../../lambda/stats/index.ts'),
      handler:      'handler',
      timeout:      cdk.Duration.seconds(30),
      memorySize:   512,
      description:  'Per-user document platform analytics',
      environment: {
        METADATA_TABLE: props.metadataTable.tableName,
        REGION:         this.region,
        LOG_LEVEL:      'INFO',
      },
    });

    props.metadataTable.grantReadData(this.statsLambda);

    // ── 3. Wire stats route into existing API Gateway ─────────────────────────
    // Importing the existing /documents resource from ApiStack so we don't
    // recreate the API. We add the /stats sub-resource here.
    const authorizer = new apigateway.CognitoUserPoolsAuthorizer(this, 'StatsAuthorizer', {
      authorizerName:   'stats-cognito-authorizer',
      cognitoUserPools: [props.userPool],
      resultsCacheTtl:  cdk.Duration.minutes(5),
    });

    const authOptions: apigateway.MethodOptions = {
      authorizer,
      authorizationType: apigateway.AuthorizationType.COGNITO,
    };

    // Add /documents/stats to the existing API
    const documentsResource = props.api.root.getResource('documents')!;
    const statsResource = documentsResource.addResource('stats');
    statsResource.addMethod(
      'GET',
      new apigateway.LambdaIntegration(this.statsLambda, { proxy: true }),
      authOptions,
    );

    // ── 4. Outputs ────────────────────────────────────────────────────────────
    new cdk.CfnOutput(this, 'StreamsFnName', { value: this.streamsLambda.functionName });
    new cdk.CfnOutput(this, 'StatsFnName',   { value: this.statsLambda.functionName });
    new cdk.CfnOutput(this, 'StatsApiUrl',   {
      value: `${props.api.url}documents/stats`,
      exportName: 'DocPlatform-StatsUrl',
    });
  }
}
