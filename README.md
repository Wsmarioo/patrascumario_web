# Patrascu Mario - Web design

A bilingual, zero-build studio site. The Cloudflare Worker serves `/api/geo` and passes other requests to the static assets binding. A saved EN or RO choice takes precedence over edge geolocation. If the lookup fails or takes over 1.5 seconds, the page uses the browser time zone.

## Local development

Run `npx wrangler dev` from the repository root and open the local address it prints. Edit the HTML, CSS and JavaScript in `public/` directly. The default HTML is English. Keep its copy in sync with the EN dictionary in `public/script.js`.

## Deployment

Connect this repository to Cloudflare Workers, select `main`, leave the build command empty, set the deploy command to `npx wrangler deploy`, and use `/` as the root directory. The Worker name is `patrascumario`. The Open Graph and structured-data URLs use the studio’s workers.dev subdomain. Update these when connecting a custom domain.

## Contact and previews

The form uses the public Web3Forms access key from the barbershop template. Change `WEB3FORMS_ACCESS_KEY` in `public/script.js` if the receiving inbox changes. Test inbox delivery from the deployed site. The static preview images show the English and Romanian demos. A localized HTML miniature appears if an image cannot load.
