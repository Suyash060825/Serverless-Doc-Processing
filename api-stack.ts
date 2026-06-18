import * as cdk from 'aws-cdk-lib';
import * as apigateway from 'aws-cdk-lib/aws-apigateway';
import * as lambdaNode from 'aws-cdk-lib/aws-lambda-nodejs';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as cognito from 'aws-cdk-lib/aws-cognito';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as path from 'path';
import { Construct } from 'constructs';

interface ApiStackProps extends cdk.StackProps {
  documentBucket:   s3.Bucket;
  metadataTable:    dynamodb.Table;
  entityIndexTable: dynamodb.Table;
  userPool:         cognito.UserPool;
}

export class ApiStack extends cdk.Stack {
  public readonly api: apigateway.RestApi;

  constructor(scope: Construct, id: string, props: ApiStackProps) {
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

    const presignedUrlFn = new lambdaNode.NodejsFunction(this, 'PresignedUrlFn', {
      ...fnDefaults,
      functionName: 'doc-platform-presigned-url',
      entry:        path.join(__dirname, '../../lambda/presigned-url/index.ts'),
      handler:      'handler',
      timeout:      cdk.Duration.seconds(10),
      memorySize:   256,
      environment: {
        BUCKET_NAME:   props.documentBucket.bucketName,
        TABLE_NAME:    props.metadataTable.tableName,
        UPLOAD_EXPIRY: '900',
        REGION:        this.region,
        LOG_LEVEL:     'INFO',
      },
      description: 'Generate S3 presigned PUT URL and write PENDING record',
    });
    props.documentBucket.grantPut(presignedUrlFn);
    props.metadataTable.grantWriteData(presignedUrlFn);

    const listDocumentsFn = new lambdaNode.NodejsFunction(this, 'ListDocumentsFn', {
      ...fnDefaults,
      functionName: 'doc-platform-list-documents',
      entry:        path.join(__dirname, '../../lambda/list-documents/index.ts'),
      handler:      'handler',
      timeout:      cdk.Duration.seconds(10),
      memorySize:   256,
      environment:  { TABLE_NAME: props.metadataTable.tableName, REGION: this.region, LOG_LEVEL: 'INFO' },
      description:  'List and retrieve document metadata from DynamoDB',
    });
    props.metadataTable.grantReadData(listDocumentsFn);

    // ── Search Lambda ─────────────────────────────────────────────────────────
    const searchFn = new lambdaNode.NodejsFunction(this, 'SearchFn', {
      ...fnDefaults,
      functionName: 'doc-platform-search',
      entry:        path.join(__dirname, '../../lambda/search/index.ts'),
      handler:      'handler',
      timeout:      cdk.Duration.seconds(15),
      memorySize:   512,
      environment: {
        METADATA_TABLE:     props.metadataTable.tableName,
        ENTITY_INDEX_TABLE: props.entityIndexTable.tableName,
        REGION:             this.region,
        LOG_LEVEL:          'INFO',
      },
      description: 'Multi-mode document search: entity, category, status, date range',
    });
    props.metadataTable.grantReadData(searchFn);
    props.entityIndexTable.grantReadData(searchFn);

    // ── API Gateway ───────────────────────────────────────────────────────────
    const logGroup = new logs.LogGroup(this, 'ApiLogs', {
      logGroupName:  '/doc-platform/api-gateway',
      retention:     logs.RetentionDays.ONE_WEEK,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    this.api = new apigateway.RestApi(this, 'DocPlatformApi', {
      restApiName: 'doc-platform-api',
      description: 'DocPlatform REST API',
      deployOptions: {
        stageName:            'dev',
        accessLogDestination: new apigateway.LogGroupLogDestination(logGroup),
        accessLogFormat:      apigateway.AccessLogFormat.jsonWithStandardFields(),
        loggingLevel:         apigateway.MethodLoggingLevel.INFO,
        dataTraceEnabled:     false,
        metricsEnabled:       true,
        throttlingRateLimit:  100,
        throttlingBurstLimit: 200,
      },
      defaultCorsPreflightOptions: {
        allowOrigins:  apigateway.Cors.ALL_ORIGINS,
        allowMethods:  apigateway.Cors.ALL_METHODS,
        allowHeaders:  ['Content-Type', 'Authorization', 'X-Amz-Date', 'X-Api-Key', 'X-Amz-Security-Token'],
        maxAge:        cdk.Duration.minutes(10),
      },
    });

    // FIX ADDED: request validator enforces body + params are present before hitting Lambda
    const validator = new apigateway.RequestValidator(this, 'RequestValidator', {
      restApi:              this.api,
      requestValidatorName: 'doc-platform-validator',
      validateRequestBody:  true,
      validateRequestParameters: true,
    });

    // FIX ADDED: request model validates POST /documents/upload-url body shape
    const uploadRequestModel = new apigateway.Model(this, 'UploadRequestModel', {
      restApi:     this.api,
      modelName:   'UploadRequest',
      contentType: 'application/json',
      schema: {
        type: apigateway.JsonSchemaType.OBJECT,
        required:   ['filename', 'contentType'],
        properties: {
          filename:    { type: apigateway.JsonSchemaType.STRING, minLength: 1, maxLength: 200 },
          contentType: { type: apigateway.JsonSchemaType.STRING, enum: ['application/pdf', 'image/png', 'image/jpeg', 'image/tiff'] },
          fileSize:    { type: apigateway.JsonSchemaType.INTEGER, minimum: 1, maximum: 52428800 },
        },
        additionalProperties: false,
      },
    });

    const authorizer = new apigateway.CognitoUserPoolsAuthorizer(this, 'Authorizer', {
      authorizerName:   'cognito-authorizer',
      cognitoUserPools: [props.userPool],
      resultsCacheTtl:  cdk.Duration.minutes(5),
    });

    const auth: apigateway.MethodOptions = {
      authorizer,
      authorizationType: apigateway.AuthorizationType.COGNITO,
    };

    const authWithValidation: apigateway.MethodOptions = {
      ...auth,
      requestValidator: validator,
      requestModels:    { 'application/json': uploadRequestModel },
    };

    const documents = this.api.root.addResource('documents');
    const uploadUrl = documents.addResource('upload-url');
    const singleDoc = documents.addResource('{documentId}');

    // FIX: POST /documents/upload-url now validates the body at the API Gateway layer
    uploadUrl.addMethod('POST', new apigateway.LambdaIntegration(presignedUrlFn, { proxy: true }), authWithValidation);
    documents.addMethod('GET',  new apigateway.LambdaIntegration(listDocumentsFn, { proxy: true }), auth);
    singleDoc.addMethod('GET',  new apigateway.LambdaIntegration(listDocumentsFn, { proxy: true }), auth);

    // GET /documents/search?entityType=PERSON&entityValue=John+Smith
    //                      ?category=INVOICE&from=2024-01-01&to=2024-03-31
    //                      ?status=PROCESSED&limit=20&nextToken=...
    const searchResource = documents.addResource('search');
    searchResource.addMethod('GET', new apigateway.LambdaIntegration(searchFn, { proxy: true }), auth);

    new cdk.CfnOutput(this, 'ApiUrl',       { value: this.api.url,       exportName: 'DocPlatform-ApiUrl' });
    new cdk.CfnOutput(this, 'SearchApiUrl', { value: `\${this.api.url}documents/search` });
  }
}
