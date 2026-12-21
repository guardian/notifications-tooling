import { describe, expect, it } from 'bun:test';
import { newsletterSegments, NotificationChannel, userAgent } from 'config';
import { BrazeApiError } from 'services';
import type { NotificationSendRequest } from '../../routers/notifications/schemas/notification-send-request';
import { dispatchNotification } from '../dispatch-notification';
import {
	baseRequest,
	createdByEmail,
	createDependencies,
	newsletterItem,
	notificationId,
} from '../test-support';
import {
	dispatchNewsletter,
	resolveNewsletterDispatch,
} from './dispatch-newsletter';

describe('dispatchNotification (newsletter channel)', () => {
	it('renders each newsletter segment and sends it through Braze', async () => {
		const { dependencies, loadBrazeClient, renderEmail, sendBrazeCampaign } =
			createDependencies();
		const request: NotificationSendRequest = {
			...baseRequest,
			content: { items: { lead: newsletterItem } },
			channels: {
				[NotificationChannel.Newsletter]: {
					audience: {
						type: 'segment',
						items: ['UK', 'US'],
					},
					compose: { items: ['lead'], subject: 'Daily briefing' },
				},
			},
		};

		const outcomes = await dispatchNotification(
			request,
			notificationId,
			createdByEmail,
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
		expect(sendBrazeCampaign).toHaveBeenNthCalledWith(1, {
			campaignId: newsletterSegments.UK.brazeCampaignId,
			html: '<html>Rendered newsletter</html>',
			subject: 'Daily briefing',
			timeoutMs: 10_000,
		});
		expect(sendBrazeCampaign).toHaveBeenNthCalledWith(2, {
			campaignId: newsletterSegments.US.brazeCampaignId,
			html: '<html>Rendered newsletter</html>',
			subject: 'Daily briefing',
			timeoutMs: 10_000,
		});
		expect(outcomes.newsletter).toEqual([
			{
				requested: { channel: 'newsletter', segment: 'UK' },
				resolved: {
					channel: 'newsletter',
					brazeCampaignId: newsletterSegments.UK.brazeCampaignId,
					emailRenderingId: newsletterSegments.UK.emailRenderingNewsletterId,
				},
				status: 'success',
				providerRef: 'dispatch-123',
				failureReason: null,
				providerStatusCode: 201,
			},
			{
				requested: { channel: 'newsletter', segment: 'US' },
				resolved: {
					channel: 'newsletter',
					brazeCampaignId: newsletterSegments.US.brazeCampaignId,
					emailRenderingId: newsletterSegments.US.emailRenderingNewsletterId,
				},
				status: 'success',
				providerRef: 'dispatch-123',
				failureReason: null,
				providerStatusCode: 201,
			},
		]);
	});

	it('forwards and records a liveblog block id', async () => {
		const { dependencies, renderEmail } = createDependencies();
		const blockId = '5dd7ca0f8f080fd59fb15354';
		const articleUrl = `${newsletterItem.link}?page=with:block-${blockId}`;
		const request: NotificationSendRequest = {
			...baseRequest,
			content: {
				items: { lead: { ...newsletterItem, link: articleUrl } },
			},
			channels: {
				[NotificationChannel.Newsletter]: {
					audience: { type: 'segment', items: ['UK'] },
					compose: { items: ['lead'], subject: 'Daily briefing' },
				},
			},
		};

		const outcomes = await dispatchNotification(
			request,
			notificationId,
			createdByEmail,
			dependencies,
		);

		expect(renderEmail).toHaveBeenCalledWith(
			expect.objectContaining({ articleUrl, blockId }),
		);
		expect(outcomes.newsletter[0]?.resolved).toEqual({
			channel: 'newsletter',
			brazeCampaignId: newsletterSegments.UK.brazeCampaignId,
			emailRenderingId: newsletterSegments.UK.emailRenderingNewsletterId,
			blockId,
		});
	});

	it('records the Braze HTTP status on a failed segment while still sending the others', async () => {
		const { dependencies, sendBrazeCampaign } = createDependencies();
		const brazeError = new BrazeApiError('campaign trigger', 'http_error', 502);
		let call = 0;
		sendBrazeCampaign.mockImplementation(() => {
			call += 1;
			return call === 1
				? Promise.resolve({
						message: 'success',
						dispatch_id: 'dispatch-123',
						status: 201,
					})
				: Promise.reject(brazeError);
		});
		const request: NotificationSendRequest = {
			...baseRequest,
			content: { items: { lead: newsletterItem } },
			channels: {
				[NotificationChannel.Newsletter]: {
					audience: { type: 'segment', items: ['UK', 'US'] },
					compose: { items: ['lead'], subject: 'Daily briefing' },
				},
			},
		};

		const { outcomes, error } = await dispatchNewsletter(
			resolveNewsletterDispatch(request),
			notificationId,
			dependencies,
		);

		// Both segments are attempted even though the second one failed.
		expect(sendBrazeCampaign).toHaveBeenCalledTimes(2);
		expect(outcomes).toEqual([
			{
				requested: { channel: 'newsletter', segment: 'UK' },
				resolved: {
					channel: 'newsletter',
					brazeCampaignId: newsletterSegments.UK.brazeCampaignId,
					emailRenderingId: newsletterSegments.UK.emailRenderingNewsletterId,
				},
				status: 'success',
				providerRef: 'dispatch-123',
				failureReason: null,
				providerStatusCode: 201,
			},
			{
				requested: { channel: 'newsletter', segment: 'US' },
				resolved: {
					channel: 'newsletter',
					brazeCampaignId: newsletterSegments.US.brazeCampaignId,
					emailRenderingId: newsletterSegments.US.emailRenderingNewsletterId,
				},
				status: 'failure',
				providerRef: null,
				failureReason: 'http_error',
				providerStatusCode: 502,
			},
		]);
		expect(error).toBe(brazeError);
	});
});
