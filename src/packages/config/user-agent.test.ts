import { describe, expect, it } from 'bun:test';
import { toUserAgent } from './user-agent';

describe('toUserAgent', () => {
	it('formats the stage, stack and app as Gu-{STAGE}-{STACK}::{APP}', () => {
		expect(
			toUserAgent({ STACK: 'notifications', APP: 'dispatch', STAGE: 'CODE' }),
		).toBe('Gu-CODE-notifications::dispatch');
	});
});
