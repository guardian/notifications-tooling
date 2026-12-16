# Backend

See the [root README](../../../README.md#run-locally) for how to run this app
locally, including the login tool and permissions setup required for authorised
endpoints and the required Janus credentials.

## Environment variables

Locally, aplication environment variables are read from the CODE SSM namespace
using the `composer` AWS profile, but the gitignored `.env` or `.env.local` files
in this package may define a local override for any of the variables in `.env.example` when needed.

The links shown in the Dispatch information modal are stored in SSM Parameter
Store under the following paths:

| Environment | User guide                                             | Issue reporting and feedback                              |
| ----------- | ------------------------------------------------------ | --------------------------------------------------------- |
| CODE        | `/CODE/notifications/dispatch/dispatch-user-guide-url` | `/CODE/notifications/dispatch/dispatch-feedback-form-url` |
| PROD        | `/PROD/notifications/dispatch/dispatch-user-guide-url` | `/PROD/notifications/dispatch/dispatch-feedback-form-url` |

For local development, these values default to the CODE parameters and can be
overridden with the `DISPATCH_USER_GUIDE_URL` and
`DISPATCH_FEEDBACK_FORM_URL` environment variables.

### Newsletter channel configuration

- `BRAZE_API_KEY` needs the Braze `campaigns.trigger.send`, `users.track`, and
  `messages.send` permissions.
- `BRAZE_REST_ENDPOINT` is the Braze REST instance URL.
- `BRAZE_APP_ID` identifies the Braze app used for direct test emails.
- `BRAZE_TEST_EMAIL_FROM` is the approved sender used for direct test emails. It
  defaults to `dev testing <dev-testing@email.theguardian.com>`.
- `BRAZE_TEST_EMAIL_REPLY_TO` is an email address or Braze's `NO_REPLY_TO`
  sentinel. It defaults to `NO_REPLY_TO`, which omits the Reply-To header.
- `EMAIL_RENDERING_ENDPOINT` is the base URL of the email-rendering service.
- `EMAIL_RENDERING_API_KEY` is the API key for requests to the email-rendering service.


UK, US, and AU newsletter labels, email-rendering newsletter IDs, and Braze
campaign IDs are configured in `src/packages/config/audiences.ts`. The public
segment key, display label, and downstream IDs are independent values.

The audience configuration and environment variables for the CODE and PROD
stages use two separate Braze "Workspaces":

| Stage | Braze workspace |
| ----- | --------------- |
| CODE  | "B2C - Dev"     |
| PROD  | "B2C - Live"    |

Campaign IDs in `audiences.ts` point to campaigns defined with the associated
workspace and the `BRAZE_API_KEY` and `BRAZE_APP_ID` are tied to the workspace
for the stages.
In effect, it should not be possible to send out messages to a
campaign in workspace the Stage is not intended for, just by referencing the
campaign id.

#### Email-rendering service

The [email-rendering api](https://github.com/guardian/email-rendering) is used to the content of email alerts.

Requests to this api require an API key stored in secrets manager:

| Stage | Secret                                                   |
| ----- | -------------------------------------------------------- |
| CODE  | `/CODE/notifications/dispatch/email-rendering-api-key`   |
| PROD  | `/PROD/notifications/dispatch/email-rendering-api-key`   |


The deployed Lambda can read its own stage's secret. For local development the
key is read from the CODE secret or can be overridden with the
`EMAIL_RENDERING_API_KEY` environment variable.

### App alert channel configuration

The definitions defining the topics available to be sent as App Alerts for CODE
and PROD are defined in `src/packages/config/audiences.ts`

The mobile-n10n client receives the translated topic and content request and
posts it to mobile-n10n's `POST /push/topic`.

`POST /v1/notifications` validates and dispatches app-push requests to the
mobile-n10n client. For newsletter segments it renders the selected article
through email-rendering and triggers the mapped Braze campaign.

## Test email behaviour

`POST /v1/notification-tests` accepts any syntactically valid email address,
with up to 20 recipients per request. The plan's `variants` field selects one or
more newsletter rendering configurations. The current email-rendering
endpoint supports one article. Access remains protected by Panda authentication
and the `dispatch_access` permission; the recipient policy must be reviewed
before production. Each selected variant is rendered and sent through Braze's
`/messages/send` endpoint; the production campaign is not triggered. Recipient
addresses are normalized to lowercase.
After all selected variants render, the client creates or updates the
stable alias-only test profiles once under the `dispatch-tool-test-email` alias
label through `/users/track`, then sends each rendered variant. Braze matches
that alias, not an existing profile's email, so a separate same-email test
profile may be created intentionally. Braze
processes profile updates asynchronously, so the first send to a new address may
not be delivered until the profile has propagated; subsequent sends reuse the
same alias. Dispatch intentionally sends immediately without a fixed delay or
automatic retry. A successful API response confirms Braze accepted the calls,
not inbox delivery. If a first send does not arrive, allow time for the new
profile to propagate before retrying.

See the [Braze test email send flow](../../../docs/braze/braze-test-email-send-flow.md)
for the runtime sequence and failure behaviour, and
[Braze test email delivery options](../../../docs/braze/braze-test-email-delivery-options.md)
for the alternatives and rationale. Scheduled delivery is not accepted by the
test endpoint. A dry run renders every selected variant without registering
recipients or sending messages through Braze.
