/** The router's own pages: the sign-in page and what a sign-in can end in. */

const escapeHtml = (value: string) =>
  value.replace(
    /[&<>"']/g,
    (char) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char] ?? char,
  );

function page(title: string, body: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)} · Padcode</title>
<style>
  :root { color-scheme: light dark; font-family: ui-sans-serif, system-ui, -apple-system, sans-serif; }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: Canvas; color: CanvasText; }
  main { max-width: 22rem; padding: 2rem; text-align: center; }
  h1 { font-size: 1.25rem; font-weight: 600; margin: 0 0 .5rem; }
  p { margin: 0 0 1.5rem; opacity: .75; line-height: 1.5; }
  a.button { display: inline-block; padding: .7rem 1.4rem; border-radius: .5rem; background: CanvasText; color: Canvas; text-decoration: none; font-weight: 500; }
</style>
</head>
<body><main>${body}</main></body>
</html>`;
}

export const loginPage = () =>
  page(
    "Sign in",
    `<h1>Padcode</h1>
<p>Sign in with your Paddock account to continue.</p>
<a class="button" href="/auth/paddock/start">Login with Paddock</a>`,
  );

export const notAllowedPage = () =>
  page(
    "Not open yet",
    `<h1>Padcode is not open to you yet</h1>
<p>Your Paddock account is not on the list of early users. We will let you know when it opens up.</p>
<a class="button" href="/">Back</a>`,
  );

export const bindingRequiredPage = () =>
  page(
    "Pick a project",
    `<h1>Pick a project for Padcode</h1>
<p>Padcode works in one project of your Paddock account, and none is picked yet. Pick one for Padcode in the Paddock console, then sign in again.</p>
<a class="button" href="/">Sign in again</a>`,
  );

export const appCallbackPage = () =>
  page(
    "Return to the app",
    `<h1>Return to Padcode</h1>
<p>Finish signing in from the Padcode app. If the app did not open, start the sign-in again there.</p>`,
  );

export const errorPage = (message: string) =>
  page(
    "Sign-in failed",
    `<h1>Something went wrong</h1>
<p>${escapeHtml(message)}</p>
<a class="button" href="/">Try again</a>`,
  );

export const unavailablePage = (message: string) =>
  page(
    "Unavailable",
    `<h1>Padcode is busy</h1>
<p>${escapeHtml(message)}</p>
<a class="button" href="/">Try again</a>`,
  );
