import { describe, expect, it } from 'bun:test';
import { channelConstraintsResponseSchema } from '../../../frontend/src/schemas';
import { installPandaAuthMock } from '../../utils/test-utils/panda-auth';

// The router imports Panda verification, so stub it before the router is loaded.
installPandaAuthMock();
const { channelConstraints } = await import('./index');

describe('channel constraints frontend contract', () => {
	it('is accepted by the frontend response schema', () => {
		expect(channelConstraintsResponseSchema.parse(channelConstraints)).toEqual(
			channelConstraints,
		);
	});
});
