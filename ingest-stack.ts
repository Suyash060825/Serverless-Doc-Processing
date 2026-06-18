import * as cdk from 'aws-cdk-lib';
import * as lambdaNode from 'aws-cdk-lib/aws-lambda-nodejs';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as lambdaEventSources from 'aws-cdk-lib/aws-lambda-event-sources';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as sfn from 'aws-cdk-lib/aws-stepfunctions';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as path from 'path';
import { Construct } from 'constructs';

interface IngestStackProps extends cdk.StackProps {
  documentQueue:   sqs.Queue;
  deadLetterQueue: sqs.Queue;
  metadataTable:   dynamodb.Table;
  stateMachine?:   sfn.StateMachine;
}

export class IngestStack extends cdk.Stack {
  public readonly ingestLambda: lambdaNode.NodejsFunction;

  constructor(scope: Construct, id: string, props: IngestStackProps) {
    super(scope, id, props);

    this.ingestLambda = new lambdaNode.NodejsFunction(this, 'IngestFn', {
      functionName: 'doc-platform-ingest',
      entry:        path.join(__dirname, '../../lambda/ingest/index.ts'),
      handler:      'handler',
      runtime:      lambda.Runtime.NODEJS_20_X,
      timeout:      cdk.Duration.seconds(30),
      memorySize:   512,
      tracing:      lambda.Tracing.ACTIVE,
      logRetention: logs.RetentionDays.ONE_WEEK,
      bundling: {
        minify:          true,
        sourceMap:       true,
        sourcesContent:  false,
        target:          'node20',
        externalModules: ['@aws-sdk/*'],
      },
      environment: {
        TABLE_NAME:        props.metadataTable.tableName,
        DLQ_URL:           props.deadLetterQueue.queueUrl,
        REGION:            this.region,
        STATE_MACHINE_ARN: props.stateMachine?.stateMachineArn ?? '',
      },
      description: 'SQS consumer: confirms S3 upload, triggers Step Functions pipeline',
    });

    props.metadataTable.grantReadWriteData(this.ingestLambda);
    if (props.stateMachine) {
      props.stateMachine.grantStartExecution(this.ingestLambda);
    }

    this.ingestLambda.addEventSource(
      new lambdaEventSources.SqsEventSource(props.documentQueue, {
        batchSize:               1,
        reportBatchItemFailures: true,
        maxConcurrency:          2,
      }),
    );

    new cdk.CfnOutput(this, 'IngestFunctionArn', { value: this.ingestLambda.functionArn });
  }
}
