FROM python:3.12-slim
WORKDIR /app
COPY server.py flask_app.py requirements.txt ./
COPY www/ ./www/
ENV PORT=8123 CACHE_CAP_GB=1
EXPOSE 8123
CMD ["python", "server.py"]
