import { describe, expect, it } from 'bun:test';
import { newsletterSegments, NotificationChannel, userAgent } from 'config';
import type { NotificationTestSendRequest } from '../../routers/notifications/schemas/notification-send-request';
import { createDependencies, newsletterItem, testId } from '../test-support';
import { dispatchNewsletterTest } from './dispatch-newsletter-test';

describe('dispatchNewsletterTest', () => {
	it('renders and sends test newsletters directly to normalized recipients', async () => {
		const {
			dependencies,
			loadBrazeClient,
			renderEmail,
			sendBrazeCampaign,
			registerBrazeTestEmailRecipients,
			sendBrazeTestEmail,
		} = createDependencies();
		const request: NotificationTestSendRequest = {
			idempotencyKey: 'test-dispatch',
			sender: 'dispatch-test',
			options: { dryRun: false },
			content: { items: { newsletter: newsletterItem } },
			channels: {
				[NotificationChannel.Newsletter]: {
					audience: {
						type: 'email',
						items: ['Test.User@guardian.co.uk'],
					},
					variants: ['UK', 'US'],
					compose: { items: ['newsletter'], subject: 'Test briefing' },
				},
			},
		};

		const { outcomes } = await dispatchNewsletterTest(
			request,
			testId,
			dependencies,
		);

		expect(renderEmail).toHaveBeenNthCalledWith(1, {
			endpoint: 'https://email-rendering.example.com',
			apiKey: 'test-email-rendering-key',
			userAgent,
			articleUrl: newsletterItem.link,
			newsletterId: newsletterSegments.UK.emailRenderingNewsletterId,
			headlineOverride: newsletterItem.title,
			previewText: newsletterItem.body,
			hideKicker: true,
			timeoutMs: 10_000,
		});
		expect(renderEmail).toHaveBeenNthCalledWith(2, {
			endpoint: 'https://email-rendering.example.com',
			apiKey: 'test-email-rendering-key',
			userAgent,
			articleUrl: newsletterItem.link,
			newsletterId: newsletterSegments.US.emailRenderingNewsletterId,
			headlineOverride: newsletterItem.title,
			previewText: newsletterItem.body,
			hideKicker: true,
			timeoutMs: 10_000,
		});
		expect(loadBrazeClient).toHaveBeenCalledTimes(1);
		expect(registerBrazeTestEmailRecipients).toHaveBeenCalledWith({
			recipientEmails: ['test.user@guardian.co.uk'],
			timeoutMs: 10_000,
		});
		expect(sendBrazeTestEmail).toHaveBeenCalledTimes(2);
		expect(sendBrazeTestEmail).toHaveBeenCalledWith({
			appId: 'test-app-id',
			from: 'dev testing <dev-testing@email.theguardian.com>',
			replyTo: 'NO_REPLY_TO',
			recipientEmails: ['test.user@guardian.co.uk'],
			html: '<html>Rendered newsletter</html>',
			subject: 'Test briefing',
			timeoutMs: 10_000,
		});
		expect(sendBrazeCampaign).not.toHaveBeenCalled();
		expect(outcomes).toEqual([
			{
				requested: { channel: 'newsletter', segment: 'UK' },
				resolved: {
					channel: 'newsletter',
					emailRenderingId: newsletterSegments.UK.emailRenderingNewsletterId,
				},
				status: 'success',
				providerRef: 'test-dispatch-123',
				failureReason: null,
				providerStatusCode: 201,
			},
			{
				requested: { channel: 'newsletter', segment: 'US' },
				resolved: {
					channel: 'newsletter',
					emailRenderingId: newsletterSegments.US.emailRenderingNewsletterId,
				},
				status: 'success',
				providerRef: 'test-dispatch-123',
				failureReason: null,
				providerStatusCode: 201,
			},
		]);
	});

	it('forwards and records a liveblog block id', async () => {
		const { dependencies, renderEmail, sendBrazeTestEmail } =
			createDependencies();
		const blockId = '5dd7ca0f8f080fd59fb15354';
		const articleUrl = `${newsletterItem.link}#block-${blockId}`;
		renderEmail.mockResolvedValue(`
			<a href="https://www.theguardian.com/live/blog?page=with:block-${blockId}&amp;##braze_utm###block-${blockId}">Live update</a>
			<a href="https://support.theguardian.com?##braze_utm##">Support us</a>
		`);
		const request: NotificationTestSendRequest = {
			idempotencyKey: 'test-liveblog-block',
			sender: 'dispatch-test',
			options: { dryRun: false },
			content: {
				items: {
					newsletter: { ...newsletterItem, link: articleUrl },
				},
			},
			channels: {
				[NotificationChannel.Newsletter]: {
					audience: {
						type: 'email',
						items: ['test.user@guardian.co.uk'],
					},
					variants: ['UK'],
					compose: { items: ['newsletter'], subject: 'Test briefing' },
				},
			},
		};

		const { outcomes } = await dispatchNewsletterTest(
			request,
			testId,
			dependencies,
		);

		expect(renderEmail).toHaveBeenCalledWith(
			expect.objectContaining({ articleUrl, blockId }),
		);
		expect(sendBrazeTestEmail).toHaveBeenCalledWith(
			expect.objectContaining({
				html: `
			<a href="https://www.theguardian.com/live/blog?page=with:block-${blockId}#block-${blockId}">Live update</a>
			<a href="https://support.theguardian.com">Support us</a>
		`,
			}),
		);
		expect(outcomes[0]?.resolved).toEqual({
			channel: 'newsletter',
			emailRenderingId: newsletterSegments.UK.emailRenderingNewsletterId,
			blockId,
		});
	});

	it('renders, registers and sends even when dryRun is set (gated by the orchestrator)', async () => {
		const {
			dependencies,
			renderEmail,
			registerBrazeTestEmailRecipients,
			sendBrazeTestEmail,
		} = createDependencies();
		const request: NotificationTestSendRequest = {
			idempotencyKey: 'test-dry-run',
			sender: 'dispatch-test',
			options: { dryRun: true },
			content: { items: { newsletter: newsletterItem } },
			channels: {
				[NotificationChannel.Newsletter]: {
					audience: {
						type: 'email',
						items: ['test.user@guardian.co.uk'],
					},
					variants: ['UK', 'US'],
					compose: { items: ['newsletter'], subject: 'Test briefing' },
				},
			},
		};

		await dispatchNewsletterTest(request, testId, dependencies);

		expect(renderEmail).toHaveBeenCalledTimes(2);
		expect(registerBrazeTestEmailRecipients).toHaveBeenCalledTimes(1);
		expect(sendBrazeTestEmail).toHaveBeenCalledTimes(2);
	});
});
