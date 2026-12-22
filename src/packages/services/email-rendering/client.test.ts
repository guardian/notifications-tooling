import { afterEach, describe, expect, it, mock, spyOn } from 'bun:test';
import { renderEmail } from './client';

afterEach(() => {
	mock.restore();
});

describe('renderEmail', () => {
	it('renders an article using the selected newsletter id', () => {
		const timeoutSignal = new AbortController().signal;
		const timeout = spyOn(AbortSignal, 'timeout').mockReturnValue(
			timeoutSignal,
		);
		const fetcher = spyOn(globalThis, 'fetch').mockResolvedValue(
			Response.json({ body: '<html>Rendered</html>' }),
		);

		expect(
			renderEmail({
				endpoint: 'https://email-rendering.example.com',
				apiKey: 'test-api-key',
				userAgent: 'Gu-TEST-notifications::dispatch',
				articleUrl:
					'https://www.theguardian.com/world/2026/jul/22/example-story',
				blockId: 'liveblog-block-id',
				newsletterId: 'breaking-news-uk',
				headlineOverride: 'Breaking news headline',
				previewText: 'A summary of the breaking news.',
				timeoutMs: 10_000,
			}),
		).resolves.toBe('<html>Rendered</html>');
		expect(timeout).toHaveBeenCalledWith(10_000);
		expect(fetcher).toHaveBeenCalledWith(
			new URL(
				'https://email-rendering.example.com/notification/world/2026/jul/22/example-story.json',
			),
			{
				method: 'POST',
				headers: {
					'Content-Type': 'application/json',
					'x-gu-api-key': 'test-api-key',
					'User-Agent': 'Gu-TEST-notifications::dispatch',
				},
				body: JSON.stringify({
					blockId: 'liveblog-block-id',
					newsletterId: 'breaking-news-uk',
					headlineOverride: 'Breaking news headline',
					previewText: 'A summary of the breaking news.',
				}),
				signal: timeoutSignal,
			},
		);
	});

	it('serializes hideKicker when provided', async () => {
		const timeoutSignal = new AbortController().signal;
		spyOn(AbortSignal, 'timeout').mockReturnValue(timeoutSignal);
		const fetcher = spyOn(globalThis, 'fetch').mockResolvedValue(
			Response.json({ body: '<html>Rendered</html>' }),
		);

		await renderEmail({
			endpoint: 'https://email-rendering.example.com',
			apiKey: 'test-api-key',
			userAgent: 'Gu-TEST-notifications::dispatch',
			articleUrl: 'https://www.theguardian.com/world/2026/jul/22/example-story',
			newsletterId: 'breaking-news-uk',
			headlineOverride: 'Breaking news headline',
			previewText: 'A summary of the breaking news.',
			hideKicker: true,
			timeoutMs: 10_000,
		});

		expect(fetcher).toHaveBeenCalledWith(
			new URL(
				'https://email-rendering.example.com/notification/world/2026/jul/22/example-story.json',
			),
			{
				method: 'POST',
				headers: {
					'Content-Type': 'application/json',
					'x-gu-api-key': 'test-api-key',
					'User-Agent': 'Gu-TEST-notifications::dispatch',
				},
				body: JSON.stringify({
					newsletterId: 'breaking-news-uk',
					headlineOverride: 'Breaking news headline',
					previewText: 'A summary of the breaking news.',
					hideKicker: true,
				}),
				signal: timeoutSignal,
			},
		);
	});

	it('throws a safe error when rendering fails', () => {
		spyOn(globalThis, 'fetch').mockResolvedValue(
			new Response('sensitive response', { status: 500 }),
		);

		expect(
			renderEmail({
				endpoint: 'https://email-rendering.example.com',
				apiKey: 'test-api-key',
				userAgent: 'Gu-TEST-notifications::dispatch',
				articleUrl: 'https://www.theguardian.com/world/example-story',
				newsletterId: 'breaking-news-uk',
				headlineOverride: 'Breaking news headline',
				previewText: 'A summary of the breaking news.',
				timeoutMs: 10_000,
			}),
		).rejects.toThrow('Email rendering failed with status 500.');
	});

	it('classifies an unauthorised response as an http error with its status', async () => {
		spyOn(globalThis, 'fetch').mockResolvedValue(
			new Response('invalid api key', { status: 403 }),
		);

		try {
			await renderEmail({
				endpoint: 'https://email-rendering.example.com',
				apiKey: 'test-api-key',
				userAgent: 'Gu-TEST-notifications::dispatch',
				articleUrl: 'https://www.theguardian.com/world/example-story',
				newsletterId: 'breaking-news-uk',
				headlineOverride: 'Breaking news headline',
				previewText: 'A summary of the breaking news.',
				timeoutMs: 10_000,
			});
			expect.unreachable();
		} catch (error) {
			expect(error).toMatchObject({
				name: 'EmailRenderingError',
				reason: 'http_error',
				status: 403,
				message: 'Email rendering failed with status 403.',
			});
		}
	});

	it('classifies rendering timeouts', async () => {
		const timeoutError = new Error('request timed out');
		timeoutError.name = 'TimeoutError';
		spyOn(globalThis, 'fetch').mockRejectedValue(timeoutError);

		try {
			await renderEmail({
				endpoint: 'https://email-rendering.example.com',
				apiKey: 'test-api-key',
				userAgent: 'Gu-TEST-notifications::dispatch',
				articleUrl: 'https://www.theguardian.com/world/example-story',
				newsletterId: 'breaking-news-uk',
				headlineOverride: 'Breaking news headline',
				previewText: 'A summary of the breaking news.',
				timeoutMs: 10_000,
			});
			expect.unreachable();
		} catch (error) {
			expect(error).toMatchObject({
				name: 'EmailRenderingError',
				reason: 'timeout',
			});
		}
	});

	it('classifies malformed rendering responses', async () => {
		spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ body: '' }));

		try {
			await renderEmail({
				endpoint: 'https://email-rendering.example.com',
				apiKey: 'test-api-key',
				userAgent: 'Gu-TEST-notifications::dispatch',
				articleUrl: 'https://www.theguardian.com/world/example-story',
				newsletterId: 'breaking-news-uk',
				headlineOverride: 'Breaking news headline',
				previewText: 'A summary of the breaking news.',
				timeoutMs: 10_000,
			});
			expect.unreachable();
		} catch (error) {
			expect(error).toMatchObject({
				name: 'EmailRenderingError',
				reason: 'invalid_response',
			});
		}
	});
});
