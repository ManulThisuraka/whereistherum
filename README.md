# Where Is the Rum?

Lightweight, mobile-first web app inspired by the Apple iOS Compass that finds the nearest liquor store you can actually reach before closing.

## Deploy to Vercel (1-Step)

Static frontend files live in `public/` (served directly by Vercel Edge CDN), and `server.mjs` provides the `/api/*` backend proxy using zero dependencies.

1. Push to GitHub and import the repository in Vercel with the repository root as the **Project Root**. `vercel.json` explicitly publishes `public/`, so the frontend HTML, styles, and scripts are all available from the site root.
2. Add `GOOGLE_MAPS_API_KEY` in **Vercel Project Settings → Environment Variables** (with **Places API (New)** and **Routes API** enabled in Google Cloud).
3. Redeploy. End users never enter an API key.

## Run Locally (Zero Dependencies)

1. Copy `.env.example` to `.env` and add your `GOOGLE_MAPS_API_KEY`:

```env
GOOGLE_MAPS_API_KEY=your_google_maps_api_key
PORT=3000
```

2. Start the server (Node 18+):

```bash
npm start
```

3. Run automated tests:

```bash
npm test
```
