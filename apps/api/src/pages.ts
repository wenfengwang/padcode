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

const button = (href: URL, label: string) =>
  `<a class="button" href="${escapeHtml(href.toString())}">${label}</a>`;

export const notAllowedPage = (back: URL) =>
  page(
    "Not open yet",
    `<h1>Padcode is not open to you yet</h1>
<p>Your Paddock account is not on the list of early users. We will let you know when it opens up.</p>
${button(back, "Back")}`,
  );

export const grantRequiredPage = (consoleUrl: URL | undefined, continueUrl: URL) =>
  page(
    "Pick a project",
    `<h1>Pick a project for Padcode</h1>
<p>Padcode works in one project of your Paddock account, and none is picked yet. ${
      consoleUrl === undefined
        ? "Pick one for Padcode in the Paddock console"
        : `<a href="${escapeHtml(consoleUrl.toString())}" target="_blank" rel="noopener">Pick one for Padcode in the Paddock console</a>`
    }, then come back here and continue.</p>
${button(continueUrl, "Continue")}`,
  );

export const projectMismatchPage = (back: URL) =>
  page(
    "Different project",
    `<h1>Padcode is set up for another project</h1>
<p>Padcode stays in the Paddock project it was first set up with, and your account now grants it a different one. Revoke that grant in the Paddock console, grant Padcode the original project, then sign in again.</p>
${button(back, "Back")}`,
  );

export const appCallbackPage = () =>
  page(
    "Return to the app",
    `<h1>Return to Padcode</h1>
<p>Finish signing in from the Padcode app. If the app did not open, start the sign-in again there.</p>`,
  );

export const githubAppCallbackPage = () =>
  page(
    "Return to the app",
    `<h1>Return to Padcode</h1>
<p>Finish connecting GitHub in the Padcode app. If the app did not open, start again there.</p>`,
  );

export const errorPage = (message: string, back: URL) =>
  page(
    "Sign-in failed",
    `<h1>Something went wrong</h1>
<p>${escapeHtml(message)}</p>
${button(back, "Try again")}`,
  );
