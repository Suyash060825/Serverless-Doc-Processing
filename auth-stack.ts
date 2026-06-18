import * as cdk from 'aws-cdk-lib';
import * as cognito from 'aws-cdk-lib/aws-cognito';
import { Construct } from 'constructs';

export class AuthStack extends cdk.Stack {
  public readonly userPool:       cognito.UserPool;
  public readonly userPoolClient: cognito.UserPoolClient;
  public readonly identityPool:   cognito.CfnIdentityPool;

  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    // ── 1. User Pool ──────────────────────────────────────────────────────────
    this.userPool = new cognito.UserPool(this, 'UserPool', {
      userPoolName:      'doc-platform-users',
      selfSignUpEnabled: true,
      signInAliases:     { email: true, username: false },
      autoVerify:        { email: true },

      standardAttributes: {
        email:    { required: true,  mutable: false },
        fullname: { required: false, mutable: true  },
      },

      passwordPolicy: {
        minLength:        12,
        requireLowercase: true,
        requireUppercase: true,
        requireDigits:    true,
        requireSymbols:   false,
        tempPasswordValidity: cdk.Duration.days(3),
      },

      accountRecovery: cognito.AccountRecovery.EMAIL_ONLY,

      mfa:             cognito.Mfa.OPTIONAL,
      mfaSecondFactor: { sms: false, otp: true },

      // FIX ADDED: advanced security detects credential stuffing, token reuse,
      // impossible travel, and anomalous access patterns. Free on free tier.
      advancedSecurityMode: cognito.AdvancedSecurityMode.ENFORCED,

      userInvitation: {
        emailSubject: 'Your DocPlatform invite',
        emailBody:    'Hello {username}, your temporary password is {####}',
      },
      userVerification: {
        emailSubject: 'Verify your DocPlatform account',
        emailBody:    'Your verification code is {####}',
        emailStyle:   cognito.VerificationEmailStyle.CODE,
      },

      removalPolicy: cdk.RemovalPolicy.RETAIN, // FIX: was DESTROY — never destroy user accounts
    });

    // ── 2. App Client ─────────────────────────────────────────────────────────
    this.userPoolClient = this.userPool.addClient('WebClient', {
      userPoolClientName: 'doc-platform-web',
      generateSecret:     false,

      authFlows: {
        userSrp:           true,
        userPassword:      false,
        adminUserPassword: false,
        custom:            false,
      },

      oAuth: {
        flows:        { authorizationCodeGrant: true, implicitCodeGrant: false },
        scopes:       [cognito.OAuthScope.EMAIL, cognito.OAuthScope.OPENID, cognito.OAuthScope.PROFILE],
        callbackUrls: ['http://localhost:3000/callback'],
        logoutUrls:   ['http://localhost:3000/logout'],
      },

      preventUserExistenceErrors: true,
      accessTokenValidity:        cdk.Duration.hours(1),
      idTokenValidity:            cdk.Duration.hours(1),
      refreshTokenValidity:       cdk.Duration.days(30),

      readAttributes:  new cognito.ClientAttributes().withStandardAttributes({ email: true, fullname: true, emailVerified: true }),
      writeAttributes: new cognito.ClientAttributes().withStandardAttributes({ email: true, fullname: true }),
    });

    // ── 3. Identity Pool ──────────────────────────────────────────────────────
    this.identityPool = new cognito.CfnIdentityPool(this, 'IdentityPool', {
      identityPoolName:              'DocPlatformIdentityPool',
      allowUnauthenticatedIdentities: false,
      cognitoIdentityProviders: [{
        clientId:             this.userPoolClient.userPoolClientId,
        providerName:         this.userPool.userPoolProviderName,
        serverSideTokenCheck: true,
      }],
    });

    // ── 4. Outputs ────────────────────────────────────────────────────────────
    new cdk.CfnOutput(this, 'UserPoolId',       { value: this.userPool.userPoolId,             exportName: 'DocPlatform-UserPoolId' });
    new cdk.CfnOutput(this, 'UserPoolClientId', { value: this.userPoolClient.userPoolClientId, exportName: 'DocPlatform-UserPoolClientId' });
    new cdk.CfnOutput(this, 'IdentityPoolId',   { value: this.identityPool.ref,                exportName: 'DocPlatform-IdentityPoolId' });
  }
}
