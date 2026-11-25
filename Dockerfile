# Demonstrator image: built frontend, CPU PyTorch, and CrossSectAI weights.
# Node, git, and the CUDA wheels stay out of the runtime stage.

FROM node:22-alpine AS web-builder

WORKDIR /app/web
COPY web/package.json web/package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY web/ ./
RUN npm run build


FROM python:3.12-slim AS python-builder

COPY --from=ghcr.io/astral-sh/uv:latest /uv /usr/local/bin/uv

RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates git \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app
ARG VERSION=0.0.0
ENV VIRTUAL_ENV=/app/.venv \
    PATH="/app/.venv/bin:${PATH}" \
    UV_LINK_MODE=copy \
    SAM2_BUILD_CUDA=0 \
    SETUPTOOLS_SCM_PRETEND_VERSION=${VERSION}

RUN uv venv /app/.venv --python /usr/local/bin/python3

COPY pyproject.toml README.md ./
COPY src ./src
COPY vendor/crosssectai ./vendor/crosssectai

# CPU wheels share version numbers with the default CUDA builds. Pin the
# installed CPU versions so the project install cannot replace them.
RUN uv pip install --no-cache \
        torch torchvision \
        --index-url https://download.pytorch.org/whl/cpu \
    && python -c "import importlib.metadata as metadata; newline = chr(10); open('/tmp/torch-constraints.txt', 'w').write('torch==' + metadata.version('torch') + newline + 'torchvision==' + metadata.version('torchvision') + newline)" \
    && uv pip install --no-cache \
        -c /tmp/torch-constraints.txt \
        --extra-index-url https://download.pytorch.org/whl/cpu \
        --index-strategy unsafe-best-match \
        -e ".[benchmark,crosssectai]" \
    && (uv pip uninstall opencv-python || true) \
    && uv pip install --no-cache --reinstall "opencv-python-headless>=4.7.0" \
    && python -c "import importlib.metadata as metadata; names = {dist.metadata['Name'].lower() for dist in metadata.distributions()}; version = metadata.version('torch'); cuda = sorted(name for name in names if name == 'triton' or (name.startswith('nvidia-') and name != 'nvidia-ml-py')); assert version.endswith('+cpu'), version; assert 'opencv-python' not in names, sorted(names); assert not cuda, cuda" \
    && python -c "import shutil, urllib.request; url = 'https://huggingface.co/facebook/sam2.1-hiera-tiny/resolve/main/sam2.1_hiera_tiny.pt'; request = urllib.request.Request(url, headers={'User-Agent': 'geo-labeler'}); response = urllib.request.urlopen(request); shutil.copyfileobj(response, open('/tmp/sam2.1_hiera_tiny.pt', 'wb'))" \
    && find /app/.venv -type d -name __pycache__ -print0 | xargs -0 -r rm -rf \
    && find /app/.venv -type f -name '*.pyc' -delete \
    && rm -rf /app/.venv/lib/python3.12/site-packages/torch/test \
        /app/.venv/lib/python3.12/site-packages/torch/include \
    && find /app/.venv/lib/python3.12/site-packages/torch/bin -type f ! -name torch_shm_manager -delete


FROM python:3.12-slim AS runtime

RUN apt-get update \
    && if apt-cache show libglib2.0-0t64 >/dev/null 2>&1; then glib_pkg=libglib2.0-0t64; else glib_pkg=libglib2.0-0; fi \
    && apt-get install -y --no-install-recommends libgomp1 "${glib_pkg}" \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app
ENV PATH="/app/.venv/bin:${PATH}" \
    VIRTUAL_ENV=/app/.venv \
    PYTHONUNBUFFERED=1 \
    PYTHONDONTWRITEBYTECODE=1 \
    GEO_LABELER_ENTRY_PAGE=bridge.html

RUN useradd --create-home --uid 1000 --shell /usr/sbin/nologin appuser \
    && mkdir -p /app/data/detection /app/vendor/crosssectai/weights \
    && chown -R appuser:appuser /app

COPY --from=python-builder --chown=appuser:appuser /app/.venv /app/.venv
COPY --from=python-builder --chown=appuser:appuser /app/src /app/src
COPY --from=python-builder --chown=appuser:appuser /app/vendor/crosssectai /app/vendor/crosssectai
COPY --from=python-builder --chown=appuser:appuser /tmp/sam2.1_hiera_tiny.pt /app/vendor/crosssectai/weights/sam2.1_hiera_tiny.pt
COPY --from=web-builder --chown=appuser:appuser /app/web/dist /app/web/dist

RUN python -c "import cv2, fastapi, ifcopenshell, scipy, torch, ultralytics; from importlib.util import find_spec; from pathlib import Path; assert find_spec('sam2') is not None; assert torch.__version__.endswith('+cpu'), torch.__version__; root = Path('/app'); assert (root / 'web/dist/index.html').is_file(); assert (root / 'web/dist/bridge.html').is_file(); sam = root / 'vendor/crosssectai/weights/sam2.1_hiera_tiny.pt'; yolo = root / 'vendor/crosssectai/weights/yolov8m_multi.pt'; assert sam.stat().st_size > 1_000_000; assert yolo.stat().st_size > 1_000_000"

USER appuser
EXPOSE 8080

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
    CMD ["python", "-c", "import urllib.request; urllib.request.urlopen('http://127.0.0.1:8080/api/health', timeout=3)"]

CMD ["python", "-m", "plan_labeler.server", "--entry-page", "bridge.html"]
