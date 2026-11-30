# ChronicAI Auto Shorts Studio

A production-oriented AI Shorts workflow for authorized videos.

## Requirements
- Node.js 24+
- Python 3.11+ recommended
- FFmpeg and ffprobe on `PATH`
- A Groq API key (optional but recommended)
- A YouTube Data API OAuth 2.0 client (optional until publishing)

## Install
```powershell
npm install
npm --prefix frontend install
python -m pip install -r requirements.txt
winget install -e --id Gyan.FFmpeg
```

Restart the terminal after installing FFmpeg so `ffmpeg` and `ffprobe` are available.

## Configure
Copy `.env.example` to `.env` and set `GROQ_API_KEY` and YouTube OAuth values. Never commit `.env`.

## Run
```powershell
npm run dev
```

Open `http://localhost:5173`. The API runs at `http://localhost:4000`.

## Free phone access on the same Wi-Fi (Windows)

To access the studio from a phone without a cloud host or VPN installation, keep this PC on and connect the phone to the same trusted Wi-Fi. This is LAN-only; it will not work over mobile data or other networks. There is no app login, so other devices on that Wi-Fi can also manage clips, videos, and YouTube uploads. Use this only on a trusted private network.

1. Connect the PC to the trusted Wi-Fi, then from the project folder run `powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\install-phone-studio.ps1` once. It starts the studio automatically when you sign in to Windows and is restricted to that Wi-Fi profile.
2. Find this PC's IPv4 address with `ipconfig` (for example, `192.168.1.25`) and open `http://<PC-IPv4>:4000` on the phone while both devices are on the same Wi-Fi.
3. If connecting YouTube, do that from a browser on this PC. The OAuth redirect uses `http://localhost:4000/api/youtube/callback`; a phone's `localhost` points to the phone, not this PC. The studio listens on both the Wi-Fi address and PC loopback for this callback.

The PC must remain on and signed in to Windows. Run the setup script again if the trusted Wi-Fi profile changes. SQLite and media remain in this project folder. YouTube OAuth connections are held in memory, so reconnect from this PC after the API restarts.

## Deploy with Vercel and Render

The Vercel frontend and Render API are separate services. The frontend is a static Vite site; the API must run Node, Python, and FFmpeg subprocesses, so it cannot run as a Vercel serverless function. In Vercel, use the `frontend` root directory, the Vite preset, build command `npm run build`, and output directory `dist`.

Use the existing free Render service `chronicai-api`; do not create a second service. Keep its native Node runtime, build command `npm ci && python3 -m venv .venv && .venv/bin/pip install -r requirements.txt`, and start command `npm start`. Set `PYTHON_EXECUTABLE` to `.venv/bin/python`. Free services can sleep when idle and have ephemeral disks: SQLite, OAuth connections, source videos, and rendered clips can disappear after a restart or redeploy. This free setup is suitable for trying the workflow, not for durable video storage. Persistent storage and reliable always-on processing require a paid host or a separate durable storage/database service.

Configure these values in Render:
- `FRONTEND_URL`: the exact Vercel origin, such as `https://your-site.vercel.app`.
- `APP_GOOGLE_CLIENT_ID`: OAuth web client ID used by the app's Google sign-in.
- `APP_ALLOWED_EMAILS`: comma-separated email allowlist; the Blueprint defaults to `projitsarkar595@gmail.com`.
- `SESSION_SECRET`: a long random signing secret; the Blueprint generates one.
- `YOUTUBE_CLIENT_ID`, `YOUTUBE_CLIENT_SECRET`, and `YOUTUBE_REDIRECT_URI`: YouTube OAuth credentials and `https://<render-service>.onrender.com/api/youtube/callback`.
- `GROQ_API_KEY`: optional, for AI metadata generation.

In Vercel, set `VITE_API_URL` to the Render service origin and `VITE_APP_GOOGLE_CLIENT_ID` to the same web client ID used by `APP_GOOGLE_CLIENT_ID`, then redeploy. Add the Vercel origin as an authorized JavaScript origin in Google Cloud. Add the exact Render callback URL as an authorized redirect URI for the YouTube OAuth client. Google Cloud must allow the app's sign-in account as a test user while the consent screen is in testing.

The Google sign-in gate protects API actions and media. YouTube OAuth is a separate connection step inside the studio. The API signs short-lived media URLs so video preview and download work without exposing the long-lived app session token. Render's native runtime provides Python and FFmpeg; if the FFmpeg build lacks Whisper support, clips still render without spoken captions and the job reports a warning.

For phone access, open the Vercel HTTPS URL. The phone and laptop do not need to share a network; the Render API handles URL imports, uploads, processing, and publishing. No terminal is needed for routine work after hosting, environment variables, and Google OAuth are configured.

## Demo
Upload a locally owned MP4 or a licensed MP4 through **Import**. Processing is asynchronous and clips appear in **Clips**.

Templates can be edited and saved under **Templates**. Aspect ratio (9:16, 1:1, or 16:9), zoom (1.00–1.30x), and speech captions (burned-in style and YouTube subtitle-track language) are applied to clips rendered from future imports. Captions are wrapped into short lines with safe side margins and a readable size. Choose a saved template on the **Import** page or set one as the default. In **Clips**, use **Edit** to re-render an existing clip with a new aspect ratio and zoom; captions already burned into that clip remain unchanged. Edit a generated clip's title and YouTube description before uploading from its **Clips** card. If Groq metadata generation is unavailable, the title and description fall back to the clip's transcript rather than generic labels. The Import page and Clips page also provide direct download links for the source video and rendered clips.

The first captioned render downloads the multilingual Whisper.cpp base model (about 141 MiB) from the MIT-licensed `ggerganov/whisper.cpp` model repository into `storage/models`; its SHA-256 is checked before use. Captions are transcribed locally by FFmpeg and are not invented when speech is unavailable. The installed FFmpeg build must include its `whisper` and `subtitles` filters.

For YouTube publishing, add a Google OAuth client ID and secret to `.env` and set its authorized redirect URI to `http://localhost:4000/api/youtube/callback`. From **YouTube**, connect one or more Google accounts with YouTube channels and choose the default upload channel. In **Clips**, choose an upload destination for each video; clips use the saved default unless a different channel is selected. Approve the clip, choose its privacy (private by default), then select **Upload to YouTube**. If generated speech captions are available, the app can upload them as a selectable YouTube subtitle track in addition to burning them into the video. Enable track generation and set its language in the template before importing; the track uses SRT timings from the local Whisper transcription. Caption-track upload requires Google's `youtube.force-ssl` OAuth permission, so reconnect and approve the expanded permission when prompted. If caption upload fails after the video succeeds, the clip remains marked uploaded and offers **Retry captions** rather than uploading a duplicate video. Existing clips rendered before subtitle-file retention have no SRT sidecar and cannot be retried; render a new clip with caption-track generation enabled. A clip can be uploaded only once. The app does not publish clips automatically. OAuth tokens are held in memory, so reconnect after restarting the API.
