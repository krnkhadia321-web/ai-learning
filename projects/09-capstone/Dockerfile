# One image for everything. docker-compose.yml starts it three ways: setup, app and worker.
#
# Built from the REPO ROOT, because the capstone imports code from the other projects. What may
# enter the build is decided by Dockerfile.dockerignore, which lists the files that ARE allowed.

# Debian "slim", not Alpine: the embedding library ships compiled code that needs glibc.
FROM node:22-slim AS build
WORKDIR /repo

# Dependencies first. This layer is reused until a package.json changes, so editing code
# doesn't mean downloading everything again.
COPY package.json package-lock.json ./
COPY --parents projects/*/package.json ./
# --ignore-scripts: no package gets to run code while we build. It also skips a large download
# of graphics card support that this has no use for.
RUN npm ci --omit=dev --ignore-scripts \
      --workspace=03-observability --workspace=04-semantic-cache \
      --workspace=05-retrieval --workspace=08-durable-agent --workspace=09-capstone
# The browser's version of the embedding engine, and the Mac and Windows ones. 110 MB of the
# first, and none of it is ever loaded here.
RUN rm -rf node_modules/onnxruntime-web node_modules/onnxruntime-node/bin/napi-v*/darwin \
      node_modules/onnxruntime-node/bin/napi-v*/win32

# Put the embedding model and the sample handbook into the image. Then a container starts
# without needing the internet, and every copy runs exactly the same model.
COPY projects/05-retrieval/ projects/05-retrieval/
RUN node -e "import('./projects/05-retrieval/src/embeddings.js').then((m) => m.embed('warm up'))" \
  && node projects/05-retrieval/scripts/make-sample-pdf.js

FROM node:22-slim
ENV NODE_ENV=production
WORKDIR /repo
# Owned by root and run as `node`: the program can read its own code but not change it.
# Two layers: 350 MB that rarely changes, then the code. A new version ships only the second.
COPY --from=build /repo/node_modules node_modules
COPY --from=build /repo/projects/05-retrieval/docs/acme-handbook.pdf projects/09-capstone/docs/
COPY package.json ./
COPY projects/ projects/
USER node
WORKDIR /repo/projects/09-capstone
CMD ["node", "src/server.js"]
