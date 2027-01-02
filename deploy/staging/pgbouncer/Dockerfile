FROM alpine:3.20
RUN apk add --no-cache pgbouncer python3 su-exec \
 && addgroup -S pgbouncer && adduser -S -G pgbouncer -H -h /var/empty pgbouncer
COPY pgbouncer.ini /etc/pgbouncer/pgbouncer.ini
COPY entrypoint.sh /entrypoint.sh
RUN chmod +x /entrypoint.sh
ENTRYPOINT ["/entrypoint.sh"]
