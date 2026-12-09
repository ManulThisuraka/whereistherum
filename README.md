# Where Is the Rum?

Lightweight, mobile-first web app inspired by the Apple iOS Compass that finds the nearest liquor store you can actually reach before closing.

## Setup (Zero Dependencies)

1. Copy `.env.example` to `.env` and add your server-side Google Maps API key (with **Places API (New)** and **Routes API** enabled):

```env
GOOGLE_MAPS_API_KEY=your_google_maps_api_key
PORT=3000
```

End users never need to enter any API key — the lightweight Node server proxies Google Places & Live Traffic Routes securely and automatically falls back to OpenStreetMap + OSRM if no key is configured.

2. Start the server (Node 18+):

```bash
npm start
```

3. Run automated tests:

```bash
npm test
```
