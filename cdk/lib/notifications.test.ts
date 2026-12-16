import { describe, expect, it } from 'bun:test';
import { GuRoot } from '@guardian/cdk/lib/constructs/root';
import { App } from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { DispatchStack } from './notifications';
import { addDispatchStacks } from './register-stacks';

describe('The Notifications stack', () => {
	it.each(['CODE', 'PROD'] as const)(
		'creates a retained runtime database secret in %s',
		(stage) => {
			const stack = new DispatchStack(
				new App(),
				`Dispatch${stage}`,
				{ stack: 'notifications', stage, env: { region: 'eu-west-1' } },
				'dispatch',
			);
			const template = Template.fromStack(stack);

			template.hasResource('AWS::SecretsManager::Secret', {
				DeletionPolicy: 'Retain',
				UpdateReplacePolicy: 'Retain',
				Properties: Match.objectLike({
					Name: `/${stage}/notifications/dispatch/app-db`,
					GenerateSecretString: {
						GenerateStringKey: 'password',
						PasswordLength: 32,
						ExcludePunctuation: true,
						SecretStringTemplate: {
							'Fn::Join': [
								'',
								[
									'{"host":"',
									{ 'Fn::GetAtt': [Match.anyValue(), 'Endpoint.Address'] },
									'","port":5432,"dbname":"dispatchdb","username":"dispatch_runtime"}',
								],
							],
						},
					},
				}),
			});
		},
	);

	it('lets the Lambda read only the app-db secret', () => {
		const stack = new DispatchStack(
			new App(),
			'Dispatch',
			{ stack: 'notifications', stage: 'CODE', env: { region: 'eu-west-1' } },
			'dispatch',
		);
		const template = Template.fromStack(stack);
		const [appSecretLogicalId] = Object.keys(
			template.findResources('AWS::SecretsManager::Secret', {
				Properties: { Name: '/CODE/notifications/dispatch/app-db' },
			}),
		);

		template.hasResourceProperties('AWS::IAM::Policy', {
			PolicyDocument: {
				Statement: Match.arrayWith([
					Match.objectLike({
						Action: [
							'secretsmanager:GetSecretValue',
							'secretsmanager:DescribeSecret',
						],
						Resource: { Ref: appSecretLogicalId },
					}),
				]),
			},
		});
		expect(JSON.stringify(template.toJSON())).not.toContain('dispatch/db*');
	});

	it('creates a retained email-rendering API key secret the Lambda can read', () => {
		const stack = new DispatchStack(
			new App(),
			'Dispatch',
			{ stack: 'notifications', stage: 'CODE', env: { region: 'eu-west-1' } },
			'dispatch',
		);
		const template = Template.fromStack(stack);
		const [secretLogicalId] = Object.keys(
			template.findResources('AWS::SecretsManager::Secret', {
				DeletionPolicy: 'Retain',
				Properties: {
					Name: '/CODE/notifications/dispatch/email-rendering-api-key',
				},
			}),
		);

		expect(secretLogicalId).toBeDefined();
		template.hasResourceProperties('AWS::IAM::Policy', {
			PolicyDocument: {
				Statement: Match.arrayWith([
					Match.objectLike({
						Action: [
							'secretsmanager:GetSecretValue',
							'secretsmanager:DescribeSecret',
						],
						Resource: { Ref: secretLogicalId },
					}),
				]),
			},
		});
	});

	it('lets local dev read the CODE email-rendering API key', () => {
		const stack = new DispatchStack(
			new App(),
			'Dispatch',
			{ stack: 'notifications', stage: 'CODE', env: { region: 'eu-west-1' } },
			'dispatch',
		);
		const template = Template.fromStack(stack);

		template.hasResourceProperties('AWS::IAM::ManagedPolicy', {
			PolicyDocument: {
				Statement: Match.arrayWith([
					Match.objectLike({
						Action: 'secretsmanager:GetSecretValue',
						Resource: Match.objectLike({
							'Fn::Join': Match.arrayWith([
								Match.arrayWith([
									Match.stringLikeRegexp(
										'secret:/CODE/notifications/dispatch/email-rendering-api-key-\\*$',
									),
								]),
							]),
						}),
					}),
				]),
			},
		});
	});

	it('matches the snapshot', () => {
		const app = new App();
		const stack = new DispatchStack(
			app,
			'Dispatch',
			{ stack: 'notifications', stage: 'TEST', env: { region: 'eu-west-1' } },
			'dispatch',
		);
		const template = Template.fromStack(stack);
		expect(template.toJSON()).toMatchSnapshot();
	});

	it('registers both CODE and PROD stacks in the CDK app', () => {
		const app = new GuRoot();
		addDispatchStacks(app);

		expect(app.node.children.map((child) => child.node.id)).toEqual([
			'Dispatch-euwest-1-CODE',
			'Dispatch-euwest-1-PROD',
		]);
	});

	it('configures API Gateway to decode binary image responses', () => {
		const app = new App();
		const stack = new DispatchStack(
			app,
			'Dispatch',
			{ stack: 'notifications', stage: 'TEST', env: { region: 'eu-west-1' } },
			'dispatch',
		);
		const template = Template.fromStack(stack);

		template.hasResourceProperties('AWS::ApiGateway::RestApi', {
			BinaryMediaTypes: ['image/*'],
		});
	});
});
