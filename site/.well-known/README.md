# .well-known (reserved)

Placeholder for `apple-app-site-association`. Universal Links are **not enabled** yet, so no
association file is published here.

To enable them later:

1. Add `apple-app-site-association` (JSON, no file extension) in this directory with the app's
   `<TeamID>.<bundle id>` and the paths to handle.
2. Add the matching `applinks:<domain>` entitlement to the iOS app.

Apple fetches the file from `https://getdudu.app/.well-known/apple-app-site-association` (served
as `application/json`, no redirects), so the site must be live on the custom domain first.
