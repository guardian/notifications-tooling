import { getSecretValue } from 'config/ssm';
import { z } from 'zod';

const apiKeySchema = z.string().trim().min(1);

export const getEmailRenderingApiKey = (): Promise<string> =>
	getSecretValue('EMAIL_RENDERING_API_KEY', (value) =>
		apiKeySchema.parse(value),
	);
