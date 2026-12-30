# Share server for the trajectory review tool (preview).
#
# Build from the repository root, after ./scripts/build-preview.sh has written
# the wheel to launcher/dist/:
#
#     docker build -f deploy/Dockerfile -t trajectory-review-server .
#
# See deploy/README.md for running it. This server speaks plain HTTP and must
# sit behind a proxy that terminates HTTPS.
FROM python:3.13-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1 \
    PIP_DISABLE_PIP_VERSION_CHECK=1 \
    # Harbor's pricing lookup uses its bundled table instead of downloading one.
    LITELLM_LOCAL_MODEL_COST_MAP=True \
    # So `docker exec <container> trajectory-review-server user add <handle>` needs no --data.
    TRAJECTORY_REVIEW_DATA=/data

# The server never needs to be root. /data is the only place it writes, apart
# from temporary files under /tmp.
RUN useradd --system --uid 10001 --no-create-home --shell /usr/sbin/nologin share \
    && mkdir /data \
    && chown share:share /data

# The wheel carries the built web app and pins the Harbor release it was built against.
COPY launcher/dist/trajectory_review-*.whl /tmp/wheel/
RUN pip install /tmp/wheel/trajectory_review-*.whl \
    && rm -rf /tmp/wheel

USER share
WORKDIR /data
VOLUME /data
EXPOSE 8080

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
    CMD ["python", "-c", "import urllib.request; urllib.request.urlopen('http://127.0.0.1:8080/healthz', timeout=3)"]

ENTRYPOINT ["trajectory-review-server"]
CMD ["serve", "--data", "/data", "--host", "0.0.0.0", "--port", "8080"]
