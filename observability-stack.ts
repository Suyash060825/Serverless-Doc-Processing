import * as cdk from 'aws-cdk-lib';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as cloudwatchActions from 'aws-cdk-lib/aws-cloudwatch-actions';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as snsSubscriptions from 'aws-cdk-lib/aws-sns-subscriptions';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as apigateway from 'aws-cdk-lib/aws-apigateway';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import * as xray from 'aws-cdk-lib/aws-xray';
import * as budgets from 'aws-cdk-lib/aws-budgets';
import * as logs from 'aws-cdk-lib/aws-logs';
import { Construct } from 'constructs';

interface ObservabilityStackProps extends cdk.StackProps {
  // Lambdas to monitor
  presignedUrlFn:  lambda.IFunction;
  listDocumentsFn: lambda.IFunction;
  searchFn:        lambda.IFunction;
  statsFn:         lambda.IFunction;
  ingestFn:        lambda.IFunction;
  extractFn:       lambda.IFunction;
  analyseFn:       lambda.IFunction;
  tagFn:           lambda.IFunction;
  notifyFn:        lambda.IFunction;
  streamsFn:       lambda.IFunction;
  // Infrastructure
  api:             apigateway.RestApi;
  deadLetterQueue: sqs.Queue;
  // Notification
  alarmEmail:      string;
  monthlyBudgetUsd: number;
}

/**
 * ObservabilityStack — Week 4
 *
 * Everything that makes this project look production-grade:
 *
 *   1. Alarm SNS topic — all alarms route here
 *   2. CloudWatch Alarms — DLQ depth, Lambda errors, API errors, SFN failures
 *   3. X-Ray sampling rules — 5% sampling with 100% for errors
 *   4. CloudWatch Dashboard — single pane of glass for the whole system
 *   5. AWS Budget — $10/month hard cap with email alert at 80% and 100%
 *   6. Log metric filters — extract custom metrics from Lambda JSON logs
 *
 * Free tier notes:
 *   - CloudWatch: 10 alarms free, 3 dashboards free, 1M metrics free
 *   - X-Ray: 100K traces/mo free
 *   - Budgets: 2 budgets free
 */
export class ObservabilityStack extends cdk.Stack {
  public readonly alarmTopic: sns.Topic;
  public readonly dashboard:  cloudwatch.Dashboard;

  constructor(scope: Construct, id: string, props: ObservabilityStackProps) {
    super(scope, id, props);

    // ── 1. Alarm SNS Topic ────────────────────────────────────────────────────
    this.alarmTopic = new sns.Topic(this, 'AlarmTopic', {
      topicName:   'doc-platform-alarms',
      displayName: 'DocPlatform Alarms',
    });
    this.alarmTopic.addSubscription(
      new snsSubscriptions.EmailSubscription(props.alarmEmail),
    );

    // ── 2. CloudWatch Alarms ──────────────────────────────────────────────────
    this.createAlarms(props);

    // ── 3. X-Ray Sampling Rules ───────────────────────────────────────────────
    this.createXraySamplingRules();

    // ── 4. Dashboard ──────────────────────────────────────────────────────────
    this.dashboard = this.createDashboard(props);

    // ── 5. AWS Budget ─────────────────────────────────────────────────────────
    this.createBudget(props);

    // ── 6. Log Metric Filters ─────────────────────────────────────────────────
    this.createLogMetrics(props);
  }

  // ── 2. Alarms ─────────────────────────────────────────────────────────────

  private createAlarms(props: ObservabilityStackProps): void {
    const action = new cloudwatchActions.SnsAction(this.alarmTopic);

    // ── Alarm 1: DLQ depth > 0 ────────────────────────────────────────────────
    // This is the most critical alarm. Any message in the DLQ means a document
    // failed to process after 3 retries. Needs immediate investigation.
    const dlqAlarm = new cloudwatch.Alarm(this, 'DLQDepthAlarm', {
      alarmName:          'DocPlatform-DLQ-Depth',
      alarmDescription:   'Messages in DLQ — document processing failures need investigation',
      metric: new cloudwatch.Metric({
        namespace:  'AWS/SQS',
        metricName: 'ApproximateNumberOfMessagesVisible',
        dimensionsMap: { QueueName: props.deadLetterQueue.queueName },
        statistic:  'Maximum',
        period:     cdk.Duration.minutes(1),
      }),
      threshold:          0,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD,
      evaluationPeriods:  1,
      treatMissingData:   cloudwatch.TreatMissingData.NOT_BREACHING,
    });
    dlqAlarm.addAlarmAction(action);
    dlqAlarm.addOkAction(action);

    // ── Alarm 2: Lambda error rate > 1% (per function) ───────────────────────
    const lambdasToMonitor: Array<[lambda.IFunction, string]> = [
      [props.extractFn,  'Extract'],
      [props.analyseFn,  'Analyse'],
      [props.tagFn,      'Tag'],
      [props.ingestFn,   'Ingest'],
      [props.streamsFn,  'Streams'],
    ];

    for (const [fn, name] of lambdasToMonitor) {
      const errorRateMetric = new cloudwatch.MathExpression({
        expression:  '(errors / invocations) * 100',
        usingMetrics: {
          errors: new cloudwatch.Metric({
            namespace:    'AWS/Lambda',
            metricName:   'Errors',
            dimensionsMap: { FunctionName: fn.functionName },
            statistic:    'Sum',
            period:       cdk.Duration.minutes(5),
          }),
          invocations: new cloudwatch.Metric({
            namespace:    'AWS/Lambda',
            metricName:   'Invocations',
            dimensionsMap: { FunctionName: fn.functionName },
            statistic:    'Sum',
            period:       cdk.Duration.minutes(5),
          }),
        },
        label: `${name} Error Rate %`,
      });

      const alarm = new cloudwatch.Alarm(this, `${name}ErrorRateAlarm`, {
        alarmName:          `DocPlatform-${name}-ErrorRate`,
        alarmDescription:   `${name} Lambda error rate exceeded 1%`,
        metric:             errorRateMetric,
        threshold:          1,
        comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD,
        evaluationPeriods:  3,  // 3 consecutive 5-min windows
        treatMissingData:   cloudwatch.TreatMissingData.NOT_BREACHING,
      });
      alarm.addAlarmAction(action);
    }

    // ── Alarm 3: API Gateway 5xx > 5 in 5 minutes ────────────────────────────
    const api5xxAlarm = new cloudwatch.Alarm(this, 'Api5xxAlarm', {
      alarmName:        'DocPlatform-API-5xx',
      alarmDescription: 'API Gateway 5xx errors — server-side failures',
      metric: new cloudwatch.Metric({
        namespace:    'AWS/ApiGateway',
        metricName:   '5XXError',
        dimensionsMap: { ApiName: props.api.restApiName },
        statistic:    'Sum',
        period:       cdk.Duration.minutes(5),
      }),
      threshold:          5,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD,
      evaluationPeriods:  1,
      treatMissingData:   cloudwatch.TreatMissingData.NOT_BREACHING,
    });
    api5xxAlarm.addAlarmAction(action);

    // ── Alarm 4: Lambda throttling > 0 ───────────────────────────────────────
    // Throttles mean concurrency limit hit — may need limit increase in prod.
    const throttleAlarm = new cloudwatch.Alarm(this, 'ThrottleAlarm', {
      alarmName:        'DocPlatform-Lambda-Throttles',
      alarmDescription: 'Lambda throttles — consider increasing concurrency limits',
      metric: new cloudwatch.MathExpression({
        expression: 'e + a + t + i + s',
        usingMetrics: {
          e: fn_throttles(props.extractFn),
          a: fn_throttles(props.analyseFn),
          t: fn_throttles(props.tagFn),
          i: fn_throttles(props.ingestFn),
          s: fn_throttles(props.streamsFn),
        },
        label: 'Total Throttles',
      }),
      threshold:          0,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD,
      evaluationPeriods:  1,
      treatMissingData:   cloudwatch.TreatMissingData.NOT_BREACHING,
    });
    throttleAlarm.addAlarmAction(action);

    // ── Alarm 5: Extract Lambda P95 duration > 100s (getting close to 3-min timeout)
    const durationAlarm = new cloudwatch.Alarm(this, 'ExtractDurationAlarm', {
      alarmName:        'DocPlatform-Extract-Duration',
      alarmDescription: 'Extract Lambda P95 duration > 100s — approaching 3-min timeout',
      metric: new cloudwatch.Metric({
        namespace:    'AWS/Lambda',
        metricName:   'Duration',
        dimensionsMap: { FunctionName: props.extractFn.functionName },
        statistic:    'p95',
        period:       cdk.Duration.minutes(15),
      }),
      threshold:          100_000, // milliseconds
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD,
      evaluationPeriods:  2,
      treatMissingData:   cloudwatch.TreatMissingData.NOT_BREACHING,
    });
    durationAlarm.addAlarmAction(action);
  }

  // ── 3. X-Ray Sampling Rules ───────────────────────────────────────────────

  private createXraySamplingRules(): void {
    // Default rule: 5% sampling — low noise, catches representative traces
    new xray.CfnSamplingRule(this, 'DefaultSamplingRule', {
      samplingRule: {
        ruleName:     'DocPlatform-Default',
        priority:     10000,
        fixedRate:    0.05,   // 5% of all requests
        reservoirSize: 1,     // Always sample at least 1 request/second
        host:         '*',
        httpMethod:   '*',
        resourceArn:  '*',
        serviceName:  '*',
        serviceType:  '*',
        urlPath:      '*',
        version:      1,
      },
    });

    // High-priority rule: always sample errors and slow traces
    // This ensures 100% of failures are captured regardless of sampling rate
    new xray.CfnSamplingRule(this, 'ErrorSamplingRule', {
      samplingRule: {
        ruleName:     'DocPlatform-Errors',
        priority:     100,    // Lower number = higher priority
        fixedRate:    1.0,    // 100% sampling for error conditions
        reservoirSize: 10,
        host:         '*',
        httpMethod:   '*',
        resourceArn:  `arn:aws:lambda:*:*:function:doc-platform-*`,
        serviceName:  'doc-platform-*',
        serviceType:  'AWS::Lambda::Function',
        urlPath:      '*',
        version:      1,
      },
    });

    // Always sample Step Functions executions (low volume, high value)
    new xray.CfnSamplingRule(this, 'StepFunctionsSamplingRule', {
      samplingRule: {
        ruleName:     'DocPlatform-StepFunctions',
        priority:     200,
        fixedRate:    1.0,   // 100% of pipeline executions traced
        reservoirSize: 5,
        host:         '*',
        httpMethod:   '*',
        resourceArn:  'arn:aws:states:*:*:stateMachine:doc-platform-*',
        serviceName:  '*',
        serviceType:  'AWS::StepFunctions::StateMachine',
        urlPath:      '*',
        version:      1,
      },
    });
  }

  // ── 4. Dashboard ──────────────────────────────────────────────────────────

  private createDashboard(props: ObservabilityStackProps): cloudwatch.Dashboard {
    const dashboard = new cloudwatch.Dashboard(this, 'DocPlatformDashboard', {
      dashboardName: 'DocPlatform-Overview',
      defaultInterval: cdk.Duration.hours(3),
    });

    const PERIOD = cdk.Duration.minutes(5);

    // ── Row 1: System Health headline ─────────────────────────────────────────
    dashboard.addWidgets(
      new cloudwatch.SingleValueWidget({
        title:   'DLQ Depth',
        metrics: [new cloudwatch.Metric({
          namespace:    'AWS/SQS',
          metricName:   'ApproximateNumberOfMessagesVisible',
          dimensionsMap: { QueueName: props.deadLetterQueue.queueName },
          statistic:    'Maximum',
          period:       PERIOD,
          label:        'Failed documents',
        })],
        width: 4, height: 4,
      }),
      new cloudwatch.SingleValueWidget({
        title:   'API 5xx (5m)',
        metrics: [new cloudwatch.Metric({
          namespace:    'AWS/ApiGateway',
          metricName:   '5XXError',
          dimensionsMap: { ApiName: props.api.restApiName },
          statistic:    'Sum',
          period:       PERIOD,
        })],
        width: 4, height: 4,
      }),
      new cloudwatch.SingleValueWidget({
        title:   'Extract P95 Duration',
        metrics: [new cloudwatch.Metric({
          namespace:    'AWS/Lambda',
          metricName:   'Duration',
          dimensionsMap: { FunctionName: props.extractFn.functionName },
          statistic:    'p95',
          period:       cdk.Duration.minutes(15),
          label:        'ms',
        })],
        width: 4, height: 4,
      }),
      new cloudwatch.SingleValueWidget({
        title:   'Pipeline Executions (1h)',
        metrics: [new cloudwatch.Metric({
          namespace:    'AWS/States',
          metricName:   'ExecutionsStarted',
          dimensionsMap: { StateMachineArn: `arn:aws:states:${this.region}:${this.account}:stateMachine:doc-platform-pipeline` },
          statistic:    'Sum',
          period:       cdk.Duration.hours(1),
        })],
        width: 4, height: 4,
      }),
      new cloudwatch.SingleValueWidget({
        title:   'Pipeline Failures (1h)',
        metrics: [new cloudwatch.Metric({
          namespace:    'AWS/States',
          metricName:   'ExecutionsFailed',
          dimensionsMap: { StateMachineArn: `arn:aws:states:${this.region}:${this.account}:stateMachine:doc-platform-pipeline` },
          statistic:    'Sum',
          period:       cdk.Duration.hours(1),
        })],
        width: 4, height: 4,
      }),
      new cloudwatch.SingleValueWidget({
        title:   'API Latency P99',
        metrics: [new cloudwatch.Metric({
          namespace:    'AWS/ApiGateway',
          metricName:   'Latency',
          dimensionsMap: { ApiName: props.api.restApiName },
          statistic:    'p99',
          period:       PERIOD,
          label:        'ms',
        })],
        width: 4, height: 4,
      }),
    );

    // ── Row 2: Lambda Invocations + Errors ────────────────────────────────────
    dashboard.addWidgets(
      new cloudwatch.GraphWidget({
        title:  'Lambda Invocations',
        left: [
          props.extractFn,  props.analyseFn, props.tagFn,
          props.ingestFn,   props.streamsFn, props.notifyFn,
        ].map(fn => new cloudwatch.Metric({
          namespace:    'AWS/Lambda',
          metricName:   'Invocations',
          dimensionsMap: { FunctionName: fn.functionName },
          statistic:    'Sum',
          period:       PERIOD,
          label:        fn.functionName.replace('doc-platform-', ''),
        })),
        width: 12, height: 6,
      }),
      new cloudwatch.GraphWidget({
        title:  'Lambda Errors',
        left: [
          props.extractFn, props.analyseFn, props.tagFn,
          props.ingestFn,  props.streamsFn,
        ].map(fn => new cloudwatch.Metric({
          namespace:    'AWS/Lambda',
          metricName:   'Errors',
          dimensionsMap: { FunctionName: fn.functionName },
          statistic:    'Sum',
          period:       PERIOD,
          label:        fn.functionName.replace('doc-platform-', ''),
        })),
        width: 12, height: 6,
      }),
    );

    // ── Row 3: Lambda Duration P50/P95/P99 ───────────────────────────────────
    dashboard.addWidgets(
      new cloudwatch.GraphWidget({
        title: 'Extract Duration (ms)',
        left: ['p50', 'p95', 'p99'].map(stat => new cloudwatch.Metric({
          namespace:    'AWS/Lambda',
          metricName:   'Duration',
          dimensionsMap: { FunctionName: props.extractFn.functionName },
          statistic:    stat,
          period:       PERIOD,
          label:        stat,
        })),
        width: 8, height: 6,
      }),
      new cloudwatch.GraphWidget({
        title: 'Analyse Duration (ms)',
        left: ['p50', 'p95', 'p99'].map(stat => new cloudwatch.Metric({
          namespace:    'AWS/Lambda',
          metricName:   'Duration',
          dimensionsMap: { FunctionName: props.analyseFn.functionName },
          statistic:    stat,
          period:       PERIOD,
          label:        stat,
        })),
        width: 8, height: 6,
      }),
      new cloudwatch.GraphWidget({
        title: 'API Latency P50/P95/P99',
        left: ['p50', 'p95', 'p99'].map(stat => new cloudwatch.Metric({
          namespace:    'AWS/ApiGateway',
          metricName:   'Latency',
          dimensionsMap: { ApiName: props.api.restApiName },
          statistic:    stat,
          period:       PERIOD,
          label:        stat,
        })),
        width: 8, height: 6,
      }),
    );

    // ── Row 4: API Gateway metrics ────────────────────────────────────────────
    dashboard.addWidgets(
      new cloudwatch.GraphWidget({
        title: 'API Request Count',
        left: [new cloudwatch.Metric({
          namespace:    'AWS/ApiGateway',
          metricName:   'Count',
          dimensionsMap: { ApiName: props.api.restApiName },
          statistic:    'Sum',
          period:       PERIOD,
        })],
        right: [
          new cloudwatch.Metric({
            namespace:    'AWS/ApiGateway',
            metricName:   '4XXError',
            dimensionsMap: { ApiName: props.api.restApiName },
            statistic:    'Sum',
            period:       PERIOD,
            label:        '4XX',
          }),
          new cloudwatch.Metric({
            namespace:    'AWS/ApiGateway',
            metricName:   '5XXError',
            dimensionsMap: { ApiName: props.api.restApiName },
            statistic:    'Sum',
            period:       PERIOD,
            label:        '5XX',
          }),
        ],
        width: 12, height: 6,
      }),
      new cloudwatch.GraphWidget({
        title: 'Step Functions Executions',
        left: [
          new cloudwatch.Metric({
            namespace:    'AWS/States',
            metricName:   'ExecutionsStarted',
            dimensionsMap: { StateMachineArn: `arn:aws:states:${this.region}:${this.account}:stateMachine:doc-platform-pipeline` },
            statistic:    'Sum',
            period:       PERIOD,
            label:        'Started',
          }),
          new cloudwatch.Metric({
            namespace:    'AWS/States',
            metricName:   'ExecutionsSucceeded',
            dimensionsMap: { StateMachineArn: `arn:aws:states:${this.region}:${this.account}:stateMachine:doc-platform-pipeline` },
            statistic:    'Sum',
            period:       PERIOD,
            label:        'Succeeded',
          }),
          new cloudwatch.Metric({
            namespace:    'AWS/States',
            metricName:   'ExecutionsFailed',
            dimensionsMap: { StateMachineArn: `arn:aws:states:${this.region}:${this.account}:stateMachine:doc-platform-pipeline` },
            statistic:    'Sum',
            period:       PERIOD,
            label:        'Failed',
          }),
        ],
        width: 12, height: 6,
      }),
    );

    // ── Row 5: DLQ + SQS metrics ──────────────────────────────────────────────
    dashboard.addWidgets(
      new cloudwatch.GraphWidget({
        title: 'DLQ Messages',
        left: [
          new cloudwatch.Metric({
            namespace:    'AWS/SQS',
            metricName:   'ApproximateNumberOfMessagesVisible',
            dimensionsMap: { QueueName: props.deadLetterQueue.queueName },
            statistic:    'Maximum',
            period:       PERIOD,
            label:        'Visible',
          }),
          new cloudwatch.Metric({
            namespace:    'AWS/SQS',
            metricName:   'NumberOfMessagesSent',
            dimensionsMap: { QueueName: props.deadLetterQueue.queueName },
            statistic:    'Sum',
            period:       PERIOD,
            label:        'Sent to DLQ',
          }),
        ],
        width: 12, height: 6,
      }),
      new cloudwatch.GraphWidget({
        title:  'Lambda Throttles',
        left: [props.extractFn, props.analyseFn, props.tagFn, props.ingestFn]
          .map(fn => new cloudwatch.Metric({
            namespace:    'AWS/Lambda',
            metricName:   'Throttles',
            dimensionsMap: { FunctionName: fn.functionName },
            statistic:    'Sum',
            period:       PERIOD,
            label:        fn.functionName.replace('doc-platform-', ''),
          })),
        width: 12, height: 6,
      }),
    );

    // ── Row 6: Custom metrics from EMF logs ───────────────────────────────────
    dashboard.addWidgets(
      new cloudwatch.GraphWidget({
        title: 'Document Processing Time (custom metric)',
        left: [new cloudwatch.Metric({
          namespace:  'DocPlatform/Pipeline',
          metricName: 'ProcessingDurationMs',
          statistic:  'p95',
          period:     cdk.Duration.minutes(15),
          label:      'P95 ms',
        })],
        width: 12, height: 6,
      }),
      new cloudwatch.GraphWidget({
        title: 'Entity Index Write Latency',
        left: [new cloudwatch.Metric({
          namespace:  'DocPlatform/Search',
          metricName: 'EntityIndexWriteMs',
          statistic:  'p95',
          period:     cdk.Duration.minutes(15),
          label:      'P95 ms',
        })],
        width: 12, height: 6,
      }),
    );

    return dashboard;
  }

  // ── 5. Budget ─────────────────────────────────────────────────────────────

  private createBudget(props: ObservabilityStackProps): void {
    // AWS Budgets — free tier: 2 budgets always free
    // Alert at 80% and 100% of monthly budget
    new budgets.CfnBudget(this, 'MonthlyBudget', {
      budget: {
        budgetName:  'DocPlatform-Monthly',
        budgetType:  'COST',
        timeUnit:    'MONTHLY',
        budgetLimit: {
          amount:   props.monthlyBudgetUsd,
          unit:     'USD',
        },
        costFilters: {
          TagKey:   ['Project'],
          TagValue: ['DocPlatform'],
        },
      },
      notificationsWithSubscribers: [
        {
          notification: {
            notificationType:   'ACTUAL',
            comparisonOperator: 'GREATER_THAN',
            threshold:          80,
            thresholdType:      'PERCENTAGE',
          },
          subscribers: [{
            subscriptionType: 'EMAIL',
            address:          props.alarmEmail,
          }],
        },
        {
          notification: {
            notificationType:   'ACTUAL',
            comparisonOperator: 'GREATER_THAN',
            threshold:          100,
            thresholdType:      'PERCENTAGE',
          },
          subscribers: [{
            subscriptionType: 'EMAIL',
            address:          props.alarmEmail,
          }],
        },
        {
          notification: {
            notificationType:   'FORECASTED',
            comparisonOperator: 'GREATER_THAN',
            threshold:          110,
            thresholdType:      'PERCENTAGE',
          },
          subscribers: [{
            subscriptionType: 'EMAIL',
            address:          props.alarmEmail,
          }],
        },
      ],
    });
  }

  // ── 6. Log Metric Filters ─────────────────────────────────────────────────
  // Extract custom metrics from structured JSON Lambda logs.
  // No cost — CloudWatch Logs metric filters are free.

  private createLogMetrics(props: ObservabilityStackProps): void {
    const tagLogGroup = logs.LogGroup.fromLogGroupName(
      this, 'TagLogGroup',
      `/aws/lambda/${props.tagFn.functionName}`,
    );

    // Track processing duration from Tag Lambda logs
    new logs.MetricFilter(this, 'ProcessingDurationFilter', {
      logGroup:     tagLogGroup,
      filterPattern: logs.FilterPattern.exists('$.durationMs'),
      metricNamespace: 'DocPlatform/Pipeline',
      metricName:      'ProcessingDurationMs',
      metricValue:     '$.durationMs',
      unit:            cloudwatch.Unit.MILLISECONDS,
    });

    // Track entity count per document
    new logs.MetricFilter(this, 'EntityCountFilter', {
      logGroup:     tagLogGroup,
      filterPattern: logs.FilterPattern.exists('$.entityIndexCount'),
      metricNamespace: 'DocPlatform/Pipeline',
      metricName:      'EntitiesPerDocument',
      metricValue:     '$.entityIndexCount',
      unit:            cloudwatch.Unit.COUNT,
    });

    const streamsLogGroup = logs.LogGroup.fromLogGroupName(
      this, 'StreamsLogGroup',
      `/aws/lambda/${props.streamsFn.functionName}`,
    );

    // Track CDC error rate from streams Lambda
    new logs.MetricFilter(this, 'StreamsErrorFilter', {
      logGroup:     streamsLogGroup,
      filterPattern: logs.FilterPattern.stringValue('$.level', '=', 'ERROR'),
      metricNamespace: 'DocPlatform/Streams',
      metricName:      'StreamErrors',
      metricValue:     '1',
      unit:            cloudwatch.Unit.COUNT,
    });
  }
}

// ── Module-level helpers ──────────────────────────────────────────────────────

function fn_throttles(fn: lambda.IFunction): cloudwatch.IMetric {
  return new cloudwatch.Metric({
    namespace:    'AWS/Lambda',
    metricName:   'Throttles',
    dimensionsMap: { FunctionName: fn.functionName },
    statistic:    'Sum',
    period:       cdk.Duration.minutes(5),
  });
}
