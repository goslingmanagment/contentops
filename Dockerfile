# syntax=docker/dockerfile:1.28
# check=skip=FromPlatformFlagConstDisallowed
#
# The product's single image (SPEC §12.0–12.1): linux/amd64, Node 26, pinned media tools.
#
#   libvips     libvips from source with the formats photos come in: Debian's is too old for sharp
#   base        runtime of every role: Node, static FFmpeg/ffprobe with SVT-AV1, that libvips
#               with Debian's libheif + libde265 (HEIC is read only, no x265), jemalloc
#   rclone      the pinned rclone of the check of the originals (SPEC §9.4); only `worker`
#               starts it, and only with its configuration mounted
#   deps        base + compilers: installs the workspace and compiles sharp against that
#               libvips (sharp's prebuilt binaries cannot read HEIC)
#   media-test  deps + the HEIC encoder used only to generate test fixtures; runs the
#               `*.media.test.ts` of @contentops/media (CI job `media`)
#   build       deps + sources: server bundle, interface, production node_modules
#   app         the image of web, migrate and the three workers (docker-compose.yml)
#   proxy       nginx with the built interface (docker-compose.yml)
#
# FFmpeg and SVT-AV1 change only after an A/B on the frozen corpus (SPEC §12.0,
# docs/reference/compression.md). The build below is BtbN's monthly 2026-08-31 build of the
# same FFmpeg commit as the benchmark's 2026-08-30 build (n8.1.2-50-g1a748fe2cd) with the
# same SVT-AV1 (v4.2.0-73-gfb0ed7e59); master-profile output was compared bit for bit.
# sharp and libvips move together: a sharp release names the oldest libvips it takes
# (`config.libvips` in its package.json).

ARG NODE_IMAGE=node:26.15.1-trixie-slim@sha256:a74d637856659a6f5bb7e8e815a0c9c0be1901711ae0d0279c1e8a53e8d0c27e
# Headers of what libvips is built with. sharp compiles against it and needs them as well.
ARG VIPS_HEADERS="libglib2.0-dev libexpat1-dev libexif-dev libheif-dev libhwy-dev libjpeg62-turbo-dev liblcms2-dev libpng-dev libtiff-dev libwebp-dev"

FROM --platform=linux/amd64 ${NODE_IMAGE} AS ffmpeg
ARG FFMPEG_URL=https://github.com/BtbN/FFmpeg-Builds/releases/download/autobuild-2026-08-31-13-27/ffmpeg-n8.1.2-50-g1a748fe2cd-linux64-gpl-8.1.tar.xz
ARG FFMPEG_SHA256=c733b4b2951e5957e15505f788b2c65a7a41b6da4b289e295852cc38079b4d2b
ADD --checksum=sha256:${FFMPEG_SHA256} ${FFMPEG_URL} /tmp/ffmpeg.tar.xz
RUN apt-get update \
 && apt-get install -y --no-install-recommends xz-utils \
 && mkdir -p /opt/ffmpeg \
 && tar -xJf /tmp/ffmpeg.tar.xz -C /opt/ffmpeg --strip-components=2 \
      --wildcards '*/bin/ffmpeg' '*/bin/ffprobe'

# rclone: the check of the originals in MEGA, Я.Диск and
# Dropbox (SPEC §9.4). The sum is the one of the release's SHA256SUMS.
FROM --platform=linux/amd64 ${NODE_IMAGE} AS rclone
ARG RCLONE_URL=https://github.com/rclone/rclone/releases/download/v1.76.1/rclone-v1.76.1-linux-amd64.zip
ARG RCLONE_SHA256=76e009a1d5d9325eeec3f9e0f6140c48f7b06a8cc66cec4d8ce8f1024ffa6c31
ADD --checksum=sha256:${RCLONE_SHA256} ${RCLONE_URL} /tmp/rclone.zip
RUN apt-get update \
 && apt-get install -y --no-install-recommends unzip ca-certificates \
 && unzip -j /tmp/rclone.zip '*/rclone' -d /opt/rclone \
 && /opt/rclone/rclone version | head -n 1

# Four compilers at a time: the pilot builds the image in the VM, beside its database.
FROM --platform=linux/amd64 ${NODE_IMAGE} AS libvips
ARG VIPS_HEADERS
ARG VIPS_VERSION=8.19.0
ARG VIPS_SHA256=a2eb91459bd12bbe25c5a76e186efb410f56291bec4b8939a40f80228c153464
ADD --checksum=sha256:${VIPS_SHA256} https://github.com/libvips/libvips/releases/download/v${VIPS_VERSION}/vips-${VIPS_VERSION}.tar.xz /tmp/vips.tar.xz
RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      build-essential meson pkg-config xz-utils ${VIPS_HEADERS} \
 && mkdir /tmp/vips \
 && tar -xJf /tmp/vips.tar.xz -C /tmp/vips --strip-components=1 \
 && cd /tmp/vips \
 && meson setup build --prefix=/usr/local --libdir=lib --buildtype=release --strip \
      -Dauto_features=disabled -Dmodules=disabled -Dexamples=false -Dman=false -Dpo=false \
      -Dtests=false -Dtools=false -Dexif=enabled -Dheif=enabled -Dhighway=enabled \
      -Djpeg=enabled -Dlcms=enabled -Dpng=enabled -Dtiff=enabled -Dwebp=enabled -Dzlib=enabled \
 && meson compile -C build -j 4 \
 && DESTDIR=/opt/libvips meson install -C build --no-rebuild

FROM --platform=linux/amd64 ${NODE_IMAGE} AS base
RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      libglib2.0-0t64 libexpat1 libexif12 libheif1 libheif-plugin-libde265 libde265-0 libhwy1t64 \
      libjpeg62-turbo liblcms2-2 libpng16-16t64 libtiff6 libwebp7 libwebpdemux2 libwebpmux3 \
      libjemalloc2 \
 && rm -rf /var/lib/apt/lists/*
COPY --from=libvips /opt/libvips/usr/local/lib/libvips*.so.* /usr/local/lib/
RUN ldconfig
COPY --from=ffmpeg /opt/ffmpeg/ffmpeg /opt/ffmpeg/ffprobe /usr/local/bin/
# Node (npm, pnpm, the app) offers classic TLS key exchange only. The pilot's ISP drops TLS
# 1.3 handshakes to Cloudflare (npm registry, Docker Hub, AI APIs) that carry a post-quantum
# key share; dockerd in the VM runs with GODEBUG=tlsmlkem=0 for the same reason (ops/README).
RUN mkdir -p /usr/local/share/contentops \
 && printf '%s\n' 'nodejs_conf = nodejs_init' '[nodejs_init]' 'ssl_conf = ssl_sect' \
      '[ssl_sect]' 'system_default = tls_defaults' '[tls_defaults]' \
      'Groups = X25519:P-256:P-384' > /usr/local/share/contentops/node-tls.cnf
ENV OPENSSL_CONF=/usr/local/share/contentops/node-tls.cnf
# System package versions go into recipe digests of photo renditions (packages/media).
RUN mkdir -p /usr/local/share/contentops \
 && dpkg-query -W -f='${Package}=${Version}\n' \
      libheif1 libheif-plugin-libde265 libde265-0 libwebp7 libjemalloc2 \
      > /usr/local/share/contentops/packages.txt \
 && ffmpeg -hide_banner -version | head -n 1 \
 && npm install -g pnpm@12.31.0 \
 && npm cache clean --force
ENV LD_PRELOAD=/usr/lib/x86_64-linux-gnu/libjemalloc.so.2 \
    CONTENTOPS_PACKAGES_FILE=/usr/local/share/contentops/packages.txt

FROM base AS deps
ARG VIPS_HEADERS
RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      build-essential python3 pkg-config ${VIPS_HEADERS} \
 && rm -rf /var/lib/apt/lists/*
COPY --from=libvips /opt/libvips/usr/local/ /usr/local/
WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY --parents apps/*/package.json packages/*/package.json vendor/*/package.json ./
# sharp compiles only when asked. Its prebuilt binary goes: with a broken build of ours sharp would
# fall back to it and lose HEIC without a word.
RUN pnpm install --frozen-lockfile \
 && cd node_modules/.pnpm/sharp@*/node_modules/sharp \
 && PATH=/app/packages/media/node_modules/.bin:$PATH npm run build \
 && rm -rf /app/node_modules/.pnpm/@img+sharp-* \
 && node -e "console.log('sharp',require('.').versions)"

FROM deps AS media-test
# heif-enc with x265 only builds HEIC fixtures; the product never encodes HEIC.
RUN apt-get update \
 && apt-get install -y --no-install-recommends libheif-examples libheif-plugin-x265 \
 && rm -rf /var/lib/apt/lists/*
COPY . .
ENV CONTENTOPS_MEDIA_TOOLS=1 \
    CONTENTOPS_MEDIA_STRICT=1
CMD ["pnpm", "--filter", "@contentops/media", "test"]

# Server bundle (every role + the contentops-db command), the interface, and the production
# node_modules of the bundle's external packages.
FROM deps AS build
COPY . .
RUN pnpm --filter @contentops/server build \
 && pnpm --filter @contentops/web build \
 && pnpm --filter @contentops/server deploy --legacy --prod /out \
 && rm -rf /out/node_modules/.pnpm/@img+sharp-* \
 && mkdir -p /out/node_modules/sharp/src/build/Release \
 && cp node_modules/.pnpm/sharp@*/node_modules/sharp/src/build/Release/*.node /out/node_modules/sharp/src/build/Release/ \
 && node -e "console.log('sharp',require('/out/node_modules/sharp').versions)"

# One image, five services (docker-compose.yml): ROLE=web|migrate|worker|worker-video|
# worker-image. `node dist/db.js bootstrap|reset-password` for the deploy (ops/README.md).
FROM base AS app
WORKDIR /app
ENV NODE_ENV=production \
    MIGRATIONS_DIR=/app/migrations
COPY --from=rclone /opt/rclone/rclone /usr/local/bin/rclone
# rclone is Go: it trusts the system CA bundle, which the Node base image does not carry (Node has
# its own). Without it every cloud fails TLS («x509: certificate signed by unknown authority»).
COPY --from=rclone /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/ca-certificates.crt
COPY --from=build /out/node_modules ./node_modules
COPY --from=build /app/apps/server/dist ./dist
COPY --from=build /app/packages/db/migrations ./migrations
COPY --from=build /app/apps/web/dist ./web
USER 1000:1000
CMD ["node", "dist/main.js"]

# nginx of the stack with the built interface; its config is mounted from ops/nginx.
FROM nginx:1.30.9-alpine AS proxy
COPY --from=app /app/web /usr/share/nginx/html
