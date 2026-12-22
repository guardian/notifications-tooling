import { type Env, env } from './env';

/** Identifies this deployment to downstream services, e.g. `Gu-CODE-notifications::dispatch`. */
export const toUserAgent = ({
	STACK,
	APP,
	STAGE,
}: Pick<Env, 'STACK' | 'APP' | 'STAGE'>): string =>
	`Gu-${STAGE}-${STACK}::${APP}`;

export const userAgent = toUserAgent(env);
