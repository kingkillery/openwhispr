// Stored rather than kept in memory: signing in always crosses a reload, both here
// and again for Google, Microsoft, Apple and SSO (applySessionTokenAndRefresh in main.js).
export const SIGN_IN_PROMPTED_AT_KEY = "signInPromptedAt";

/**
 * Sign-in prompts across the app call this. This build has no account service
 * (see useAuth), so there is no sign-in screen to route to: the request is
 * dropped, leaving the guest flag and every setting as they were.
 */
export function requestSignIn(): void {}
