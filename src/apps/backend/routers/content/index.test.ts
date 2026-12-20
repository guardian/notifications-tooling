import { afterAll, beforeAll, describe, expect, it, mock } from 'bun:test';
import express from 'express';
import type { LatestArticle } from 'models';
import { UserPermissions } from 'models';
import { CapiError } from 'models';
import {
	assertUnauthenticatedRequestBlocked,
	authenticateRequests,
	installPandaAuthMock,
} from '../../utils/test-utils/panda-auth';
import {
	assertInsufficientPermissionsRequestBlocked,
	grantPermissions,
	installPermissionsStoreMock,
} from '../../utils/test-utils/permissions';
import type { TestServer } from '../../utils/test-utils/server';

// Stub Panda verification and the permissions store before the app (and its
// real clients) are imported.
installPandaAuthMock();
installPermissionsStoreMock();
const { startTestServer } = await import('../../utils/test-utils/server');
const { createContentRouter } = await import('.');

/**
 * Drives the real Express app over HTTP so the full
 * `POST /v1/content/articles/resolve` chain runs: `express.json()` -> auth ->
 * permissions -> the `express-zod-safe` `validate` middleware -> the handler.
 * The CAPI resolver is only exercised via the injected mock, so no network call
 * is made.
 */

const RESOLVE_ROUTE = '/v1/content/articles/resolve';
const LATEST_ROUTE = '/v1/content/articles/latest';

let server: TestServer;
let baseUrl: string;

const resolvedArticle = {
	id: 'environment/2026/jul/19/a-rhyme-to-recall-rising-temperatures',
	type: 'article',
	sectionName: 'Environment',
	webUrl:
		'https://www.theguardian.com/environment/2026/jul/19/a-rhyme-to-recall-rising-temperatures',
	webTitle: 'A rhyme to recall rising temperatures',
	fields: {
		headline: 'A rhyme to recall rising temperatures',
		thumbnail: 'https://media.guim.co.uk/abc/500.jpg',
	},
};

const validUrl =
	'https://www.theguardian.com/environment/2026/jul/19/a-rhyme-to-recall-rising-temperatures';

beforeAll(async () => {
	authenticateRequests();
	grantPermissions([UserPermissions.DispatchAccess]);
	// The default router resolves an article that is always found, so the
	// auth/permission/validation cases below never hit the network.
	const resolveArticle = mock(() => Promise.resolve(resolvedArticle));
	server = await startTestServer(
		express()
			.use(express.json())
			.use('/v1/content', createContentRouter(resolveArticle)),
	);
	baseUrl = server.baseUrl;
});

afterAll(async () => {
	await server.close();
});

const resolveRequest = (body: unknown): Promise<Response> =>
	fetch(`${baseUrl}${RESOLVE_ROUTE}`, {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify(body),
	});

/** Spins up the content router with an injected resolver for a single test. */
const withResolver = async (
	resolveArticle: (articleId: string) => Promise<typeof resolvedArticle>,
	run: (baseUrl: string) => Promise<void>,
): Promise<void> => {
	const testServer = await startTestServer(
		express()
			.use(express.json())
			.use('/v1/content', createContentRouter(resolveArticle)),
	);
	try {
		await run(testServer.baseUrl);
	} finally {
		await testServer.close();
	}
};

const withLatestArticlesServer = async (
	listLatestArticles: (
		fromDate: Date,
		toDate: Date,
	) => Promise<LatestArticle[]>,
	run: (baseUrl: string) => Promise<void>,
): Promise<void> => {
	const resolveArticle = mock(() => Promise.resolve(resolvedArticle));
	const now = () => new Date('2026-09-16T13:03:00.000Z');
	const testServer = await startTestServer(
		express().use(
			'/v1/content',
			createContentRouter(resolveArticle, listLatestArticles, now),
		),
	);
	try {
		await run(testServer.baseUrl);
	} finally {
		await testServer.close();
	}
};

describe('GET /v1/content/articles/latest', () => {
	describe('authentication', () => {
		it('blocks unauthenticated requests', async () => {
			await assertUnauthenticatedRequestBlocked(baseUrl, {
				method: 'GET',
				path: LATEST_ROUTE,
			});
		});
	});

	describe('permissions', () => {
		it('blocks requests without the dispatch permission', async () => {
			await assertInsufficientPermissionsRequestBlocked(baseUrl, {
				method: 'GET',
				path: LATEST_ROUTE,
			});
		});
	});

	it('returns articles published within the last 24 hours', async () => {
		const articles: LatestArticle[] = [
			{
				id: 'world/2026/sep/16/latest',
				webUrl: 'https://www.theguardian.com/world/2026/sep/16/latest',
				publishedAt: '2026-09-16T12:00:00.000Z',
				headline: 'Latest article',
				section: 'World news',
				pillarId: 'pillar/news',
				pillarName: 'News',
				thumbnail: 'https://media.guim.co.uk/latest/500.jpg',
				productionOffice: 'uk',
				intendedAudience: ['global'],
			},
		];
		const listLatestArticles = mock(() => Promise.resolve(articles));

		await withLatestArticlesServer(listLatestArticles, async (url) => {
			const response = await fetch(`${url}${LATEST_ROUTE}`);

			expect(response.status).toBe(200);
			expect(await response.json()).toEqual({ articles });
			expect(listLatestArticles).toHaveBeenCalledWith(
				new Date('2026-09-15T13:03:00.000Z'),
				new Date('2026-09-16T13:03:00.000Z'),
			);
		});
	});

	it('returns 502 when CAPI cannot be reached', async () => {
		const listLatestArticles = mock(() =>
			Promise.reject(new CapiError('unavailable')),
		);

		await withLatestArticlesServer(listLatestArticles, async (url) => {
			const response = await fetch(`${url}${LATEST_ROUTE}`);

			expect(response.status).toBe(502);
			expect(await response.json()).toMatchObject({
				error: 'capi_unavailable',
			});
		});
	});
});

describe('POST /v1/content/articles/resolve', () => {
	describe('authentication', () => {
		it('blocks unauthenticated requests', async () => {
			await assertUnauthenticatedRequestBlocked(baseUrl, {
				method: 'POST',
				path: RESOLVE_ROUTE,
			});
		});
	});

	describe('permissions', () => {
		it('blocks requests without the dispatch permission', async () => {
			await assertInsufficientPermissionsRequestBlocked(baseUrl, {
				method: 'POST',
				path: RESOLVE_ROUTE,
				body: { article: validUrl },
			});
		});
	});

	describe('happy path', () => {
		it('resolves an article URL via CAPI and returns 200 with the content item', async () => {
			const resolveArticle = mock(() => Promise.resolve(resolvedArticle));

			await withResolver(resolveArticle, async (url) => {
				const response = await fetch(`${url}${RESOLVE_ROUTE}`, {
					method: 'POST',
					headers: { 'content-type': 'application/json' },
					body: JSON.stringify({ article: validUrl }),
				});

				expect(response.status).toBe(200);
				expect(await response.json()).toEqual({ article: resolvedArticle });
				expect(resolveArticle).toHaveBeenCalledWith(
					'environment/2026/jul/19/a-rhyme-to-recall-rising-temperatures',
				);
			});
		});

		it('accepts a bare article id and resolves it via CAPI', async () => {
			const resolveArticle = mock(() => Promise.resolve(resolvedArticle));

			await withResolver(resolveArticle, async (url) => {
				const response = await fetch(`${url}${RESOLVE_ROUTE}`, {
					method: 'POST',
					headers: { 'content-type': 'application/json' },
					body: JSON.stringify({
						article:
							'environment/2026/jul/19/a-rhyme-to-recall-rising-temperatures',
					}),
				});

				expect(response.status).toBe(200);
				expect(resolveArticle).toHaveBeenCalledWith(
					'environment/2026/jul/19/a-rhyme-to-recall-rising-temperatures',
				);
			});
		});

		it('validates and returns a requested liveblog block', async () => {
			const requestedBlockId = 'block-6a9af6108f0834a1091dfafe';
			const capiBlock = {
				id: '6a9af6108f0834a1091dfafe',
				elements: [],
			};
			const liveblog = {
				...resolvedArticle,
				type: 'liveblog',
				blocks: { body: [capiBlock] },
			};
			const requestedUrl = `${validUrl}?page=with%3A${requestedBlockId}#${requestedBlockId}`;
			const resolveArticle = mock(() => Promise.resolve(liveblog));

			await withResolver(resolveArticle, async (url) => {
				const response = await fetch(`${url}${RESOLVE_ROUTE}`, {
					method: 'POST',
					headers: { 'content-type': 'application/json' },
					body: JSON.stringify({ article: requestedUrl }),
				});

				expect(response.status).toBe(200);
				expect(await response.json()).toEqual({
					article: liveblog,
					requestedUrl,
					requestedBlock: { ...capiBlock, id: requestedBlockId },
				});
			});
		});

		it('does not include a requestedBlock for an unfragmented liveblog URL without a requestedBlockId param', async () => {
			const mainBlock = {
				id: 'liveblog-main-block-id',
				elements: [],
			};
			const liveblog = {
				...resolvedArticle,
				type: 'liveblog',
				blocks: { main: mainBlock, body: [] },
			};
			const liveblogUrl =
				'https://www.theguardian.com/politics/live/2026/sep/04/reform-uk-donations-nigel-farage-james-orr-dan-jukes-channel-4-investigation-conference-jordan-bardella-latest-news-updates';
			const resolveArticle = mock(() => Promise.resolve(liveblog));

			await withResolver(resolveArticle, async (url) => {
				const response = await fetch(`${url}${RESOLVE_ROUTE}`, {
					method: 'POST',
					headers: { 'content-type': 'application/json' },
					body: JSON.stringify({ article: liveblogUrl }),
				});

				expect(response.status).toBe(200);
				expect(await response.json()).toEqual({
					article: liveblog,
					requestedBlock: undefined,
				});
			});
		});
	});

	describe('invalid_article_reference', () => {
		it('rejects a liveblog URL whose requested block does not exist', async () => {
			const liveblog = {
				...resolvedArticle,
				type: 'liveblog',
				blocks: { body: [] },
			};
			const resolveArticle = mock(() => Promise.resolve(liveblog));

			await withResolver(resolveArticle, async (url) => {
				const response = await fetch(`${url}${RESOLVE_ROUTE}`, {
					method: 'POST',
					headers: { 'content-type': 'application/json' },
					body: JSON.stringify({ article: `${validUrl}#block-missing` }),
				});

				expect(response.status).toBe(422);
				expect(await response.json()).toMatchObject({
					error: 'invalid_article_reference',
					message: 'The imported liveblog block ID is invalid.',
				});
			});
		});

		it('rejects a non-Guardian URL with 422 without calling CAPI', async () => {
			const resolveArticle = mock(() => Promise.resolve(resolvedArticle));

			await withResolver(resolveArticle, async (url) => {
				const response = await fetch(`${url}${RESOLVE_ROUTE}`, {
					method: 'POST',
					headers: { 'content-type': 'application/json' },
					body: JSON.stringify({
						article: 'https://evil.example.com/story',
					}),
				});

				expect(response.status).toBe(422);
				expect(((await response.json()) as { error: string }).error).toBe(
					'invalid_article_reference',
				);
				expect(resolveArticle).not.toHaveBeenCalled();
			});
		});

		it('rejects a Guardian URL that is not an article with 422', async () => {
			const response = await resolveRequest({
				article: 'https://www.theguardian.com/uk',
			});

			expect(response.status).toBe(422);
			expect(((await response.json()) as { error: string }).error).toBe(
				'invalid_article_reference',
			);
		});
	});

	describe('article_not_found', () => {
		it('returns 404 when CAPI cannot find the article', async () => {
			const resolveArticle = mock(() =>
				Promise.reject(new CapiError('not_found')),
			);

			await withResolver(resolveArticle, async (url) => {
				const response = await fetch(`${url}${RESOLVE_ROUTE}`, {
					method: 'POST',
					headers: { 'content-type': 'application/json' },
					body: JSON.stringify({ article: validUrl }),
				});

				expect(response.status).toBe(404);
				expect(((await response.json()) as { error: string }).error).toBe(
					'article_not_found',
				);
			});
		});
	});

	describe('capi_unavailable', () => {
		it('returns 502 when CAPI cannot be reached', async () => {
			const resolveArticle = mock(() =>
				Promise.reject(new CapiError('unavailable')),
			);

			await withResolver(resolveArticle, async (url) => {
				const response = await fetch(`${url}${RESOLVE_ROUTE}`, {
					method: 'POST',
					headers: { 'content-type': 'application/json' },
					body: JSON.stringify({ article: validUrl }),
				});

				expect(response.status).toBe(502);
				expect(((await response.json()) as { error: string }).error).toBe(
					'capi_unavailable',
				);
			});
		});
	});

	describe('invalid payload', () => {
		it('rejects a body missing the article reference', async () => {
			const response = await resolveRequest({});

			expect(response.status).toBe(400);
			expect(((await response.json()) as { error: string }).error).toBe(
				'bad_request',
			);
		});

		it('rejects unknown keys in the payload', async () => {
			const response = await resolveRequest({
				article: validUrl,
				extra: true,
			});

			expect(response.status).toBe(400);
			expect(((await response.json()) as { error: string }).error).toBe(
				'bad_request',
			);
		});
	});
});
