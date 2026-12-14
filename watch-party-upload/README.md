# 🎬 Watch Party

Self-hosted w2g-style room for **your own video files**. Your PC is the server; friends open a link in their browser.

- Streams **only the selected file** — never your screen, cursor, or tabs
- **Anyone can play / pause / seek** — everyone stays in sync
- **Audio track switching** (like VLC) for multi-audio MP4/MKV
- **Subtitle switching** — embedded tracks + sidecar `.srt` / `.vtt` / `.ass`
- **Add subtitles from the browser** — anyone in the room can upload a `.srt`/`.vtt`/`.ass` mid-watch ("+ sub file" button); it appears for everyone
- **Subtitle delay / realign** — ±0.5s buttons like VLC; local to each viewer, so everyone can fix sync for themselves (click the number to reset)
- **Volume is per-person** (local only)
- Nicknames + "watching now" list + toasts ("X paused at 12:34")

## Setup (Windows, one time)

1. **Node.js** — `winget install OpenJS.NodeJS.LTS`
2. **ffmpeg** (needed for audio/subtitle track switching) — `winget install Gyan.FFmpeg`
   → close and reopen the terminal after installing
3. In this folder: `npm install`

## Run it

1. Drop videos into the `media/` folder. Supported: `.mp4 .mkv .webm .mov .m4v .avi .ts .m2ts .mts .wmv .flv .mpg .mpeg .vob .3gp .ogv` (subtitles: same filename, e.g. `movie.mp4` + `movie.srt`)
2. Double-click `start.bat` (or run `npm start`)
3. Open `http://localhost:3000`, pick a nickname, click a file

## Let friends join over the internet

Easiest — Cloudflare quick tunnel (free, no account):

```
winget install Cloudflare.cloudflared
cloudflared tunnel --url http://localhost:3000
```

It prints a `https://something.trycloudflare.com` URL — send that to your friends. Keep both windows (server + tunnel) open. The URL changes each time you restart the tunnel.

Alternatives: `npx localtunnel --port 3000`, or Tailscale if you all install it.

Same WiFi? They can just use the `http://192.168.x.x:3000` address printed at server start.

## Good to know

- **Upload bandwidth matters**: each friend streams the full file bitrate from your PC. 3 friends × ~5 Mbps movie ≈ 15 Mbps upload needed.
- Multi-audio files get remuxed once (fast, no re-encode of video) into `.cache/` and reused. First selection may take ~30–60s for a long movie; playback can start while it finishes.
- **x265/HEVC and 10-bit files** (common for drama/anime releases) are automatically converted to H.264, because browsers can't play HEVC. It uses your GPU (NVIDIA/Intel/AMD) if available and falls back to the CPU otherwise; the server window shows which one at startup. You can start watching right away. Seeking ahead only works up to the converted part (progress is shown under the player). The converted copy is cached in `.cache/`, so the next time is instant. Delete `.cache/` to free disk space.
- Image-based subtitles (PGS/VobSub from Blu-ray rips) can't be shown in browsers — use an `.srt`.
- Anyone with the link controls playback — only share with your friends.
