FROM python:3.12-slim

# "ai" (default) or "lite", see "Editions" in the README.
ARG EDITION=ai
# Set to 1 to run the AI edition on an NVIDIA GPU, see docker-compose.gpu.yml.
ARG GPU=0

ENV PYTHONUNBUFFERED=1 \
    PYTHONDONTWRITEBYTECODE=1

WORKDIR /app

COPY requirements.txt requirements-ai.txt ./
# ONNX Runtime comes in a small CPU build, or a GPU build with the CUDA and cuDNN libraries it needs
# (several GB). The latter are registered with ldconfig so that ONNX Runtime finds them.
RUN set -e; \
    case "$EDITION" in \
        lite) requirements=requirements.txt ;; \
        ai)   requirements=requirements-ai.txt; \
              if [ "$GPU" = 1 ]; then package='onnxruntime-gpu[cuda,cudnn]'; else package=onnxruntime; fi; \
              sed -i "s/^onnxruntime-gpu;/$package;/" requirements-ai.txt ;; \
        *)    echo "EDITION must be 'lite' or 'ai', not '$EDITION'" >&2; exit 1 ;; \
    esac; \
    pip install --no-cache-dir -r "$requirements"; \
    if [ "$EDITION" = ai ] && [ "$GPU" = 1 ]; then \
        find "$(python -c 'import site; print(site.getsitepackages()[0])')/nvidia" -name '*.so*' -printf '%h\n' \
            | sort -u > /etc/ld.so.conf.d/nvidia-pip.conf; \
        ldconfig; \
    fi

COPY photo_cull.py photo_cull_ai.py photo_cull_faces.py photo_cull_watch.py ./
COPY static ./static

# /photos: the library (can be read-only); /data: ratings, tags, thumbnails, models.
RUN mkdir /photos /data && chown 1000:1000 /data
VOLUME /data

EXPOSE 12121

# Start as root only to switch to the owner of /data, i.e. the host user who owns the mounted folder.
ENTRYPOINT ["sh", "-c", "exec setpriv --reuid=\"$(stat -c %u /data)\" --regid=\"$(stat -c %g /data)\" --clear-groups \"$@\"", "sh"]

# 0.0.0.0 is needed inside the container; which host address is exposed is decided when publishing the port.
CMD ["python", "photo_cull.py", "/photos", "--data-dir", "/data", "--host", "0.0.0.0", "--port", "12121"]
