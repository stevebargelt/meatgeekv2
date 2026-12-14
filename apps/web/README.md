# web

The MeatGeek web client: React 18 and Vite. Production is <https://meatgeekv2-web.vercel.app>
(`web-deploy-prod.yml`); a pull request gets a Vercel preview (`agent-vercel-preview.yml`).

## Configuration: which API and sign-in it uses

The build reads no environment variable for the API or sign-in. The app fetches
`/config.json` at runtime, served from the committed [`public/config.json`](public/config.json):

| Field                 | Value today                                                                 |
| --------------------- | --------------------------------------------------------------------------- |
| `apiBaseUrl`          | the dev Function App, `meatgeek-v2-dev-func-259d4bf5b628.azurewebsites.net` |
| `tenantId`            | the dev tenant; MSAL signs in through `login.microsoftonline.com`           |
| `clientId`            | the dev SPA app registration                                                |
| `apiScope`            | the dev API's `access_as_user` scope                                        |
| `rumConnectionString` | the dev browser RUM Application Insights resource                           |

None of these is a secret. Production and every preview serve the same file, so both call the dev
API (prod is API-only and not deployed). `vercel.json`'s Content-Security-Policy names the same API
host (`src/csp.spec.ts`).

### Vercel environment variables a build needs

None. The only variable a build reads is the commit, for `/version.json`: `VERCEL_GIT_COMMIT_SHA`
(Vercel sets it), else `GITHUB_SHA` ([`build/version-json.ts`](build/version-json.ts)). The
project's Preview and Production environment variables can hold anything; they cannot change the
API or tenant. [`src/preview-config.spec.ts`](src/preview-config.spec.ts) fails if the app or
`vite.config.ts` starts reading another variable, or if `public/config.json` stops naming the dev
API and dev tenant.

`vercel-preview-env.yml` lists the project's Preview variables by name (a URL's host only, never a
value) and fails when one points at a prod host. It runs on the push that changes it and by hand:
`gh workflow run vercel-preview-env.yml`.

## Commands

```sh
npx nx serve web      # http://localhost:3000, against the dev API
npx nx test web
npx nx build web      # dist/apps/web
```
