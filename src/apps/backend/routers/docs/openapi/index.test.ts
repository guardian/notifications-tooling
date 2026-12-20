import { describe, expect, it } from 'bun:test';
import { installPandaAuthMock } from '../../../utils/test-utils/panda-auth';

// The routers the document is built from import Panda verification, so stub it
// before they're loaded.
installPandaAuthMock();
const { openApiDocument } = await import('.');

describe('email preview OpenAPI contract', () => {
	it('references request and response schemas derived from the API contract', () => {
		const previewPath = openApiDocument.paths['/v1/preview/email'].post;

		expect(
			previewPath.requestBody.content['application/json'].schema.$ref,
		).toBe('#/components/schemas/EmailPreviewRequest');
		expect(
			previewPath.responses['200'].content['application/json'].schema.$ref,
		).toBe('#/components/schemas/EmailPreviewResponse');

		expect(
			openApiDocument.components.schemas.EmailPreviewRequest.required,
		).toEqual(['article', 'audience']);
		expect(
			openApiDocument.components.schemas.EmailPreviewResponse.required,
		).toEqual(['articleId', 'html', 'newsletterId']);
	});
});

describe('latest articles OpenAPI contract', () => {
	it('registers the route with its generated response schema', () => {
		const latestArticlesPath =
			openApiDocument.paths['/v1/content/articles/latest'].get;

		expect(
			latestArticlesPath.responses['200'].content['application/json'].schema
				.$ref,
		).toBe('#/components/schemas/LatestArticlesResponse');
		expect(
			latestArticlesPath.responses['502'].content['application/json'].schema
				.$ref,
		).toBe('#/components/schemas/CapiUnavailableError');
		expect(
			openApiDocument.components.schemas.LatestArticlesResponse,
		).toMatchObject({
			properties: {
				articles: {
					items: { $ref: '#/components/schemas/LatestArticle' },
				},
			},
		});
		expect(openApiDocument.components.schemas.LatestArticle.required).toEqual([
			'id',
			'webUrl',
			'publishedAt',
			'headline',
			'section',
			'intendedAudience',
		]);
	});
});

describe('notification history OpenAPI contract', () => {
	it('documents repeated channel filters', () => {
		const parameter = openApiDocument.paths[
			'/v1/notifications'
		].get.parameters.find(({ name }) => name === 'channel');
		expect(parameter).toMatchObject({
			in: 'query',
			required: false,
			style: 'form',
			explode: true,
			schema: {
				type: 'array',
				items: { type: 'string', enum: ['newsletter', 'app-push'] },
			},
		});
	});

	it('documents exact article filtering on the notification collection', () => {
		const articleIdParameter = openApiDocument.paths[
			'/v1/notifications'
		].get.parameters.find(({ name }) => name === 'articleId');

		expect(articleIdParameter).toMatchObject({
			in: 'query',
			required: false,
			schema: { type: 'string', minLength: 1, maxLength: 2048 },
		});
		expect(
			openApiDocument.paths['/v1/notifications'].get.responses['200'].content[
				'application/json'
			].schema,
		).toEqual({ $ref: '#/components/schemas/NotificationList' });
	});

	it('documents repeated categories using the validation enum', () => {
		const parameter = openApiDocument.paths[
			'/v1/notifications'
		].get.parameters.find(({ name }) => name === 'alertType');
		expect(parameter).toMatchObject({
			in: 'query',
			required: false,
			style: 'form',
			explode: true,
			schema: { $ref: '#/components/schemas/HistoryAlertTypes' },
		});
		expect(openApiDocument.components.schemas.HistoryAlertTypes).toMatchObject({
			type: 'array',
			items: {
				type: 'string',
				enum: [
					'none',
					'breaking-news',
					'exclusive',
					'editors-picks',
					'one-not-to-miss',
					'sport',
				],
			},
		});
	});
	it('documents the bounded search query parameter', () => {
		const searchParameter = openApiDocument.paths[
			'/v1/notifications'
		].get.parameters.find(({ name }) => name === 'search');

		expect(searchParameter).toMatchObject({
			in: 'query',
			required: false,
			schema: { type: 'string', minLength: 1, maxLength: 200 },
		});
	});
});
