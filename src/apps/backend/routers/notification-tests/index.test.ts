import { afterAll, beforeAll, describe, expect, it, mock } from 'bun:test';
import { dispatchOrigin } from 'config';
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

installPandaAuthMock();
installPermissionsStoreMock();
installDatabaseMock();
const { startTestServer } = await import('../../utils/test-utils/server');
const { createNotificationTestsRouter } = await import('.');

let server: TestServer;
let baseUrl: string;

const validTestRequest = () => ({
	idempotencyKey: 'test-newsletter-2026-07-31',
	sender: 'notifications-tooling-spa/v1',
	content: {
		items: {
			lead: {
				type: 'newsletter',
				title: 'Morning briefing',
				body: "Today's lead story.",
				link: 'https://www.theguardian.com/world/2026/jul/31/morning-briefing',
			},
		},
	},
	channels: {
		newsletter: {
			audience: {
				type: 'email',
				items: ['editor@theguardian.com'],
			},
			variants: ['UK'],
			compose: { items: ['lead'], subject: '[TEST] Morning briefing' },
		},
	},
});

beforeAll(async () => {
	authenticateRequests();
	grantPermissions([
		UserPermissions.DispatchAccess,
		UserPermissions.SendNotification,
	]);
	const app = express();
	app.use(httpLogger);
	app.use(express.json());
	app.use(
		'/v1/notification-tests',
		createNotificationTestsRouter(
			mock(() => Promise.resolve({ newsletter: [], appPush: [] })),
			mockNotificationStore({ notification: { kind: 'test' } }),
		),
	);
	server = await startTestServer(app);
	baseUrl = server.baseUrl;
});

afterAll(async () => {
	await server.close();
});

const postTest = (body: unknown) =>
	fetch(`${baseUrl}/v1/notification-tests`, {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify(body),
	});

describe('POST /v1/notification-tests', () => {
	it('blocks unauthenticated requests', async () => {
		await assertUnauthenticatedRequestBlocked(baseUrl, {
			method: 'POST',
			path: '/v1/notification-tests',
		});
	});

	it('blocks requests without the dispatch permission', async () => {
		await assertInsufficientPermissionsRequestBlocked(baseUrl, {
			method: 'POST',
			path: '/v1/notification-tests',
			body: validTestRequest(),
		});
	});

	it('accepts a same-origin request with a matching CSRF token', async () => {
		const response = await fetch(`${baseUrl}/v1/notification-tests`, {
			method: 'POST',
			headers: {
				'content-type': 'application/json',
				origin: dispatchOrigin,
				cookie: `${CSRF_COOKIE_NAME}=a-valid-token`,
				[CSRF_HEADER_NAME]: 'a-valid-token',
			},
			body: JSON.stringify(validTestRequest()),
		});

		expect(response.status).toBe(202);
	});

	it('rejects a request from another origin', async () => {
		const response = await fetch(`${baseUrl}/v1/notification-tests`, {
			method: 'POST',
			headers: {
				'content-type': 'application/json',
				origin: 'https://composer.gutools.co.uk',
			},
			body: JSON.stringify(validTestRequest()),
		});

		expect(response.status).toBe(403);
		expect(((await response.json()) as { error: string }).error).toBe(
			'origin_not_allowed',
		);
	});

	it('rejects a token that does not match the cookie', async () => {
		const response = await fetch(`${baseUrl}/v1/notification-tests`, {
			method: 'POST',
			headers: {
				'content-type': 'application/json',
				'x-csrf-token': 'forged',
			},
			body: JSON.stringify(validTestRequest()),
		});

		expect(response.status).toBe(403);
		expect(((await response.json()) as { error: string }).error).toBe(
			'csrf_token_invalid',
		);
	});

	it('rejects a form-encoded body', async () => {
		const response = await fetch(`${baseUrl}/v1/notification-tests`, {
			method: 'POST',
			headers: { 'content-type': 'application/x-www-form-urlencoded' },
			body: new URLSearchParams({ articleUrl: 'x' }).toString(),
		});

		expect(response.status).toBe(415);
		expect(((await response.json()) as { error: string }).error).toBe(
			'unsupported_media_type',
		);
	});

	it('accepts and dispatches a direct email test', async () => {
		const dispatchRequest = mock(() =>
			Promise.resolve({ newsletter: [], appPush: [] }),
		);
		const app = express();
		app.use(httpLogger);
		app.use(express.json());
		app.use(
			'/v1/notification-tests',
			createNotificationTestsRouter(
				dispatchRequest,
				mockNotificationStore({ notification: { kind: 'test' } }),
			),
		);
		const dispatchServer = await startTestServer(app);

		try {
			const response = await fetch(
				`${dispatchServer.baseUrl}/v1/notification-tests`,
				{
					method: 'POST',
					headers: { 'content-type': 'application/json' },
					body: JSON.stringify(validTestRequest()),
				},
			);
			const body = (await response.json()) as {
				id: string;
				kind: string;
				status: string;
				dryRun: boolean;
				dispatches: unknown[];
			};

			expect(response.status).toBe(202);
			expect(body.dryRun).toBe(false);
			expect(dispatchRequest).toHaveBeenCalledWith(
				{
					...validTestRequest(),
					options: { dryRun: false },
				},
				expect.any(String),
				expect.any(String),
			);
			expect(typeof body.id).toBe('string');
			expect(body.kind).toBe('test');
			expect(body.status).toBe('accepted');
			expect(body.dispatches).toEqual([]);
		} finally {
			await dispatchServer.close();
		}
	});

	it('preserves dry-run mode in dispatch and the acceptance response', async () => {
		const dispatchRequest = mock(() =>
			Promise.resolve({ newsletter: [], appPush: [] }),
		);
		const app = express();
		app.use(httpLogger);
		app.use(express.json());
		app.use(
			'/v1/notification-tests',
			createNotificationTestsRouter(
				dispatchRequest,
				mockNotificationStore({ notification: { kind: 'test' } }),
			),
		);
		const dispatchServer = await startTestServer(app);

		try {
			const request = {
				...validTestRequest(),
				options: { dryRun: true },
			};
			const response = await fetch(
				`${dispatchServer.baseUrl}/v1/notification-tests`,
				{
					method: 'POST',
					headers: { 'content-type': 'application/json' },
					body: JSON.stringify(request),
				},
			);
			const body = (await response.json()) as { dryRun: boolean };

			expect(response.status).toBe(202);
			expect(dispatchRequest).toHaveBeenCalledWith(
				request,
				expect.any(String),
				expect.any(String),
			);
			expect(body.dryRun).toBe(true);
		} finally {
			await dispatchServer.close();
		}
	});

	it('accepts and dispatches an internal test app-push', async () => {
		const dispatchRequest = mock(() =>
			Promise.resolve({ newsletter: [], appPush: [] }),
		);
		const app = express();
		app.use(httpLogger);
		app.use(express.json());
		app.use(
			'/v1/notification-tests',
			createNotificationTestsRouter(
				dispatchRequest,
				mockNotificationStore({ notification: { kind: 'test' } }),
			),
		);
		const dispatchServer = await startTestServer(app);

		try {
			const request = {
				idempotencyKey: 'test-push-2026-07-31',
				sender: 'notifications-tooling-spa/v1',
				content: {
					items: {
						lead: {
							type: 'app-push',
							title: 'Breaking news',
							body: 'Historic global climate deal reached at the COP summit',
							link: 'https://www.theguardian.com/world/2026/jul/31/climate',
						},
					},
				},
				channels: {
					'app-push': {
						audience: {
							type: 'topic',
							items: [{ type: 'test', name: 'test' }],
						},
						compose: { use: 'lead' },
					},
				},
			};
			const response = await fetch(
				`${dispatchServer.baseUrl}/v1/notification-tests`,
				{
					method: 'POST',
					headers: { 'content-type': 'application/json' },
					body: JSON.stringify(request),
				},
			);
			const body = (await response.json()) as {
				id: string;
				kind: string;
			};

			expect(response.status).toBe(202);
			expect(dispatchRequest).toHaveBeenCalledWith(
				{ ...request, options: { dryRun: false } },
				expect.any(String),
				expect.any(String),
			);
			expect(typeof body.id).toBe('string');
			expect(body.kind).toBe('test');
		} finally {
			await dispatchServer.close();
		}
	});

	it('persists the test and exposes the recorded dispatches', async () => {
		const dispatchRequest = mock(() =>
			Promise.resolve({
				newsletter: [
					{
						requested: { channel: 'newsletter' as const, segment: 'UK' },
						resolved: {
							channel: 'newsletter' as const,
							emailRenderingId: 'newsletter-uk',
						},
						status: 'success' as const,
						providerRef: 'dispatch-1',
						failureReason: null,
						providerStatusCode: null,
					},
				],
				appPush: [],
			}),
		);
		const store = mockNotificationStore({
			notification: { kind: 'test' },
			dispatches: [
				{
					id: 'd1',
					notificationId: '00000000-0000-0000-0000-000000000000',
					channel: 'newsletter',
					requested: { channel: 'newsletter', segment: 'UK' },
					resolved: {
						channel: 'newsletter',
						emailRenderingId: 'newsletter-uk',
					},
					providerRef: 'dispatch-1',
					status: 'success',
					failureReason: null,
					providerStatusCode: null,
					createdAt: new Date(0),
					updatedAt: new Date(0),
				},
			],
		});
		const app = express();
		app.use(httpLogger);
		app.use(express.json());
		app.use(
			'/v1/notification-tests',
			createNotificationTestsRouter(dispatchRequest, store),
		);
		const dispatchServer = await startTestServer(app);

		try {
			const response = await fetch(
				`${dispatchServer.baseUrl}/v1/notification-tests`,
				{
					method: 'POST',
					headers: { 'content-type': 'application/json' },
					body: JSON.stringify(validTestRequest()),
				},
			);

			// Every target succeeded, so the test send reads as created + delivered.
			expect(response.status).toBe(201);
			const body = (await response.json()) as {
				id: string;
				status: string;
				dispatches: Array<Record<string, unknown>>;
			};

			expect(body.status).toBe('delivered');
			expect(store.create).toHaveBeenCalledWith(
				expect.objectContaining({
					idempotencyKey: 'test-newsletter-2026-07-31',
				}),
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
					channel: 'newsletter',
					requested: { channel: 'newsletter', segment: 'UK' },
					resolved: {
						channel: 'newsletter',
						emailRenderingId: 'newsletter-uk',
					},
					status: 'success',
					providerRef: 'dispatch-1',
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

	describe('provider failures surface as the documented HTTP codes', () => {
		// Dispatch that throws before any outcome is recorded (a config, SSM, or
		// DB failure) leaves the row flagged failed and returns it, not a 202.
		const startFailingServer = (
			rejection: Error,
			store = mockNotificationStore({ notification: { kind: 'test' } }),
		) => {
			const app = express();
			app.use(httpLogger);
			app.use(express.json());
			app.use(
				'/v1/notification-tests',
				createNotificationTestsRouter(
					mock(() => Promise.reject(rejection)),
					store,
				),
			);
			app.use(errorMiddleware);
			return startTestServer(app);
		};

		it('records the row as failed and returns a 502 when dispatch throws before recording outcomes', async () => {
			const store = mockNotificationStore({ notification: { kind: 'test' } });
			const dispatchServer = await startFailingServer(
				new BrazeApiError('test email send', 'http_error', 503),
				store,
			);

			try {
				const response = await fetch(
					`${dispatchServer.baseUrl}/v1/notification-tests`,
					{
						method: 'POST',
						headers: { 'content-type': 'application/json' },
						body: JSON.stringify(validTestRequest()),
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
	});

	it('rejects segment audiences', async () => {
		const request = validTestRequest();
		request.channels.newsletter.audience = {
			type: 'segment',
			items: ['UK'],
		};

		const response = await postTest(request);
		expect(response.status).toBe(400);

		const body = (await response.json()) as {
			error: string;
			message: string;
			details: Array<{ code: string; path: string; message: string }>;
		};
		expect(body.error).toBe('bad_request');
		expect(body.message).toBe('The request body is malformed.');
		expect(body.details.length).toBeGreaterThan(0);
		const [firstDetail] = body.details;
		expect(typeof firstDetail?.code).toBe('string');
		expect(typeof firstDetail?.path).toBe('string');
		expect(typeof firstDetail?.message).toBe('string');
	});
});
