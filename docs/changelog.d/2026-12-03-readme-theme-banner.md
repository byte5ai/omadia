### Docs — README banner follows the GitHub theme (2026-12-03)

The README header is now a `<picture>` with two new banners in `docs/media/`. Dark mode shows the
light day banner (`idaria-readme-header-day.png`) and light mode shows the dark night banner
(`idaria-readme-header-night.png`), so the banner always contrasts with the page. Viewers without
`prefers-color-scheme` support get the night banner. `idaria-wordmark.png` stays in the repo but the
README no longer uses it.
