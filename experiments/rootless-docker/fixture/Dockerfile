FROM alpine:3.22
RUN --mount=type=cache,target=/var/cache/apk apk add curl
RUN adduser -D -u 1000 app
USER app
CMD ["sh", "-c", "id; echo made-by-app > /src/app.txt; ls -ln /src; sleep 600"]
