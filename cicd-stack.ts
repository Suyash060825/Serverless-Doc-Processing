import * as cdk from 'aws-cdk-lib';
import * as codepipeline from 'aws-cdk-lib/aws-codepipeline';
import * as codepipelineActions from 'aws-cdk-lib/aws-codepipeline-actions';
import * as codebuild from 'aws-cdk-lib/aws-codebuild';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as snsSubscriptions from 'aws-cdk-lib/aws-sns-subscriptions';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as s3 from 'aws-cdk-lib/aws-s3';
import { Construct } from 'constructs';

interface CicdStackProps extends cdk.StackProps {
  // GitHub connection (created manually in CodeStar Connections)
  githubOwner:      string;
  githubRepo:       string;
  githubBranch:     string;
  // Notification
  notifyEmail:      string;
  // Artifact bucket (reuse access log bucket from StorageStack if desired)
  artifactBucket?:  s3.IBucket;
}

/**
 * CicdStack — Week 4
 *
 * Full CI/CD pipeline: GitHub push → test → synth → deploy staging → approve → deploy prod
 *
 * Stages:
 *   Source  → GitHub (CodeStar Connection)
 *   Build   → CodeBuild: npm install + tsc + jest + cdk synth
 *   Staging → Deploy all stacks to dev environment (automatic)
 *   Approve → Manual approval gate (email notification)
 *   Prod    → Deploy to prod environment (after approval)
 *
 * Free tier:
 *   CodeBuild: 100 build minutes/month free
 *   CodePipeline: 1 free active pipeline/month
 *   S3 (artifact store): covered by existing free tier
 *
 * SETUP REQUIRED before deploying this stack:
 *   1. Create a GitHub CodeStar Connection in AWS Console:
 *      Developer Tools → Connections → Create connection → GitHub
 *      Copy the connection ARN into CODESTAR_CONNECTION_ARN env var.
 *   2. Set env vars:
 *      GITHUB_OWNER=your-github-username
 *      GITHUB_REPO=doc-platform
 *      GITHUB_BRANCH=main
 *      NOTIFY_EMAIL=you@example.com
 *      CODESTAR_CONNECTION_ARN=arn:aws:codestar-connections:...
 */
export class CicdStack extends cdk.Stack {
  public readonly pipeline: codepipeline.Pipeline;

  constructor(scope: Construct, id: string, props: CicdStackProps) {
    super(scope, id, props);

    // ── Notification topic for pipeline events ────────────────────────────────
    const pipelineTopic = new sns.Topic(this, 'PipelineTopic', {
      topicName:   'doc-platform-pipeline-notifications',
      displayName: 'DocPlatform CI/CD Notifications',
    });
    pipelineTopic.addSubscription(
      new snsSubscriptions.EmailSubscription(props.notifyEmail),
    );

    // ── Artifact bucket ───────────────────────────────────────────────────────
    const artifactBucket = props.artifactBucket ?? new s3.Bucket(this, 'ArtifactBucket', {
      bucketName:        `doc-platform-artifacts-${this.account}-${this.region}`,
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      enforceSSL:        true,
      encryption:        s3.BucketEncryption.S3_MANAGED,
      lifecycleRules: [{
        id:         'expire-artifacts',
        enabled:    true,
        expiration: cdk.Duration.days(30),
      }],
      removalPolicy: cdk.RemovalPolicy.RETAIN,
    });

    // ── CodeBuild project ─────────────────────────────────────────────────────
    // Runs: install → typecheck → test → cdk synth
    // buildspec defined inline (no buildspec.yml needed in repo)
    const buildProject = new codebuild.PipelineProject(this, 'BuildProject', {
      projectName: 'doc-platform-build',
      description: 'DocPlatform CI: type-check, test, CDK synth',

      environment: {
        buildImage:             codebuild.LinuxBuildImage.STANDARD_7_0,
        computeType:            codebuild.ComputeType.SMALL,
        privileged:             false,
      },

      environmentVariables: {
        CDK_DEFAULT_ACCOUNT: { value: this.account },
        CDK_DEFAULT_REGION:  { value: this.region },
        NOTIFY_EMAIL:        { value: props.notifyEmail },
      },

      buildSpec: codebuild.BuildSpec.fromObject({
        version: '0.2',
        phases: {
          install: {
            'runtime-versions': { nodejs: '20' },
            commands: [
              'echo "Installing dependencies..."',
              'npm ci --prefer-offline',
              'npm install -g aws-cdk@2',
            ],
          },
          pre_build: {
            commands: [
              'echo "Type checking..."',
              'npx tsc --noEmit',
              'echo "Running tests..."',
              'npm test -- --coverage --coverageReporters=text --passWithNoTests',
            ],
          },
          build: {
            commands: [
              'echo "Synthesizing CDK stacks..."',
              'npx cdk synth --all --quiet',
            ],
          },
        },
        artifacts: {
          'base-directory': 'cdk.out',
          files:            ['**/*'],
          name:             'cdk-synth-$(date +%Y%m%d-%H%M%S)',
        },
        reports: {
          'doc-platform-tests': {
            files:              ['coverage/lcov.info'],
            'file-format':      'CLOVERXML',
            'discard-paths':    'yes',
          },
        },
        cache: {
          paths: ['node_modules/**/*'],
        },
      }),

      logging: {
        cloudWatch: {
          logGroup: new logs.LogGroup(this, 'BuildLogs', {
            logGroupName:  '/doc-platform/codebuild',
            retention:     logs.RetentionDays.TWO_WEEKS,
            removalPolicy: cdk.RemovalPolicy.DESTROY,
          }),
        },
      },
    });

    // Grant CodeBuild permission to read SSM parameters (for CDK deploy)
    buildProject.addToRolePolicy(new iam.PolicyStatement({
      actions:   ['ssm:GetParameter'],
      resources: [`arn:aws:ssm:${this.region}:${this.account}:parameter/cdk-bootstrap/*`],
    }));

    // ── Deploy CodeBuild project ──────────────────────────────────────────────
    // Separate build project for actual CDK deploy (needs broader IAM)
    const deployProject = new codebuild.PipelineProject(this, 'DeployProject', {
      projectName: 'doc-platform-deploy',
      description: 'DocPlatform CD: CDK deploy all stacks',

      environment: {
        buildImage: codebuild.LinuxBuildImage.STANDARD_7_0,
        computeType: codebuild.ComputeType.SMALL,
      },

      environmentVariables: {
        CDK_DEFAULT_ACCOUNT: { value: this.account },
        CDK_DEFAULT_REGION:  { value: this.region },
        NOTIFY_EMAIL:        { value: props.notifyEmail },
      },

      buildSpec: codebuild.BuildSpec.fromObject({
        version: '0.2',
        phases: {
          install: {
            'runtime-versions': { nodejs: '20' },
            commands: [
              'npm ci --prefer-offline',
              'npm install -g aws-cdk@2',
            ],
          },
          build: {
            commands: [
              'echo "Deploying all stacks..."',
              'npx cdk deploy --all --require-approval never --ci',
              'echo "Deploy complete"',
            ],
          },
        },
        cache: {
          paths: ['node_modules/**/*'],
        },
      }),
    });

    // Deploy project needs broad CDK deploy permissions
    deployProject.addToRolePolicy(new iam.PolicyStatement({
      actions: [
        'cloudformation:*',
        'iam:*',
        's3:*',
        'lambda:*',
        'apigateway:*',
        'dynamodb:*',
        'sqs:*',
        'sns:*',
        'cognito-idp:*',
        'states:*',
        'xray:*',
        'logs:*',
        'kms:*',
        'codebuild:*',
        'ecr:*',
        'ssm:GetParameter',
        'sts:AssumeRole',
      ],
      resources: ['*'],
    }));

    // ── Pipeline ──────────────────────────────────────────────────────────────
    const sourceOutput  = new codepipeline.Artifact('SourceOutput');
    const buildOutput   = new codepipeline.Artifact('BuildOutput');

    this.pipeline = new codepipeline.Pipeline(this, 'DocPlatformPipeline', {
      pipelineName:       'doc-platform-pipeline',
      artifactBucket,
      restartExecutionOnUpdate: true,
      // Notify on pipeline failure
      pipelineType: codepipeline.PipelineType.V2,
    });

    // ── Stage 1: Source ───────────────────────────────────────────────────────
    // Uses CodeStar Connection for GitHub OAuth — no token stored in AWS
    this.pipeline.addStage({
      stageName: 'Source',
      actions: [
        new codepipelineActions.CodeStarConnectionsSourceAction({
          actionName:      'GitHub',
          owner:           props.githubOwner,
          repo:            props.githubRepo,
          branch:          props.githubBranch,
          connectionArn:   process.env['CODESTAR_CONNECTION_ARN'] ?? '',
          output:          sourceOutput,
          triggerOnPush:   true,
          codeBuildCloneOutput: true,
        }),
      ],
    });

    // ── Stage 2: Build + Test + Synth ─────────────────────────────────────────
    this.pipeline.addStage({
      stageName: 'Build',
      actions: [
        new codepipelineActions.CodeBuildAction({
          actionName: 'BuildTestSynth',
          project:    buildProject,
          input:      sourceOutput,
          outputs:    [buildOutput],
        }),
      ],
    });

    // ── Stage 3: Deploy (dev/staging) ─────────────────────────────────────────
    this.pipeline.addStage({
      stageName: 'Deploy-Dev',
      actions: [
        new codepipelineActions.CodeBuildAction({
          actionName: 'DeployAllStacks',
          project:    deployProject,
          input:      sourceOutput,
          runOrder:   1,
        }),
      ],
    });

    // ── Stage 4: Manual Approval Gate ─────────────────────────────────────────
    // Sends email notification. An engineer must approve in the AWS Console
    // (or via CLI: aws codepipeline put-approval-result) before prod deploy.
    this.pipeline.addStage({
      stageName: 'Approve-Prod',
      actions: [
        new codepipelineActions.ManualApprovalAction({
          actionName:        'ApproveProdDeploy',
          notificationTopic: pipelineTopic,
          additionalInformation: [
            'Review the CloudWatch dashboard before approving.',
            `Dashboard: https://console.aws.amazon.com/cloudwatch/home#dashboards:name=DocPlatform-Overview`,
            'Approve only if dev metrics look healthy (DLQ=0, error rate<1%).',
          ].join('\n'),
          externalEntityLink: `https://console.aws.amazon.com/cloudwatch/home#dashboards:name=DocPlatform-Overview`,
        }),
      ],
    });

    // ── Stage 5: Deploy Prod ──────────────────────────────────────────────────
    // Identical deploy action — in a real project this would target a separate
    // AWS account via cross-account assume-role. For this project, same account
    // with a ENVIRONMENT=prod env var changes config (retention periods, etc.)
    const deployProdProject = new codebuild.PipelineProject(this, 'DeployProdProject', {
      projectName: 'doc-platform-deploy-prod',
      environment: {
        buildImage: codebuild.LinuxBuildImage.STANDARD_7_0,
        computeType: codebuild.ComputeType.SMALL,
      },
      environmentVariables: {
        CDK_DEFAULT_ACCOUNT: { value: this.account },
        CDK_DEFAULT_REGION:  { value: this.region },
        NOTIFY_EMAIL:        { value: props.notifyEmail },
        ENVIRONMENT:         { value: 'prod' },
      },
      buildSpec: codebuild.BuildSpec.fromObject({
        version: '0.2',
        phases: {
          install: {
            'runtime-versions': { nodejs: '20' },
            commands: ['npm ci --prefer-offline', 'npm install -g aws-cdk@2'],
          },
          build: {
            commands: [
              'echo "Deploying to PROD..."',
              'npx cdk deploy --all --require-approval never --ci',
            ],
          },
        },
        cache: { paths: ['node_modules/**/*'] },
      }),
    });
    deployProdProject.addToRolePolicy(new iam.PolicyStatement({
      actions:   ['sts:AssumeRole', 'cloudformation:*', 'iam:*', 's3:*', 'lambda:*',
                  'apigateway:*', 'dynamodb:*', 'sqs:*', 'sns:*', 'cognito-idp:*',
                  'states:*', 'xray:*', 'logs:*', 'kms:*', 'ssm:GetParameter'],
      resources: ['*'],
    }));

    this.pipeline.addStage({
      stageName: 'Deploy-Prod',
      actions: [
        new codepipelineActions.CodeBuildAction({
          actionName: 'DeployProd',
          project:    deployProdProject,
          input:      sourceOutput,
        }),
      ],
    });

    // ── Outputs ───────────────────────────────────────────────────────────────
    new cdk.CfnOutput(this, 'PipelineName',   { value: this.pipeline.pipelineName });
    new cdk.CfnOutput(this, 'PipelineConsole', {
      value: `https://console.aws.amazon.com/codesuite/codepipeline/pipelines/${this.pipeline.pipelineName}/view`,
    });
    new cdk.CfnOutput(this, 'BuildProjectName',  { value: buildProject.projectName });
    new cdk.CfnOutput(this, 'ArtifactBucketName', { value: artifactBucket.bucketName });
  }
}
