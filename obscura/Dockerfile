# LEGACY wrapper image — kept for local debugging builds only; NOT built by CI
# and NOT used by production nor by the compose dev stack any more.
#
# Production (deploy/k8s/35-obscura.yaml) and docker-compose.yml both run the
# upstream PUBLIC Docker Hub image docker.io/h4ckf0r0day/obscura:0.1.5 (pinned
# by digest): same v0.1.5 release as the tarball below, distroless/cc,
# ENTRYPOINT /obscura, no shell. This Dockerfile re-packages that release into
# a hardened-base image; candidate for removal in a follow-up PR. Build by
# hand: `docker build -t radar-obscura obscura/`.
#
# Wrapper image around the upstream Obscura headless-browser binary
# (https://github.com/h4ckf0r0day/obscura): packages the Linux x86_64 release
# binary into a small glibc runtime image and exposes its CDP port.
#
# Fetcher on `toolbox` (busybox sh/tar/find/cp + curl); runtime on `cc`
# (glibc + libstdc++/libgcc/libatomic, CA, tzdata; uid 65532, no shell —
# same runtime contract as the upstream distroless/cc image, so the
# former `docker exec … sh` debugging nicety of the Debian wrapper is
# gone). The binaries are copied to /usr/bin (in the base PATH) and HOME is
# pointed at the base home so the unchanged CMD still resolves `obscura`.
# The release tarball ships both `obscura` and `obscura-worker`; the former
# `find -name 'obscura*'` matched both and left whichever traversed last
# (the worker) as /usr/local/bin/obscura — exact-name copies now keep the
# main binary and its worker sibling apart.

FROM ghcr.io/rhanka/base/toolbox@sha256:7bf59f11720010a2ee9a7447cc822f5b0a6d85b6cd93fd82a7f0ac193026a461 AS fetcher

ARG OBSCURA_VERSION=v0.1.5
ARG OBSCURA_ASSET=obscura-x86_64-linux.tar.gz

USER 0:0
WORKDIR /tmp
RUN mkdir -p /usr/local/bin \
 && curl -sSL -o obscura.tar.gz \
      "https://github.com/h4ckf0r0day/obscura/releases/download/${OBSCURA_VERSION}/${OBSCURA_ASSET}" \
 && tar -xzf obscura.tar.gz \
 && find . -maxdepth 2 -type f -name obscura -executable -exec cp {} /usr/local/bin/obscura \; \
 && find . -maxdepth 2 -type f -name obscura-worker -executable -exec cp {} /usr/local/bin/obscura-worker \; \
 && chmod +x /usr/local/bin/obscura /usr/local/bin/obscura-worker

FROM ghcr.io/rhanka/base/cc@sha256:8b4d9eb2faa5ecb781ca13e6cfe17eb285345d2a3572b6c91775d6b1b21a1565

COPY --from=fetcher /usr/local/bin/obscura /usr/bin/obscura
COPY --from=fetcher /usr/local/bin/obscura-worker /usr/bin/obscura-worker

USER 65532:65532
WORKDIR /home/nonroot
ENV HOME=/home/nonroot

EXPOSE 9222

# Defaults — override in compose / K8s as needed.
ENV OBSCURA_HOST=0.0.0.0
ENV OBSCURA_PORT=9222

CMD ["obscura", "serve", "--host", "0.0.0.0", "--port", "9222"]
