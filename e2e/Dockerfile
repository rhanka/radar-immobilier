# UIDFIX-EX1: e2e runner image. Hardened e2e base (Node 26, bash,
# busybox) with the Chromium system libraries Playwright needs baked
# in (libnss3, libnspr4, libatk, libatk-bridge, at-spi2, libcups,
# libdrm, libdbus, libxkbcommon, libxcomposite, libxdamage,
# libxfixes, libxrandr, libgbm, pango/cairo, alsa, fonts — Wolfi
# package names in the base-images apko.yaml), because the runner
# container runs as the host user (no root, so
# `playwright install --with-deps` can no longer apt-get at runtime).
# The browser itself is still downloaded by the runner into
# PLAYWRIGHT_BROWSERS_PATH (/tmp/ms-playwright, see
# docker-compose.e2e.yml).
FROM ghcr.io/rhanka/base/e2e@sha256:027b13e3a6ec676420f9e9a5d2b327b95aec50936e6fd13f23530315363f4383
USER 0:0
