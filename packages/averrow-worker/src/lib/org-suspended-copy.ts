// The customer-facing "organization suspended" text for API responses — the
// same copy the login page shows for `?error=org_suspended`
// (@averrow/shared AUTH_ERROR_COPY). Read at call time, not at module load,
// so modules that merely import middleware/auth (and tests that mock
// @averrow/shared partially) never evaluate it.

import { AUTH_ERROR_COPY } from "@averrow/shared";

/** API error text for a request against a suspended org. */
export function orgSuspendedError(): string {
  return AUTH_ERROR_COPY.org_suspended;
}
