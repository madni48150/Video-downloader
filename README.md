# Downloader Master Railway Gateway

1. Upload these files to the root of your GitHub repository.
2. Connect that repository to your Railway gateway service.
3. Railway should detect the Dockerfile and build the service.
4. After deployment is Active, open the Railway public domain. It should show JSON with status `online`.
5. Test `https://YOUR-DOMAIN/health`; expected response: `{"ok":true,"status":"online"}`.

The existing Blogger frontend can call:
- `POST /api/info` with `{ "url": "https://..." }`
- `POST /api/download` with `{ "url": "https://...", "format": "FORMAT_ID" }`

The download URL returned by the API is temporary (about 30 minutes).

Use only public videos you own or have permission to save. This does not bypass private accounts, login requirements, DRM, or other access controls. TikTok availability depends on yt-dlp's current extractor and whether TikTok serves the video to the Railway server; no implementation can guarantee every link will work.
