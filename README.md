# v2 video 2 render

Frame-by-frame render of `dig-shorts.html` (1080x1920, 60 fps) on GitHub Actions
standard runners (`ubuntu-latest`).

- Push to `main` (or manual dispatch with mode `full`) runs 20 parallel jobs
  `k1`..`k20` (`max-parallel: 20`), each rendering an equal contiguous frame
  range with no missing or repeated frames, then a final job joins the parts
  in order and adds the voice + sound effects once over the full video.
- Manual dispatch with mode `test` renders test stills only.
- Encoder: libx264, yuv420p, CRF 18, preset slow, maxrate 24 Mbps (the HTML
  export bitrate), keyint 120, scenecut 0. Full 1080x1920/60 fps quality with
  a final MP4 sized for browser upload to YouTube.
- All artifacts are kept for 1 day only.
- `assets/people-*.txt` reassemble to the shared 3D character JSON, loaded
  automatically into every job as `window.PEOPLE`. `assets/voice-*.txt`
  reassemble to the base64 voice file, decoded in memory by `render.mjs`.
