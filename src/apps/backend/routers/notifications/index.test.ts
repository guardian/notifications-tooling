import { afterAll, beforeAll, describe, expect, it, mock } from 'bun:test';
import { dispatchOrigin } from 'config';
import type {
	NotificationListPage,
	NotificationWithDispatches,
} from 'database';
import express from 'express';
import { httpLogger } from 'http-logger';
import { UserPermissions } from 'models';
import { BrazeApiError } from 'services';
import { errorMiddleware } from '../../middleware/error-middleware';
import { CSRF_COOKIE_NAME, CSRF_HEADER_NAME } from '../../utils/auth/csrf';
import {
	installDatabaseMock,
	mockNotificationStore,
} from '../../utils/test-utils/database';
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
installDatabaseMock();
const { startTestServer } = await import('../../utils/test-utils/server');
const { createNotificationsRouter } = await import('.');

/**
 * These tests drive the real Express app over HTTP so the whole `POST
 * /v1/notifications` chain runs: `express.json()` -> the `express-zod-safe`
 * `validate` middleware -> our error hook -> the 202 handler.
 */

let server: TestServer;
let baseUrl: string;

beforeAll(async () => {
	authenticateRequests();
	grantPermissions([
		UserPermissions.DispatchAccess,
		UserPermissions.SendNotification,
	]);
	server = await startTestServer();
	baseUrl = server.baseUrl;
});

afterAll(async () => {
	await server.close();
});

const postNotification = (body: unknown): Promise<Response> =>
	fetch(`${baseUrl}/v1/notifications`, {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify(body),
	});

/** A minimal, fully valid single-channel app-push request. */
const validPushRequest = () => ({
	idempotencyKey: 'push-2026-07-08',
	sender: 'notifications-tooling-spa/v1',
	content: {
		items: {
			lead: {
				type: 'app-push',
				title: 'Ukraine summit begins',
				body: 'World leaders gather in Geneva as talks open.',
				link: 'https://www.theguardian.com/world/2026/jul/08/ukraine-summit',
			},
		},
	},
	channels: {
		'app-push': {
			audience: {
				type: 'topic',
				items: [{ type: 'breaking-news', name: 'uk' }],
			},
			compose: { use: 'lead' },
		},
	},
});

describe('POST /v1/notifications', () => {
	describe('authentication', () => {
		it('blocks unauthenticated POST /v1/notifications', async () => {
			await assertUnauthenticatedRequestBlocked(baseUrl, {
				method: 'POST',
				path: '/v1/notifications',
			});
		});
	});

	describe('CSRF', () => {
		it('accepts a same-origin request with a matching token', async () => {
			const testApp = express();
			testApp.use(httpLogger);
			testApp.use(express.json());
			testApp.use(
				'/v1/notifications',
				createNotificationsRouter(
					mock(() => Promise.resolve({ appPush: [], newsletter: [] })),
					mockNotificationStore(),
				),
			);
			const dispatchServer = await startTestServer(testApp);

			try {
				const response = await fetch(
					`${dispatchServer.baseUrl}/v1/notifications`,
					{
						method: 'POST',
						headers: {
							'content-type': 'application/json',
							origin: dispatchOrigin,
							cookie: `${CSRF_COOKIE_NAME}=a-valid-token`,
							[CSRF_HEADER_NAME]: 'a-valid-token',
						},
						body: JSON.stringify(validPushRequest()),
					},
				);

				expect(response.status).toBe(202);
			} finally {
				await dispatchServer.close();
			}
		});

		it('rejects a request from another origin', async () => {
			const response = await fetch(`${baseUrl}/v1/notifications`, {
				method: 'POST',
				headers: {
					'content-type': 'application/json',
					origin: 'https://composer.gutools.co.uk',
				},
				body: JSON.stringify(validPushRequest()),
			});

			expect(response.status).toBe(403);
			expect(((await response.json()) as { error: string }).error).toBe(
				'origin_not_allowed',
			);
		});

		it('rejects a token that does not match the cookie', async () => {
			const response = await fetch(`${baseUrl}/v1/notifications`, {
				method: 'POST',
				headers: {
					'content-type': 'application/json',
					'x-csrf-token': 'forged',
				},
				body: JSON.stringify(validPushRequest()),
			});

			expect(response.status).toBe(403);
			expect(((await response.json()) as { error: string }).error).toBe(
				'csrf_token_invalid',
			);
		});

		it('rejects a form-encoded body', async () => {
			const response = await fetch(`${baseUrl}/v1/notifications`, {
				method: 'POST',
				headers: { 'content-type': 'application/x-www-form-urlencoded' },
				body: new URLSearchParams({ articleUrl: 'x' }).toString(),
			});

			expect(response.status).toBe(415);
			expect(((await response.json()) as { error: string }).error).toBe(
				'unsupported_media_type',
			);
		});
	});

	describe('permissions', () => {
		it('blocks POST /v1/notifications without the dispatch permission', async () => {
			await assertInsufficientPermissionsRequestBlocked(baseUrl, {
				method: 'POST',
				path: '/v1/notifications',
				body: validPushRequest(),
			});
		});
	});

	describe('happy path', () => {
		it('dispatches the validated request before accepting it', async () => {
			const dispatchRequest = mock(() =>
				Promise.resolve({ appPush: [], newsletter: [] }),
			);
			const testApp = express();
			testApp.use(httpLogger);
			testApp.use(express.json());
			testApp.use(
				'/v1/notifications',
				createNotificationsRouter(dispatchRequest, mockNotificationStore()),
			);
			const dispatchServer = await startTestServer(testApp);

			try {
				const response = await fetch(
					`${dispatchServer.baseUrl}/v1/notifications`,
					{
						method: 'POST',
						headers: { 'content-type': 'application/json' },
						body: JSON.stringify(validPushRequest()),
					},
				);

				expect(response.status).toBe(202);
				expect(dispatchRequest).toHaveBeenCalledWith(
					{
						...validPushRequest(),
						options: { dryRun: false, scheduledFor: null },
					},
					expect.any(String),
					expect.any(String),
				);
			} finally {
				await dispatchServer.close();
			}
		});

		it('accepts a valid request with 202 and the stored notification resource', async () => {
			const testApp = express();
			testApp.use(httpLogger);
			testApp.use(express.json());
			testApp.use(
				'/v1/notifications',
				createNotificationsRouter(
					mock(() => Promise.resolve({ appPush: [], newsletter: [] })),
					mockNotificationStore(),
				),
			);
			const dispatchServer = await startTestServer(testApp);

			try {
				const response = await fetch(
					`${dispatchServer.baseUrl}/v1/notifications`,
					{
						method: 'POST',
						headers: { 'content-type': 'application/json' },
						body: JSON.stringify(validPushRequest()),
					},
				);

				expect(response.status).toBe(202);

				const body = (await response.json()) as {
					id: string;
					kind: string;
					status: string;
					dryRun: boolean;
					scheduledFor: string | null;
					createdAt: string;
					dispatches: unknown[];
				};

				expect(typeof body.id).toBe('string');
				expect(body.id.length).toBeGreaterThan(0);
				expect(body.kind).toBe('send');
				// No dispatches were returned, so the status stays accepted.
				expect(body.status).toBe('accepted');
				expect(body.dryRun).toBe(false);
				expect(body.dispatches).toEqual([]);
			} finally {
				await dispatchServer.close();
			}
		});

		it('persists the notification and exposes the recorded dispatches', async () => {
			const dispatchRequest = mock(() =>
				Promise.resolve({
					appPush: [
						{
							requested: {
								channel: 'app-push' as const,
								topicType: 'breaking-news',
								editions: ['uk'],
							},
							resolved: {
								channel: 'app-push' as const,
								topics: [{ type: 'breaking', name: 'uk' }],
								importance: 'Major' as const,
							},
							status: 'success' as const,
							providerRef: 'push-1',
							failureReason: null,
							providerStatusCode: null,
						},
					],
					newsletter: [],
				}),
			);
			const store = mockNotificationStore({
				dispatches: [
					{
						id: 'd1',
						notificationId: '00000000-0000-0000-0000-000000000000',
						channel: 'app-push',
						requested: {
							channel: 'app-push',
							topicType: 'breaking-news',
							editions: ['uk'],
						},
						resolved: {
							channel: 'app-push',
							topics: [{ type: 'breaking', name: 'uk' }],
							importance: 'Major',
						},
						providerRef: 'push-1',
						status: 'success',
						failureReason: null,
						providerStatusCode: null,
						createdAt: new Date(0),
						updatedAt: new Date(0),
					},
				],
			});
			const testApp = express();
			testApp.use(httpLogger);
			testApp.use(express.json());
			testApp.use(
				'/v1/notifications',
				createNotificationsRouter(dispatchRequest, store),
			);
			const dispatchServer = await startTestServer(testApp);

			try {
				const response = await fetch(
					`${dispatchServer.baseUrl}/v1/notifications`,
					{
						method: 'POST',
						headers: { 'content-type': 'application/json' },
						body: JSON.stringify(validPushRequest()),
					},
				);

				// Every target succeeded, so the send reads as created + delivered.
				expect(response.status).toBe(201);
				const body = (await response.json()) as {
					id: string;
					status: string;
					dispatches: Array<Record<string, unknown>>;
				};

				expect(body.status).toBe('delivered');
				expect(store.create).toHaveBeenCalledWith(
					expect.objectContaining({ idempotencyKey: 'push-2026-07-08' }),
					'ada.lovelace@guardian.co.uk',
				);
				expect(dispatchRequest).toHaveBeenCalledWith(
					expect.anything(),
					body.id,
					'ada.lovelace@guardian.co.uk',
				);
				expect(body.dispatches).toEqual([
					{
						id: 'd1',
						channel: 'app-push',
						requested: {
							channel: 'app-push',
							topicType: 'breaking-news',
							editions: ['uk'],
						},
						resolved: {
							channel: 'app-push',
							topics: [{ type: 'breaking', name: 'uk' }],
							importance: 'Major',
						},
						status: 'success',
						providerRef: 'push-1',
						failureReason: null,
						providerStatusCode: null,
						createdAt: '1970-01-01T00:00:00.000Z',
						updatedAt: '1970-01-01T00:00:00.000Z',
					},
				]);
			} finally {
				await dispatchServer.close();
			}
		});
	});

	describe('provider failures surface as the documented HTTP codes', () => {
		// Dispatch that throws before any outcome is recorded (a config, SSM, or
		// DB failure) leaves the row flagged failed and returns it, not a 202.
		const startFailingServer = (
			rejection: Error,
			store = mockNotificationStore(),
		) => {
			const testApp = express();
			testApp.use(httpLogger);
			testApp.use(express.json());
			testApp.use(
				'/v1/notifications',
				createNotificationsRouter(
					mock(() => Promise.reject(rejection)),
					store,
				),
			);
			testApp.use(errorMiddleware);
			return startTestServer(testApp);
		};

		it('records the row as failed and returns a 502 when dispatch throws before recording outcomes', async () => {
			const store = mockNotificationStore();
			const dispatchServer = await startFailingServer(
				new BrazeApiError('campaign trigger', 'http_error', 500),
				store,
			);

			try {
				const response = await fetch(
					`${dispatchServer.baseUrl}/v1/notifications`,
					{
						method: 'POST',
						headers: { 'content-type': 'application/json' },
						body: JSON.stringify(validPushRequest()),
					},
				);

				expect(response.status).toBe(502);
				const body = (await response.json()) as {
					status: string;
					dispatches: unknown[];
				};
				expect(body.status).toBe('failed');
				expect(body.dispatches).toEqual([]);

				// The row is flagged failed; no outcomes could be recorded.
				expect(store.markFailed).toHaveBeenCalledTimes(1);
				expect(store.recordOutcomes).not.toHaveBeenCalled();
			} finally {
				await dispatchServer.close();
			}
		});

		it('records outcomes and returns the notification body with a 502 when every target failed', async () => {
			const rejection = new BrazeApiError(
				'campaign trigger',
				'http_error',
				500,
			);
			// The error is returned alongside the outcomes rather than thrown.
			const dispatchRequest = mock(() =>
				Promise.resolve({
					appPush: [],
					newsletter: [
						{
							requested: { channel: 'newsletter' as const, segment: 'UK' },
							resolved: {
								channel: 'newsletter' as const,
								brazeCampaignId: 'campaign-1',
								emailRenderingId: 'newsletter-uk',
							},
							status: 'failure' as const,
							providerRef: null,
							failureReason: 'http_error' as const,
							providerStatusCode: 500,
						},
					],
					error: rejection,
				}),
			);
			const store = mockNotificationStore({
				notification: { status: 'failed' },
				dispatches: [
					{
						id: 'd1',
						notificationId: '00000000-0000-0000-0000-000000000000',
						channel: 'newsletter',
						requested: { channel: 'newsletter', segment: 'UK' },
						resolved: {
							channel: 'newsletter',
							brazeCampaignId: 'campaign-1',
							emailRenderingId: 'newsletter-uk',
						},
						providerRef: null,
						status: 'failure',
						failureReason: 'http_error',
						providerStatusCode: 500,
						createdAt: new Date(0),
						updatedAt: new Date(0),
					},
				],
			});
			const testApp = express();
			testApp.use(httpLogger);
			testApp.use(express.json());
			testApp.use(
				'/v1/notifications',
				createNotificationsRouter(dispatchRequest, store),
			);
			testApp.use(errorMiddleware);
			const dispatchServer = await startTestServer(testApp);

			try {
				const response = await fetch(
					`${dispatchServer.baseUrl}/v1/notifications`,
					{
						method: 'POST',
						headers: { 'content-type': 'application/json' },
						body: JSON.stringify(validPushRequest()),
					},
				);

				expect(response.status).toBe(502);

				// The recorded notification is returned, not the terse error envelope,
				// so the caller sees each target's outcome.
				const body = (await response.json()) as {
					status: string;
					dispatches: Array<Record<string, unknown>>;
				};
				expect(body.status).toBe('failed');
				expect(body.dispatches).toHaveLength(1);
				expect(body.dispatches[0]).toMatchObject({
					status: 'failure',
					failureReason: 'http_error',
					providerStatusCode: 500,
				});

				// Outcomes are persisted and the rolled-up status is left intact.
				expect(store.recordOutcomes).toHaveBeenCalledTimes(1);
				expect(store.markFailed).not.toHaveBeenCalled();
			} finally {
				await dispatchServer.close();
			}
		});

		it('records outcomes and returns the notification body with a 502 on partial delivery', async () => {
			const rejection = new BrazeApiError(
				'campaign trigger',
				'http_error',
				500,
			);
			// One target succeeded, one was rejected; the error rides alongside the
			// outcomes rather than being thrown.
			const dispatchRequest = mock(() =>
				Promise.resolve({
					appPush: [
						{
							requested: {
								channel: 'app-push' as const,
								topicType: 'breaking-news',
								editions: ['uk'],
							},
							resolved: {
								channel: 'app-push' as const,
								topics: [{ type: 'breaking', name: 'uk' }],
								importance: 'Major' as const,
							},
							status: 'success' as const,
							providerRef: 'push-1',
							failureReason: null,
							providerStatusCode: null,
						},
					],
					newsletter: [
						{
							requested: { channel: 'newsletter' as const, segment: 'UK' },
							resolved: {
								channel: 'newsletter' as const,
								brazeCampaignId: 'campaign-1',
								emailRenderingId: 'newsletter-uk',
							},
							status: 'failure' as const,
							providerRef: null,
							failureReason: 'http_error' as const,
							providerStatusCode: 500,
						},
					],
					error: rejection,
				}),
			);
			const store = mockNotificationStore({
				notification: { status: 'partially_delivered' },
			});
			const testApp = express();
			testApp.use(httpLogger);
			testApp.use(express.json());
			testApp.use(
				'/v1/notifications',
				createNotificationsRouter(dispatchRequest, store),
			);
			testApp.use(errorMiddleware);
			const dispatchServer = await startTestServer(testApp);

			try {
				const response = await fetch(
					`${dispatchServer.baseUrl}/v1/notifications`,
					{
						method: 'POST',
						headers: { 'content-type': 'application/json' },
						body: JSON.stringify(validPushRequest()),
					},
				);

				expect(response.status).toBe(502);
				const body = (await response.json()) as { status: string };
				expect(body.status).toBe('partially_delivered');

				// Outcomes are persisted (successful and failed targets alike) so a
				// re-send can skip what already succeeded.
				expect(store.recordOutcomes).toHaveBeenCalledTimes(1);
				// The rolled-up status is left intact, not clobbered to 'failed'.
				expect(store.markFailed).not.toHaveBeenCalled();
			} finally {
				await dispatchServer.close();
			}
		});
	});

	describe('400 bad_request (structural failures)', () => {
		it('rejects a body missing a required field', async () => {
			const { idempotencyKey, ...withoutKey } = validPushRequest();
			void idempotencyKey;

			const response = await postNotification(withoutKey);

			expect(response.status).toBe(400);

			const body = (await response.json()) as {
				error: string;
				details: Array<{ code: string; path: string; message: string }>;
			};

			expect(body.error).toBe('bad_request');
			expect(
				body.details.some((detail) => detail.path === '/idempotencyKey'),
			).toBe(true);
		});

		it('rejects an unknown channel', async () => {
			const request = validPushRequest() as unknown as {
				channels: Record<string, unknown>;
			};
			request.channels.telegram = {
				audience: { type: 'segment', items: ['breaking-news-uk'] },
				compose: { use: 'lead' },
			};

			const response = await postNotification(request);

			expect(response.status).toBe(400);

			const body = (await response.json()) as { error: string };
			expect(body.error).toBe('bad_request');
		});

		it('rejects direct email audiences', async () => {
			const request = validPushRequest() as unknown as {
				content: { items: Record<string, unknown> };
				channels: Record<string, unknown>;
			};
			request.content.items.lead = {
				type: 'newsletter',
				title: 'Morning briefing',
				body: "Today's lead story.",
				link: 'https://www.theguardian.com/world/2026/jul/31/morning-briefing',
			};
			request.channels = {
				newsletter: {
					audience: {
						type: 'email',
						items: ['editor@theguardian.com'],
					},
					variants: ['UK'],
					compose: { items: ['lead'], subject: '[TEST] Morning briefing' },
				},
			};

			const response = await postNotification(request);
			expect(response.status).toBe(400);
		});
	});

	describe('422 validation_failed (semantic/business failures)', () => {
		it('rejects a title that exceeds the push length limit', async () => {
			const request = validPushRequest();
			request.content.items.lead.title = 'x'.repeat(200);

			const response = await postNotification(request);

			expect(response.status).toBe(422);

			const body = (await response.json()) as {
				error: string;
				details: Array<{ code: string; path: string; message: string }>;
			};

			expect(body.error).toBe('validation_failed');
			expect(
				body.details.some(
					(detail) => detail.path === '/content/items/lead/title',
				),
			).toBe(true);
		});

		it('rejects a compose that references an unknown content item', async () => {
			const request = validPushRequest();
			request.channels['app-push'].compose.use = 'missing';

			const response = await postNotification(request);

			expect(response.status).toBe(422);

			const body = (await response.json()) as { error: string };
			expect(body.error).toBe('validation_failed');
		});

		it('rejects a non-Guardian article link', async () => {
			const request = validPushRequest();
			request.content.items.lead.link = 'https://evil.example.com/story';

			const response = await postNotification(request);

			expect(response.status).toBe(422);

			const body = (await response.json()) as { error: string };
			expect(body.error).toBe('validation_failed');
		});

		it('rejects mixed composed articles before persistence', async () => {
			const store = mockNotificationStore();
			const testApp = express();
			testApp.use(httpLogger);
			testApp.use(express.json());
			testApp.use(
				'/v1/notifications',
				createNotificationsRouter(
					mock(() => Promise.resolve({ appPush: [], newsletter: [] })),
					store,
				),
			);
			const testServer = await startTestServer(testApp);
			const request = validPushRequest();
			const body = {
				...request,
				content: {
					items: {
						...request.content.items,
						newsletter: {
							type: 'newsletter',
							title: 'Different article',
							body: 'Newsletter body',
							link: 'https://www.theguardian.com/world/2026/jul/09/different-story',
						},
					},
				},
				channels: {
					...request.channels,
					newsletter: {
						audience: { type: 'segment', items: ['UK'] },
						compose: { items: ['newsletter'], subject: 'Briefing' },
					},
				},
			};

			try {
				const response = await fetch(`${testServer.baseUrl}/v1/notifications`, {
					method: 'POST',
					headers: { 'content-type': 'application/json' },
					body: JSON.stringify(body),
				});

				expect(response.status).toBe(422);
				expect(store.create).not.toHaveBeenCalled();
			} finally {
				await testServer.close();
			}
		});
	});
});

const notificationId = '11111111-1111-4111-8111-111111111111';

/** A stored notification with a single successful app-push dispatch. */
const storedNotification = (): NotificationWithDispatches => ({
	id: notificationId,
	idempotencyKey: 'push-2026-07-08',
	kind: 'send',
	status: 'delivered',
	sender: 'notifications-tooling-spa/v1',
	createdByEmail: 'editor@theguardian.com',
	dryRun: false,
	scheduledFor: null,
	articleId: 'world/2026/jul/08/ukraine-summit',
	content: { items: { lead: { type: 'app-push', title: 'Ukraine summit' } } },
	channels: { 'app-push': { compose: { use: 'lead' } } },
	failedTargets: { topics: [], segments: [] },
	createdAt: new Date('2026-07-08T09:00:00.000Z'),
	updatedAt: new Date('2026-07-08T09:00:05.000Z'),
	dispatches: [
		{
			id: '22222222-2222-4222-8222-222222222222',
			notificationId,
			channel: 'app-push',
			requested: {
				channel: 'app-push',
				topicType: 'breaking-news',
				editions: ['uk'],
			},
			resolved: {
				channel: 'app-push',
				topics: [{ type: 'breaking', name: 'uk' }],
				importance: 'Major',
			},
			providerRef: 'mob-123',
			status: 'success',
			failureReason: null,
			providerStatusCode: null,
			createdAt: new Date('2026-07-08T09:00:01.000Z'),
			updatedAt: new Date('2026-07-08T09:00:01.000Z'),
		},
	],
});

const startLookupServer = (
	findNotification: (id: string) => Promise<NotificationWithDispatches | null>,
) => {
	const testApp = express();
	testApp.use(httpLogger);
	testApp.use(express.json());
	testApp.use(
		'/v1/notifications',
		createNotificationsRouter(
			mock(() => Promise.resolve({ appPush: [], newsletter: [] })),
			mockNotificationStore(),
			findNotification,
		),
	);
	return startTestServer(testApp);
};

describe('GET /v1/notifications/:id', () => {
	describe('authentication', () => {
		it('blocks unauthenticated GET /v1/notifications/:id', async () => {
			await assertUnauthenticatedRequestBlocked(baseUrl, {
				method: 'GET',
				path: `/v1/notifications/${notificationId}`,
			});
		});
	});

	describe('permissions', () => {
		it('blocks GET /v1/notifications/:id without the dispatch permission', async () => {
			await assertInsufficientPermissionsRequestBlocked(baseUrl, {
				method: 'GET',
				path: `/v1/notifications/${notificationId}`,
			});
		});
	});

	describe('happy path', () => {
		it('returns the persisted notification and its dispatches', async () => {
			const findNotification = mock(() =>
				Promise.resolve(storedNotification()),
			);
			const lookupServer = await startLookupServer(findNotification);

			try {
				const response = await fetch(
					`${lookupServer.baseUrl}/v1/notifications/${notificationId}`,
				);

				expect(response.status).toBe(200);
				expect(findNotification).toHaveBeenCalledWith(notificationId);

				const body = (await response.json()) as {
					id: string;
					status: string;
					createdAt: string;
					dispatches: Array<Record<string, unknown>>;
				};

				expect(body.id).toBe(notificationId);
				expect(body.status).toBe('delivered');
				expect(body.createdAt).toBe('2026-07-08T09:00:00.000Z');
				expect(body.dispatches).toHaveLength(1);
				expect(body.dispatches[0]).toMatchObject({
					channel: 'app-push',
					requested: {
						channel: 'app-push',
						topicType: 'breaking-news',
						editions: ['uk'],
					},
					providerRef: 'mob-123',
					status: 'success',
					providerStatusCode: null,
				});
				// The notificationId is redundant on each nested dispatch.
				expect(body.dispatches[0]).not.toHaveProperty('notificationId');
			} finally {
				await lookupServer.close();
			}
		});
	});

	describe('not found', () => {
		it('returns 404 when no notification exists with the id', async () => {
			const lookupServer = await startLookupServer(() => Promise.resolve(null));

			try {
				const response = await fetch(
					`${lookupServer.baseUrl}/v1/notifications/${notificationId}`,
				);

				expect(response.status).toBe(404);
				const body = (await response.json()) as { error: string };
				expect(body.error).toBe('not_found');
			} finally {
				await lookupServer.close();
			}
		});
	});

	describe('bad request', () => {
		it('returns 400 when the id is not a valid UUID', async () => {
			const findNotification = mock(() =>
				Promise.resolve(storedNotification()),
			);
			const lookupServer = await startLookupServer(findNotification);

			try {
				const response = await fetch(
					`${lookupServer.baseUrl}/v1/notifications/not-a-uuid`,
				);

				expect(response.status).toBe(400);
				const body = (await response.json()) as {
					error: string;
					details: Array<{ path: string }>;
				};
				expect(body.error).toBe('bad_request');
				expect(body.details.some((detail) => detail.path === '/id')).toBe(true);
				expect(findNotification).not.toHaveBeenCalled();
			} finally {
				await lookupServer.close();
			}
		});
	});
});

/** A one-notification page (no dispatches) for the list endpoint tests. */
const storedListPage = (): NotificationListPage => ({
	total: 3,
	notifications: [
		{
			id: notificationId,
			idempotencyKey: 'push-2026-07-08',
			kind: 'send',
			status: 'partially_delivered',
			sender: 'notifications-tooling-spa/v1',
			createdByEmail: 'editor@theguardian.com',
			dryRun: false,
			scheduledFor: null,
			articleId: 'world/2026/jul/08/ukraine-summit',
			content: { items: { lead: { type: 'app-push' } } },
			channels: { 'app-push': { compose: { use: 'lead' } } },
			failedTargets: {
				topics: [{ topicType: 'sport', edition: 'uk' }],
				segments: [],
			},
			createdAt: new Date('2026-07-08T09:00:00.000Z'),
			updatedAt: new Date('2026-07-08T09:00:05.000Z'),
		},
	],
});

const startListServer = (
	listNotifications: (options: {
		since?: Date;
		limit?: number;
		offset?: number;
		search?: string;
		articleId?: string;
		createdByEmails?: string[];
		audiences?: string[];
	}) => Promise<NotificationListPage>,
) => {
	const testApp = express();
	testApp.use(httpLogger);
	testApp.use(express.json());
	testApp.use(
		'/v1/notifications',
		createNotificationsRouter(
			mock(() => Promise.resolve({ appPush: [], newsletter: [] })),
			mockNotificationStore(),
			mock(() => Promise.resolve(null)),
			listNotifications,
		),
	);
	return startTestServer(testApp);
};

const startSendersServer = (
	listSenders: (options: { since?: Date }) => Promise<string[]>,
) => {
	const testApp = express();
	testApp.use(httpLogger);
	testApp.use(express.json());
	testApp.use(
		'/v1/notifications',
		createNotificationsRouter(
			mock(() => Promise.resolve({ appPush: [], newsletter: [] })),
			mockNotificationStore(),
			mock(() => Promise.resolve(null)),
			mock(() => Promise.resolve(storedListPage())),
			listSenders,
		),
	);
	return startTestServer(testApp);
};

describe('GET /v1/notifications', () => {
	describe('authentication', () => {
		it('blocks unauthenticated GET /v1/notifications', async () => {
			await assertUnauthenticatedRequestBlocked(baseUrl, {
				method: 'GET',
				path: '/v1/notifications',
			});
		});
	});

	describe('permissions', () => {
		it('blocks GET /v1/notifications without the dispatch permission', async () => {
			await assertInsufficientPermissionsRequestBlocked(baseUrl, {
				method: 'GET',
				path: '/v1/notifications',
			});
		});
	});

	describe('happy path', () => {
		it('returns the window total and a page of notifications without dispatches', async () => {
			const listNotifications = mock(() => Promise.resolve(storedListPage()));
			const listServer = await startListServer(listNotifications);

			try {
				const response = await fetch(
					`${listServer.baseUrl}/v1/notifications?limit=5&offset=2&since=1700000000`,
				);

				expect(response.status).toBe(200);
				expect(listNotifications).toHaveBeenCalledWith({
					since: new Date(1700000000 * 1000),
					limit: 5,
					offset: 2,
				});

				const body = (await response.json()) as {
					total: number;
					limit: number;
					offset: number;
					notifications: Array<Record<string, unknown>>;
				};

				expect(body.total).toBe(3);
				expect(body.limit).toBe(5);
				expect(body.offset).toBe(2);
				expect(body.notifications).toHaveLength(1);
				expect(body.notifications[0]).toMatchObject({
					id: notificationId,
					status: 'partially_delivered',
					failedTargets: {
						topics: [{ topicType: 'sport', edition: 'uk' }],
						segments: [],
					},
					createdAt: '2026-07-08T09:00:00.000Z',
				});
				// The list endpoint does not join dispatches.
				expect(body.notifications[0]).not.toHaveProperty('dispatches');
			} finally {
				await listServer.close();
			}
		});

		it('trims and forwards a search term', async () => {
			const listNotifications = mock(() => Promise.resolve(storedListPage()));
			const listServer = await startListServer(listNotifications);

			try {
				const response = await fetch(
					`${listServer.baseUrl}/v1/notifications?limit=10&offset=0&since=1700000000&search=%20climate%20`,
				);

				expect(response.status).toBe(200);
				expect(listNotifications).toHaveBeenCalledWith({
					since: new Date(1700000000 * 1000),
					limit: 10,
					offset: 0,
					search: 'climate',
				});
			} finally {
				await listServer.close();
			}
		});

		it.each([
			['a CAPI article ID', 'science/2026/sep/23/northern-lights'],
			[
				'a Guardian article URL',
				'https://www.theguardian.com/science/2026/sep/23/northern-lights?CMP=share_btn_url#comments',
			],
		])(
			'normalizes and forwards articleId for %s',
			async (_description, articleReference) => {
				const listNotifications = mock(() => Promise.resolve(storedListPage()));
				const listServer = await startListServer(listNotifications);

				try {
					const query = new URLSearchParams({ articleId: articleReference });
					const response = await fetch(
						`${listServer.baseUrl}/v1/notifications?${query}`,
					);

					expect(response.status).toBe(200);
					expect(listNotifications).toHaveBeenCalledWith({
						since: new Date(0),
						limit: 10,
						offset: 0,
						articleId: 'science/2026/sep/23/northern-lights',
					});
					expect(await response.json()).toMatchObject({
						total: 3,
						notifications: [{ id: notificationId }],
					});
				} finally {
					await listServer.close();
				}
			},
		);

		it('normalizes, deduplicates and forwards createdByEmail filters', async () => {
			const listNotifications = mock(() => Promise.resolve(storedListPage()));
			const listServer = await startListServer(listNotifications);

			try {
				const response = await fetch(
					`${listServer.baseUrl}/v1/notifications?limit=10&offset=0&since=1700000000&createdByEmail=%20Editor%40Guardian.co.uk%20&createdByEmail=second%40guardian.co.uk&createdByEmail=editor%40guardian.co.uk`,
				);

				expect(response.status).toBe(200);
				expect(listNotifications).toHaveBeenCalledWith({
					since: new Date(1700000000 * 1000),
					limit: 10,
					offset: 0,
					createdByEmails: ['editor@guardian.co.uk', 'second@guardian.co.uk'],
				});
			} finally {
				await listServer.close();
			}
		});

		it('normalizes and deduplicates app-push and newsletter audience filters', async () => {
			const listNotifications = mock(() => Promise.resolve(storedListPage()));
			const listServer = await startListServer(listNotifications);

			try {
				const response = await fetch(
					`${listServer.baseUrl}/v1/notifications?limit=10&offset=0&since=1700000000&audience=uk&audience=UK&audience=europe&audience=uk`,
				);

				expect(response.status).toBe(200);
				expect(listNotifications).toHaveBeenCalledWith({
					since: new Date(1700000000 * 1000),
					limit: 10,
					offset: 0,
					audiences: ['uk', 'europe'],
				});
			} finally {
				await listServer.close();
			}
		});

		it('normalizes and deduplicates channel filters', async () => {
			const listNotifications = mock(() => Promise.resolve(storedListPage()));
			const listServer = await startListServer(listNotifications);

			try {
				const response = await fetch(
					`${listServer.baseUrl}/v1/notifications?limit=10&offset=0&since=1700000000&channel=app-push&channel=newsletter&channel=app-push`,
				);

				expect(response.status).toBe(200);
				expect(listNotifications).toHaveBeenCalledWith({
					since: new Date(1700000000 * 1000),
					limit: 10,
					offset: 0,
					channels: ['app-push', 'newsletter'],
				});
			} finally {
				await listServer.close();
			}
		});

		it('expands and forwards status categories', async () => {
			const listNotifications = mock(() => Promise.resolve(storedListPage()));
			const listServer = await startListServer(listNotifications);

			try {
				const response = await fetch(
					`${listServer.baseUrl}/v1/notifications?limit=10&offset=0&since=1700000000&status=sent&status=error`,
				);

				expect(response.status).toBe(200);
				expect(listNotifications).toHaveBeenCalledWith({
					since: new Date(1700000000 * 1000),
					limit: 10,
					offset: 0,
					statuses: ['accepted', 'delivered', 'partially_delivered', 'failed'],
				});
			} finally {
				await listServer.close();
			}
		});

		it.each([
			['alertType=exclusive', ['exclusive']],
			[
				'alertType=sport&alertType=breaking-news&alertType=sport',
				['breaking-news', 'sport'],
			],
			['alertType=none', ['none']],
			['alertType=none&alertType=sport', ['none', 'sport']],
		])(
			'forwards canonical categories alongside search: %s',
			async (query, alertTypes) => {
				const listNotifications = mock(() => Promise.resolve(storedListPage()));
				const listServer = await startListServer(listNotifications);
				try {
					const response = await fetch(
						`${listServer.baseUrl}/v1/notifications?since=1700000000&search=%20election%20&${query}`,
					);
					expect(response.status).toBe(200);
					expect(listNotifications).toHaveBeenCalledWith({
						since: new Date(1700000000 * 1000),
						limit: 10,
						offset: 0,
						search: 'election',
						alertTypes,
					});
				} finally {
					await listServer.close();
				}
			},
		);

		it('defaults to limit 10 / offset 0 when neither is supplied', async () => {
			const listNotifications = mock(() => Promise.resolve(storedListPage()));
			const listServer = await startListServer(listNotifications);

			try {
				const response = await fetch(
					`${listServer.baseUrl}/v1/notifications?since=1700000000`,
				);

				expect(response.status).toBe(200);
				expect(listNotifications).toHaveBeenCalledWith({
					since: new Date(1700000000 * 1000),
					limit: 10,
					offset: 0,
				});

				const body = (await response.json()) as {
					limit: number;
					offset: number;
				};
				expect(body.limit).toBe(10);
				expect(body.offset).toBe(0);
			} finally {
				await listServer.close();
			}
		});
	});

	describe('bad request', () => {
		it('returns 400 for an unknown channel', async () => {
			const listNotifications = mock(() => Promise.resolve(storedListPage()));
			const listServer = await startListServer(listNotifications);

			try {
				const response = await fetch(
					`${listServer.baseUrl}/v1/notifications?channel=push`,
				);

				expect(response.status).toBe(400);
				expect(listNotifications).not.toHaveBeenCalled();
			} finally {
				await listServer.close();
			}
		});

		it('returns 400 for an unknown audience', async () => {
			const listNotifications = mock(() => Promise.resolve(storedListPage()));
			const listServer = await startListServer(listNotifications);

			try {
				const response = await fetch(
					`${listServer.baseUrl}/v1/notifications?audience=unknown`,
				);

				expect(response.status).toBe(400);
				expect(listNotifications).not.toHaveBeenCalled();
			} finally {
				await listServer.close();
			}
		});

		it.each([
			'alertType=unknown',
			'alertType=no-kicker',
			'alertType=sport&alertType=no-kicker',
			'alertType=',
			'alertType=breaking-news&alertType=unknown',
			'alertType=exclusive&alertType=',
			'alertType=Breaking%20news',
		])('rejects invalid categories without listing: %s', async (query) => {
			const listNotifications = mock(() => Promise.resolve(storedListPage()));
			const listServer = await startListServer(listNotifications);
			try {
				const response = await fetch(
					`${listServer.baseUrl}/v1/notifications?${query}`,
				);
				expect(response.status).toBe(400);
				const body = (await response.json()) as {
					error: string;
					message: string;
					requestId: string;
					details: Array<{ path: string }>;
				};
				expect(body).toMatchObject({
					error: 'bad_request',
					message: 'The notification list query parameters are invalid.',
				});
				expect(typeof body.requestId).toBe('string');
				expect(body.details.some(({ path }) => path === '/alertType')).toBe(
					true,
				);
				expect(listNotifications).not.toHaveBeenCalled();
			} finally {
				await listServer.close();
			}
		});
		it.each([
			['blank', '   '],
			['over 200 characters', 'a'.repeat(201)],
		])('returns 400 when search is %s', async (_description, search) => {
			const listNotifications = mock(() => Promise.resolve(storedListPage()));
			const listServer = await startListServer(listNotifications);

			try {
				const response = await fetch(
					`${listServer.baseUrl}/v1/notifications?search=${encodeURIComponent(search)}`,
				);

				expect(response.status).toBe(400);
				const body = (await response.json()) as {
					error: string;
					message: string;
				};
				expect(body.error).toBe('bad_request');
				expect(body.message).toBe(
					'The notification list query parameters are invalid.',
				);
				expect(listNotifications).not.toHaveBeenCalled();
			} finally {
				await listServer.close();
			}
		});

		it.each([
			['an invalid article ID', 'not-an-article-id'],
			[
				'a Guardian URL without an article ID',
				'https://www.theguardian.com/uk',
			],
			[
				'a non-Guardian URL',
				'https://example.com/science/2026/sep/23/northern-lights',
			],
		])('returns 400 for %s', async (_description, articleId) => {
			const listNotifications = mock(() => Promise.resolve(storedListPage()));
			const listServer = await startListServer(listNotifications);

			try {
				const query = new URLSearchParams({ articleId });
				const response = await fetch(
					`${listServer.baseUrl}/v1/notifications?${query}`,
				);
				expect(response.status).toBe(400);
				expect(listNotifications).not.toHaveBeenCalled();
			} finally {
				await listServer.close();
			}
		});

		it('returns 400 when limit is out of the 1–50 range', async () => {
			const listNotifications = mock(() => Promise.resolve(storedListPage()));
			const listServer = await startListServer(listNotifications);

			try {
				const response = await fetch(
					`${listServer.baseUrl}/v1/notifications?limit=51&offset=0&since=1700000000`,
				);

				expect(response.status).toBe(400);
				const body = (await response.json()) as {
					error: string;
					message: string;
				};
				expect(body.error).toBe('bad_request');
				expect(body.message).toBe(
					'The notification list query parameters are invalid.',
				);
				expect(listNotifications).not.toHaveBeenCalled();
			} finally {
				await listServer.close();
			}
		});

		it('returns 400 when only one of limit/offset is supplied', async () => {
			const listNotifications = mock(() => Promise.resolve(storedListPage()));
			const listServer = await startListServer(listNotifications);

			try {
				const response = await fetch(
					`${listServer.baseUrl}/v1/notifications?limit=5&since=1700000000`,
				);

				expect(response.status).toBe(400);
				const body = (await response.json()) as { error: string };
				expect(body.error).toBe('bad_request');
				expect(listNotifications).not.toHaveBeenCalled();
			} finally {
				await listServer.close();
			}
		});

		it('defaults since to 14 days ago when it is missing', async () => {
			let calledWith:
				{ since?: Date; limit?: number; offset?: number } | undefined;
			const listNotifications = mock(
				(options: { since?: Date; limit?: number; offset?: number }) => {
					calledWith = options;
					return Promise.resolve(storedListPage());
				},
			);
			const listServer = await startListServer(listNotifications);

			try {
				const before = Date.now();
				const response = await fetch(`${listServer.baseUrl}/v1/notifications`);
				const after = Date.now();

				expect(response.status).toBe(200);
				expect(listNotifications).toHaveBeenCalledTimes(1);
				expect(calledWith?.limit).toBe(10);
				expect(calledWith?.offset).toBe(0);

				const fourteenDaysMs = 14 * 24 * 60 * 60 * 1000;
				const since = calledWith?.since;
				expect(since).toBeInstanceOf(Date);
				expect(since!.getTime()).toBeGreaterThanOrEqual(
					before - fourteenDaysMs,
				);
				expect(since!.getTime()).toBeLessThanOrEqual(after - fourteenDaysMs);
			} finally {
				await listServer.close();
			}
		});
	});
});

describe('GET /v1/notifications/senders', () => {
	describe('authentication', () => {
		it('blocks unauthenticated GET /v1/notifications/senders', async () => {
			await assertUnauthenticatedRequestBlocked(baseUrl, {
				method: 'GET',
				path: '/v1/notifications/senders',
			});
		});
	});

	describe('permissions', () => {
		it('blocks GET /v1/notifications/senders without the dispatch permission', async () => {
			await assertInsufficientPermissionsRequestBlocked(baseUrl, {
				method: 'GET',
				path: '/v1/notifications/senders',
			});
		});
	});

	describe('happy path', () => {
		it('returns the distinct senders for the given cut-off', async () => {
			const listSenders = mock(() =>
				Promise.resolve([
					'ada.lovelace@guardian.co.uk',
					'editor@guardian.co.uk',
				]),
			);
			const sendersServer = await startSendersServer(listSenders);

			try {
				const response = await fetch(
					`${sendersServer.baseUrl}/v1/notifications/senders?since=1700000000`,
				);

				expect(response.status).toBe(200);
				expect(listSenders).toHaveBeenCalledWith({
					since: new Date(1700000000 * 1000),
				});

				const body = (await response.json()) as { senders: string[] };
				expect(body.senders).toEqual([
					'ada.lovelace@guardian.co.uk',
					'editor@guardian.co.uk',
				]);
			} finally {
				await sendersServer.close();
			}
		});

		it('defaults since to 14 days ago when it is missing', async () => {
			let calledWith: { since?: Date } | undefined;
			const listSenders = mock((options: { since?: Date }) => {
				calledWith = options;
				return Promise.resolve<string[]>([]);
			});
			const sendersServer = await startSendersServer(listSenders);

			try {
				const before = Date.now();
				const response = await fetch(
					`${sendersServer.baseUrl}/v1/notifications/senders`,
				);
				const after = Date.now();

				expect(response.status).toBe(200);
				expect(listSenders).toHaveBeenCalledTimes(1);

				const fourteenDaysMs = 14 * 24 * 60 * 60 * 1000;
				const since = calledWith?.since;
				expect(since).toBeInstanceOf(Date);
				expect(since!.getTime()).toBeGreaterThanOrEqual(
					before - fourteenDaysMs,
				);
				expect(since!.getTime()).toBeLessThanOrEqual(after - fourteenDaysMs);
			} finally {
				await sendersServer.close();
			}
		});
	});

	describe('bad request', () => {
		it('returns 400 when since is not a valid timestamp', async () => {
			const listSenders = mock(() => Promise.resolve<string[]>([]));
			const sendersServer = await startSendersServer(listSenders);

			try {
				const response = await fetch(
					`${sendersServer.baseUrl}/v1/notifications/senders?since=nope`,
				);

				expect(response.status).toBe(400);
				const body = (await response.json()) as { error: string };
				expect(body.error).toBe('bad_request');
				expect(listSenders).not.toHaveBeenCalled();
			} finally {
				await sendersServer.close();
			}
		});
	});
});
