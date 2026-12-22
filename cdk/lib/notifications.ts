import { GuCertificate } from '@guardian/cdk/lib/constructs/acm';
import { GuAlarm } from '@guardian/cdk/lib/constructs/cloudwatch';
import type { GuStackProps } from '@guardian/cdk/lib/constructs/core';
import { GuStack } from '@guardian/cdk/lib/constructs/core';
import { GuCname } from '@guardian/cdk/lib/constructs/dns';
import {
	GuSecurityGroup,
	GuVpc,
	SubnetType,
} from '@guardian/cdk/lib/constructs/ec2';
import { GuDeveloperPolicy } from '@guardian/cdk/lib/constructs/iam/policies';
import { GuDatabaseInstance } from '@guardian/cdk/lib/constructs/rds';
import { GuApiLambda } from '@guardian/cdk/lib/patterns/api-lambda';
import type { App } from 'aws-cdk-lib';
import { CfnOutput, Duration, Fn, RemovalPolicy } from 'aws-cdk-lib';
import { MethodLoggingLevel } from 'aws-cdk-lib/aws-apigateway';
import {
	ComparisonOperator,
	TreatMissingData,
} from 'aws-cdk-lib/aws-cloudwatch';
import { CfnInstance, MachineImage, Port } from 'aws-cdk-lib/aws-ec2';
import {
	CfnInstanceProfile,
	Effect,
	ManagedPolicy,
	PolicyStatement,
	Role,
	ServicePrincipal,
} from 'aws-cdk-lib/aws-iam';
import { Architecture, LayerVersion } from 'aws-cdk-lib/aws-lambda';
import { Runtime } from 'aws-cdk-lib/aws-lambda';
import {
	Credentials,
	DatabaseInstanceEngine,
	PostgresEngineVersion,
	SubnetGroup,
} from 'aws-cdk-lib/aws-rds';
import { Secret } from 'aws-cdk-lib/aws-secretsmanager';
import { StringParameter } from 'aws-cdk-lib/aws-ssm';

const PAN_DOMAIN_AUTH_SETTINGS_BUCKET = 'pan-domain-auth-settings';
const LOGIN_GUTOOLS_CONFIG_BUCKET = 'login-gutools-config';
const PERMISSIONS_CACHE_BUCKET = 'permissions-cache';
const DB_PORT = 5432;

const apiGatewayThrottle = {
	throttlingRateLimit: 10,
	throttlingBurstLimit: 20,
};

type DispatchStackProps = GuStackProps & {
	stage: 'TEST' | 'CODE' | 'PROD';
};

export class DispatchStack extends GuStack {
	constructor(scope: App, id: string, props: DispatchStackProps, app: string) {
		super(scope, id, props);

		const { stage } = props;
		const isProd = stage === 'PROD';
		const apiThrottleOptions = apiGatewayThrottle;
		const domainName = `${app}.${isProd ? '' : 'code.dev-'}gutools.co.uk`;
		const privateSubnets = GuVpc.subnetsFromParameter(this, {
			type: SubnetType.PRIVATE,
		});
		const accountVpc = GuVpc.fromIdParameter(this, 'AccountVPC', {
			availabilityZones: Fn.getAzs(this.region),
			publicSubnetIds: GuVpc.subnetsFromParameter(this, {
				app,
				type: SubnetType.PUBLIC,
			}).map((subnet) => subnet.subnetId),
			privateSubnetIds: GuVpc.subnetsFromParameter(this, {
				app,
				type: SubnetType.PRIVATE,
			}).map((subnet) => subnet.subnetId),
		});

		const lambdaSecurityGroup = new GuSecurityGroup(
			this,
			'DispatchLambdaSecurityGroup',
			{
				app,
				vpc: accountVpc,
				allowAllOutbound: true,
				securityGroupName: `DispatchLambdaSecurityGroup${stage}`,
			},
		);

		const databaseSecurityGroup = new GuSecurityGroup(this, 'DBSecurityGroup', {
			app,
			description: 'Security group for the Dispatch database.',
			vpc: accountVpc,
			allowAllOutbound: false,
		});

		const migrationHostSecurityGroup = new GuSecurityGroup(
			this,
			'DispatchMigrationHostSecurityGroup',
			{
				app,
				description: 'Security group for the Dispatch migration jump host.',
				vpc: accountVpc,
				allowAllOutbound: true,
			},
		);

		databaseSecurityGroup.addIngressRule(
			lambdaSecurityGroup,
			Port.tcp(DB_PORT),
			'Allow ingress traffic from the Dispatch application lambda security group.',
		);

		databaseSecurityGroup.addIngressRule(
			migrationHostSecurityGroup,
			Port.tcp(DB_PORT),
			'Allow ingress traffic from the migration jump host security group.',
		);

		const migrationHostRole = new Role(this, 'DispatchMigrationHostRole', {
			assumedBy: new ServicePrincipal('ec2.amazonaws.com'),
			managedPolicies: [
				ManagedPolicy.fromAwsManagedPolicyName('AmazonSSMManagedInstanceCore'),
			],
		});

		const migrationHostInstanceProfile = new CfnInstanceProfile(
			this,
			'DispatchMigrationHostInstanceProfile',
			{
				roles: [migrationHostRole.roleName],
			},
		);

		const migrationHost = new CfnInstance(this, 'DispatchMigrationHost', {
			iamInstanceProfile: migrationHostInstanceProfile.ref,
			imageId: MachineImage.latestAmazonLinux2023().getImage(this).imageId,
			instanceType: 't3.nano',
			securityGroupIds: [migrationHostSecurityGroup.securityGroupId],
			subnetId: Fn.select(
				0,
				privateSubnets.map((subnet) => subnet.subnetId),
			),
			tags: [
				{
					key: 'Name',
					value: `dispatch-db-migration-${stage.toLowerCase()}`,
				},
			],
		});

		// Require IMDSv2 for the migration host to ensure that the SSM agent can retrieve temporary credentials securely.
		migrationHost.addPropertyOverride('MetadataOptions.HttpTokens', 'required');

		new CfnOutput(this, 'MigrationHostInstanceId', {
			value: migrationHost.ref,
			description:
				'EC2 instance used as the Session Manager jump host for manual database migrations.',
		});

		const guApiLambda = new GuApiLambda(this, `${app}-lambda`, {
			fileName: `${app}.zip`,
			handler: 'handler.handler',
			runtime: Runtime.NODEJS_24_X,
			monitoringConfiguration: { noMonitoring: true },
			app,
			architecture: Architecture.ARM_64,
			api: {
				id: `${app}-api`,
				description:
					'API for creating, previewing, and dispatching multi-channel notifications. ' +
					'It provides a frontend for users to configure and send notifications, and a ' +
					'backend responsible for forwarding requests to relevant downstream services e.g. ' +
					'app and email notification APIs.',
				binaryMediaTypes: ['image/*'],
				deployOptions: {
					...apiThrottleOptions,
					loggingLevel: MethodLoggingLevel.ERROR,
					dataTraceEnabled: false,
				},
			},
			layers: [
				LayerVersion.fromLayerVersionArn(
					this,
					'ParametersAndSecretsLayer',
					// Get the ARN from https://docs.aws.amazon.com/systems-manager/latest/userguide/ps-integration-lambda-extensions.html
					'arn:aws:lambda:eu-west-1:015030872274:layer:AWS-Parameters-and-Secrets-Lambda-Extension-Arm64:96',
				),
			],
			vpc: accountVpc,
			securityGroups: [lambdaSecurityGroup],
			allowPublicSubnet: true,
		});

		new StringParameter(this, 'ApiGatewayWafArn', {
			parameterName: `/infosec/waf/services/${isProd ? 'PROD' : 'CODE'}/${app}-api-gateway-arn`,
			stringValue: guApiLambda.api.deploymentStage.stageArn,
		});

		if (isProd) {
			new GuAlarm(this, 'DispatchApi5xxCountAlarm', {
				alarmName: 'Notifications\\Dispatch-ApiGateway-5xx-Count-Alarm',
				alarmDescription:
					'Dispatch API Gateway returned 5 or more 5XX responses within 5 minutes.',
				comparisonOperator:
					ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
				evaluationPeriods: 1,
				metric: guApiLambda.api.metricServerError({
					period: Duration.minutes(5),
					statistic: 'sum',
				}),
				snsTopicName: 'pagerduty-cloudwatch-alerts-low-priority',
				threshold: 5,
				treatMissingData: TreatMissingData.NOT_BREACHING,
				app,
			});
		}

		const domain = guApiLambda.api.addDomainName(`${app}-domain`, {
			certificate: new GuCertificate(this, {
				app,
				domainName,
			}),
			domainName,
		});

		new GuCname(this, 'DispatchAppDNS', {
			app,
			domainName,
			ttl: Duration.hours(1),
			resourceRecord: domain.domainNameAliasDomainName,
		});

		guApiLambda.addToRolePolicy(
			new PolicyStatement({
				effect: Effect.ALLOW,
				actions: ['s3:GetObject'],
				resources: [
					`arn:aws:s3:::${PAN_DOMAIN_AUTH_SETTINGS_BUCKET}/${isProd ? '' : 'code.dev-'}gutools.co.uk.settings.public`,
					`arn:aws:s3:::${PERMISSIONS_CACHE_BUCKET}/${stage}/permissions.json`,
				],
			}),
		);

		const dbConfig = {
			TEST: {
				instanceType: 'db.t4g.micro',
				multiAz: false,
				preferredMaintenanceWindow: 'Tue:08:00-Tue:08:30',
			},
			CODE: {
				instanceType: 'db.t4g.micro',
				multiAz: false,
				preferredMaintenanceWindow: 'Tue:08:00-Tue:08:30',
			},
			PROD: {
				instanceType: 'db.t4g.small',
				multiAz: true,
				preferredMaintenanceWindow: 'Wed:08:00-Wed:08:30',
			},
		};

		const database = new GuDatabaseInstance(this, `DispatchDatabase`, {
			allocatedStorage: 20,
			allowMajorVersionUpgrade: false,
			app: `${app}-db`,
			autoMinorVersionUpgrade: true,
			credentials: Credentials.fromGeneratedSecret(`${app}user`, {
				secretName: `/${stage}/${props.stack}/dispatch/db`,
			}),
			databaseName: 'dispatchdb',
			devXBackups: { enabled: true },
			engine: DatabaseInstanceEngine.postgres({
				version: PostgresEngineVersion.VER_18,
			}),
			iamAuthentication: true,
			instanceIdentifier: `${app}-${props.stage}-db-18`,
			instanceType: dbConfig[stage].instanceType,
			multiAz: dbConfig[stage].multiAz,
			port: DB_PORT,
			preferredMaintenanceWindow: dbConfig[stage].preferredMaintenanceWindow,
			publiclyAccessible: false,
			removalPolicy: RemovalPolicy.RETAIN,
			securityGroups: [databaseSecurityGroup],
			storageEncrypted: true,
			subnetGroup: new SubnetGroup(this, 'DBSubnetGroup', {
				vpc: accountVpc,
				vpcSubnets: {
					subnets: privateSubnets,
				},
				description: 'Subnet for the Dispatch database',
			}),
			vpc: accountVpc,
		});

		const appDatabaseSecret = new Secret(
			this,
			'DispatchRuntimeDatabaseSecret',
			{
				secretName: `/${stage}/${props.stack}/dispatch/app-db`,
				description:
					'Credentials for the restricted Dispatch runtime database user.',
				generateSecretString: {
					secretStringTemplate: JSON.stringify({
						host: database.dbInstanceEndpointAddress,
						port: DB_PORT,
						dbname: 'dispatchdb',
						username: 'dispatch_runtime',
					}),
					generateStringKey: 'password',
					passwordLength: 32,
					excludePunctuation: true,
				},
				removalPolicy: RemovalPolicy.RETAIN,
			},
		);

		// The Lambda only reads the restricted app user's secret, never the admin `db` secret.
		appDatabaseSecret.grantRead(guApiLambda);

		const emailRenderingApiKeySecret = new Secret(
			this,
			'EmailRenderingApiKeySecret',
			{
				secretName: `/${stage}/${props.stack}/dispatch/email-rendering-api-key`,
				description:
					'API key sent in the x-gu-api-key header on requests to email-rendering.',
				removalPolicy: RemovalPolicy.RETAIN,
			},
		);

		emailRenderingApiKeySecret.grantRead(guApiLambda);

		if (!isProd) {
			new GuDeveloperPolicy(this, 'DispatchLocalPolicy', {
				grantId: 'run-dispatch-locally',
				friendlyName: 'Run dispatch locally',
				statements: [
					new PolicyStatement({
						effect: Effect.ALLOW,
						actions: ['s3:GetObject'],
						resources: [
							`arn:aws:s3:::${PAN_DOMAIN_AUTH_SETTINGS_BUCKET}/local.dev-gutools.co.uk.settings.public`,
						],
					}),
					...localDevAccessPolicyStatements(this),
				],
				// This allows the local policy to cover the required login tool paths all file paths in the login tool policy statement
				withoutPolicyChecks: true,
			});
		}
	}
}

// Dispatch redirects unauthenticated users to login.gutools for authentication.
// We add extra policies so the login tool can be run locally alongside Dispatch.
const localDevAccessPolicyStatements = (stack: GuStack) => {
	const parameterKmsPolicyStatement = new PolicyStatement({
		effect: Effect.ALLOW,
		actions: ['kms:Decrypt'],
		resources: [`arn:aws:kms:${stack.region}:${stack.account}:alias/aws/ssm`],
	});
	const parameterPolicyStatement = new PolicyStatement({
		effect: Effect.ALLOW,
		actions: ['ssm:GetParameter', 'ssm:GetParameters'],
		resources: [
			`arn:aws:ssm:${stack.region}:${stack.account}:parameter/flexible/login/DEV/*`,
		],
	});
	const dispatchParameterPolicyStatement = new PolicyStatement({
		effect: Effect.ALLOW,
		actions: ['ssm:GetParameter'],
		resources: [
			`arn:aws:ssm:${stack.region}:${stack.account}:parameter/CODE/notifications/dispatch/*`,
		],
	});
	// Local dev reads the CODE email-rendering API key. The trailing wildcard covers the random suffix Secrets Manager adds to ARNs.
	const secretsManagerPolicyStatement = new PolicyStatement({
		effect: Effect.ALLOW,
		actions: ['secretsmanager:GetSecretValue'],
		resources: [
			`arn:aws:secretsmanager:${stack.region}:${stack.account}:secret:/CODE/notifications/dispatch/email-rendering-api-key-*`,
		],
	});
	const s3PolicyStatement = new PolicyStatement({
		effect: Effect.ALLOW,
		actions: ['s3:GetObject'],
		resources: [
			`arn:aws:s3:::${LOGIN_GUTOOLS_CONFIG_BUCKET}/DEV/*`,
			`arn:aws:s3:::${PAN_DOMAIN_AUTH_SETTINGS_BUCKET}/*`,
			// Local dev reads the CODE permissions cache
			`arn:aws:s3:::${PERMISSIONS_CACHE_BUCKET}/CODE/*`,
		],
	});
	return [
		parameterKmsPolicyStatement,
		parameterPolicyStatement,
		dispatchParameterPolicyStatement,
		secretsManagerPolicyStatement,
		s3PolicyStatement,
	];
};
