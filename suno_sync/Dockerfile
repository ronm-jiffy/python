FROM python:3.12-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    DATA_DIR=/data \
    TZ=UTC

WORKDIR /opt/suno-sync

RUN apt-get update \
 && apt-get install -y --no-install-recommends tzdata ca-certificates \
 && rm -rf /var/lib/apt/lists/*

COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt

COPY app ./app
COPY web ./web

RUN useradd --create-home --uid 1000 suno \
 && mkdir -p /data && chown suno:suno /data
USER suno

VOLUME ["/data"]
# 8080 = web player (serve), 8765 = one-time `auth-drive` step
EXPOSE 8080 8765

ENTRYPOINT ["python", "-m", "app"]
CMD ["run"]
