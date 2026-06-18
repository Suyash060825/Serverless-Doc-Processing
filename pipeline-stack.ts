import * as cdk from 'aws-cdk-lib';
import * as sfn from 'aws-cdk-lib/aws-stepfunctions';
import * as tasks from 'aws-cdk-lib/aws-stepfunctions-tasks';
import * as lambdaNode from 'aws-cdk-lib/aws-lambda-nodejs';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as snsSubscriptions from 'aws-cdk-lib/aws-sns-subscriptions';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as path from 'path';
import { Construct } from 'constructs';

interface PipelineStackProps extends cdk.StackProps {
  documentBucket:   s3.Bucket;
  metadataTable:    dynamodb.Table;
  entityIndexTable: dynamodb.Table;
  notifyEmail:      string;
}

/**
 * PipelineStack — Week 2
 *
 * Step Functions Express Workflow:
 *
 *   [Extract] → [Analyse] → [Tag] → [Notify] → SUCCEEDED
 *       ↓            ↓         ↓         ↓
 *   [FailureNotify] ──────────────────────────→ FAILED
 *
 * Every state:
 *   - Uses NodejsFunction (esbuild-bundled) so Lambda receives executable JS
 *   - Retry: exponential backoff, 3 attempts, recoverable errors only
 *   - Catch: routes ALL errors to shared FailureNotify handler
 *
 * Why Express Workflow (not Standard)?
 *   - 1M state transitions/mo FREE (Standard = $0.025 per 1K)
 *   - 5-minute max duration — sufficient for Textract async polling
 *   - Execution history in CloudWatch Logs (not the SFN console history tab)
 */
export class PipelineStack extends cdk.Stack {
  public readonly stateMachine:      sfn.StateMachine;
  public readonly notificationTopic: sns.Topic;
  public readonly extractFn:         lambdaNode.NodejsFunction;
  public readonly analyseFn:         lambdaNode.NodejsFunction;
  public readonly tagFn:             lambdaNode.NodejsFunction;
  public readonly notifyFn:          lambdaNode.NodejsFunction;

  constructor(scope: Construct, id: string, props: PipelineStackProps) {
    super(scope, id, props);

    // ── 1. SNS Notification Topic ─────────────────────────────────────────────
    this.notificationTopic = new sns.Topic(this, 'NotificationTopic', {
      topicName:   'doc-platform-notifications',
      displayName: 'DocPlatform Pipeline Notifications',
    });
    this.notificationTopic.addSubscription(
      new snsSubscriptions.EmailSubscription(props.notifyEmail),
    );

    // ── 2. Shared environment + bundling defaults ─────────────────────────────
    // NodejsFunction uses esbuild to compile + bundle TypeScript → a single
    // index.js that Lambda can actually execute. This is the production-correct
    // approach; plain lambda.Function + fromAsset would deploy .ts source that
    // Node.js cannot run.
    const commonEnv: Record<string, string> = {
      TABLE_NAME:         props.metadataTable.tableName,
      ENTITY_INDEX_TABLE: props.entityIndexTable.tableName,
      BUCKET_NAME:        props.documentBucket.bucketName,
      TOPIC_ARN:          this.notificationTopic.topicArn,
      REGION:             this.region,
      LOG_LEVEL:          'INFO',
    };

    const bundling: lambdaNode.BundlingOptions = {
      minify:          true,
      sourceMap:       true,   // Enables readable stack traces via X-Ray / CW Logs
      sourcesContent:  false,
      target:          'node20',
      externalModules: ['@aws-sdk/*'], // AWS SDK v3 is provided by Lambda runtime — don't bundle it
    };

    const fnDefaults = {
      runtime:       lambda.Runtime.NODEJS_20_X,
      tracing:       lambda.Tracing.ACTIVE,
      logRetention:  logs.RetentionDays.ONE_WEEK,
      bundling,
    };

    // ── 3. Lambda Functions ───────────────────────────────────────────────────

    this.extractFn = new lambdaNode.NodejsFunction(this, 'ExtractFn', {
      ...fnDefaults,
      functionName: 'doc-platform-extract',
      entry:        path.join(__dirname, '../../lambda/extract/index.ts'),
      handler:      'handler',
      timeout:      cdk.Duration.minutes(3),
      memorySize:   512,
      environment:  commonEnv,
      description:  'State 1: Start Textract async job and poll until complete',
    });

    this.analyseFn = new lambdaNode.NodejsFunction(this, 'AnalyseFn', {
      ...fnDefaults,
      functionName: 'doc-platform-analyse',
      entry:        path.join(__dirname, '../../lambda/analyse/index.ts'),
      handler:      'handler',
      timeout:      cdk.Duration.seconds(60),
      memorySize:   512,
      environment:  commonEnv,
      description:  'State 2: Run Comprehend NLP — entities, key phrases, sentiment',
    });

    this.tagFn = new lambdaNode.NodejsFunction(this, 'TagFn', {
      ...fnDefaults,
      functionName: 'doc-platform-tag',
      entry:        path.join(__dirname, '../../lambda/tag/index.ts'),
      handler:      'handler',
      timeout:      cdk.Duration.seconds(30),
      memorySize:   256,
      environment:  commonEnv,
      description:  'State 3: Merge extraction results and write enriched record to DynamoDB',
    });

    this.notifyFn = new lambdaNode.NodejsFunction(this, 'NotifyFn', {
      ...fnDefaults,
      functionName: 'doc-platform-notify',
      entry:        path.join(__dirname, '../../lambda/notify/index.ts'),
      handler:      'handler',
      timeout:      cdk.Duration.seconds(15),
      memorySize:   128,
      environment:  commonEnv,
      description:  'State 4 + failure handler: Publish SNS notification, update DynamoDB on failure',
    });

    // ── 4. IAM grants (least-privilege) ──────────────────────────────────────
    props.documentBucket.grantRead(this.extractFn);
    props.metadataTable.grantWriteData(this.extractFn);
    this.extractFn.addToRolePolicy(new iam.PolicyStatement({
      sid:       'TextractAccess',
      actions:   ['textract:StartDocumentAnalysis', 'textract:GetDocumentAnalysis'],
      resources: ['*'], // Textract does not support resource-level ARNs
    }));

    props.metadataTable.grantReadWriteData(this.analyseFn);
    this.analyseFn.addToRolePolicy(new iam.PolicyStatement({
      sid: 'ComprehendAccess',
      actions: [
        'comprehend:DetectEntities',
        'comprehend:DetectKeyPhrases',
        'comprehend:DetectDominantLanguage',
        'comprehend:DetectSentiment',
      ],
      resources: ['*'], // Comprehend does not support resource-level ARNs
    }));

    props.metadataTable.grantWriteData(this.tagFn);
    props.entityIndexTable.grantWriteData(this.tagFn);
    this.notificationTopic.grantPublish(this.notifyFn);
    props.metadataTable.grantReadWriteData(this.notifyFn); // Needs write for FAILED status update

    // ── 5. Shared retry policy ────────────────────────────────────────────────
    // backoffRate: 2 → retries at 2s, 4s, 8s (capped at 30s by maxDelay).
    // Total max added latency: ~14s — well within the 5-min Express limit.
    // Only retrying Lambda infrastructure errors — NOT application errors (those
    // should flow to the Catch block instead of burning retries).
    const retryPolicy: sfn.RetryProps = {
      maxAttempts: 3,
      interval:    cdk.Duration.seconds(2),
      backoffRate: 2,
      maxDelay:    cdk.Duration.seconds(30),
      errors: [
        'Lambda.ServiceException',
        'Lambda.AWSLambdaException',
        'Lambda.SdkClientException',
        'Lambda.TooManyRequestsException',
      ],
    };

    // ── 6. Failure handler ────────────────────────────────────────────────────
    // Step Functions Catch injects error info as:
    //   { Error: 'ErrorType', Cause: 'message or JSON string' }
    // into the path set by resultPath (we use '$.errorInfo').
    // So the actual values are at $.errorInfo.Error and $.errorInfo.Cause.
    //
    // FIX: previous code referenced '$.error.$' and '$.cause.$' which are
    // wrong paths. Correct references are '$.errorInfo.Error' and '$.errorInfo.Cause'.
    const failureNotifyTask = new tasks.LambdaInvoke(this, 'FailureNotify', {
      lambdaFunction:      this.notifyFn,
      payloadResponseOnly: true,
      // FIX: use resultPath (not outputPath) so the rest of the state context
      // is preserved. outputPath would discard all input before this task.
      resultPath: sfn.JsonPath.DISCARD,
      payload: sfn.TaskInput.fromObject({
        'documentId.$':  '$.documentId',
        'userId.$':      '$.userId',
        'status':        'FAILED',
        // Step Functions capitalises Error and Cause — these are the correct paths
        'errorType.$':   '$.errorInfo.Error',
        'errorCause.$':  '$.errorInfo.Cause',
      }),
    });

    const failedState = new sfn.Fail(this, 'ExecutionFailed', {
      error: 'PipelineExecutionFailed',
      cause: 'One or more pipeline stages failed after all retries — see CloudWatch Logs',
    });
    failureNotifyTask.next(failedState);

    // Helper: adds Catch to any task state, routing to FailureNotify.
    // resultPath: '$.errorInfo' preserves the original state input AND appends
    // { Error, Cause } under the $.errorInfo key for the failure handler to read.
    const withCatch = (state: tasks.LambdaInvoke): tasks.LambdaInvoke => {
      state.addCatch(failureNotifyTask, {
        errors:     ['States.ALL'],
        resultPath: '$.errorInfo',
      });
      return state;
    };

    // ── 7. State definitions ──────────────────────────────────────────────────

    // State 1 — Extract
    // payloadResponseOnly: true unwraps { statusCode, Payload: ... } so
    // downstream states see the Lambda return value directly, not the SFN wrapper.
    // resultPath: '$.extractResult' merges the return value into state input
    // rather than replacing it — all original fields (documentId, userId, etc.)
    // remain available to subsequent states.
    const extractTask = withCatch(new tasks.LambdaInvoke(this, 'Extract', {
      lambdaFunction:           this.extractFn,
      payloadResponseOnly:      true,
      resultPath:               '$.extractResult',
      retryOnServiceExceptions: false,
      payload: sfn.TaskInput.fromObject({
        'documentId.$':  '$.documentId',
        'userId.$':      '$.userId',
        's3Key.$':       '$.s3Key',
        'bucketName.$':  '$.bucketName',
        'contentType.$': '$.contentType',
      }),
    }));
    extractTask.addRetry(retryPolicy);

    // State 2 — Analyse
    // Only passes rawText and language — not the full block array.
    // Keeps Step Functions execution input small (Express has 256KB input limit).
    const analyseTask = withCatch(new tasks.LambdaInvoke(this, 'Analyse', {
      lambdaFunction:           this.analyseFn,
      payloadResponseOnly:      true,
      resultPath:               '$.analyseResult',
      retryOnServiceExceptions: false,
      payload: sfn.TaskInput.fromObject({
        'documentId.$': '$.documentId',
        'userId.$':     '$.userId',
        'rawText.$':    '$.extractResult.rawText',
        'language.$':   '$.extractResult.language',
      }),
    }));
    analyseTask.addRetry(retryPolicy);

    // State 3 — Tag
    const tagTask = withCatch(new tasks.LambdaInvoke(this, 'Tag', {
      lambdaFunction:           this.tagFn,
      payloadResponseOnly:      true,
      resultPath:               '$.tagResult',
      retryOnServiceExceptions: false,
      payload: sfn.TaskInput.fromObject({
        'documentId.$':    '$.documentId',
        'userId.$':        '$.userId',
        's3Key.$':         '$.s3Key',
        'filename.$':      '$.filename',
        'extractResult.$': '$.extractResult',
        'analyseResult.$': '$.analyseResult',
      }),
    }));
    tagTask.addRetry(retryPolicy);

    // State 4 — Notify (success path)
    const notifyTask = withCatch(new tasks.LambdaInvoke(this, 'Notify', {
      lambdaFunction:           this.notifyFn,
      payloadResponseOnly:      true,
      resultPath:               '$.notifyResult',
      retryOnServiceExceptions: false,
      payload: sfn.TaskInput.fromObject({
        'documentId.$':  '$.documentId',
        'userId.$':      '$.userId',
        'filename.$':    '$.filename',
        'status':        'PROCESSED',
        'processedAt.$': '$.tagResult.processedAt',
        'entityCount.$': '$.analyseResult.entityCount',
        'pageCount.$':   '$.extractResult.pageCount',
      }),
    }));
    notifyTask.addRetry({ ...retryPolicy, maxAttempts: 2 });

    const successState = new sfn.Succeed(this, 'ExecutionSucceeded');
    notifyTask.next(successState);

    // ── 8. Chain ──────────────────────────────────────────────────────────────
    const definition = extractTask
      .next(analyseTask)
      .next(tagTask)
      .next(notifyTask);

    // ── 9. State Machine ──────────────────────────────────────────────────────
    const logGroup = new logs.LogGroup(this, 'StateMachineLogs', {
      logGroupName:  '/doc-platform/state-machine',
      retention:     logs.RetentionDays.ONE_WEEK,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    this.stateMachine = new sfn.StateMachine(this, 'DocPlatformPipeline', {
      stateMachineName: 'doc-platform-pipeline',
      stateMachineType: sfn.StateMachineType.EXPRESS,
      definitionBody:   sfn.DefinitionBody.fromChainable(definition),
      timeout:          cdk.Duration.minutes(5),
      tracingEnabled:   true,
      logs: {
        destination:          logGroup,
        level:                sfn.LogLevel.ALL,
        includeExecutionData: true,
      },
    });

    // ── 10. Outputs ───────────────────────────────────────────────────────────
    new cdk.CfnOutput(this, 'StateMachineArn', {
      value:      this.stateMachine.stateMachineArn,
      exportName: 'DocPlatform-StateMachineArn',
    });
    new cdk.CfnOutput(this, 'NotificationTopicArn', {
      value:      this.notificationTopic.topicArn,
      exportName: 'DocPlatform-NotificationTopicArn',
    });
  }
}
