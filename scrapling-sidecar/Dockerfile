FROM python:3.12-slim

WORKDIR /app

RUN apt-get update \
    && apt-get install -y --no-install-recommends libatomic1 \
    && rm -rf /var/lib/apt/lists/*

RUN pip install --no-cache-dir "scrapling[fetchers]==0.5.1"

RUN scrapling install \
    && patchright install chromium \
    && rm -rf /var/lib/apt/lists/*

COPY main.py /app/main.py

ENV SCRAPLING_HOST=0.0.0.0
ENV SCRAPLING_PORT=8090

EXPOSE 8090

CMD ["python3", "main.py"]
